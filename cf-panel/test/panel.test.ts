import { SELF, env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  aesDecrypt,
  aesEncrypt,
  decryptIfNeeded,
  encryptForNode,
  generateToken,
  parseToken,
} from "../src/crypto";
import { processServerAddress, speedToLimitRate, speedToMBps } from "../src/utils/validation";
import { formatLocalWeekStart, localDayStartMs } from "../src/utils/timezone";
import { computeUserFlowSummary } from "../src/routes/flow";
import { anytlsPassword, chainData, chainServiceData } from "../src/agent/commands";
import { ensureTunnelSynced, newNodeState } from "../src/agent/reconcile";
import { parseReleaseAtom } from "../src/routes/node";
import {
  computeTrafficCycleWindow,
  ingestNodeTrafficSample,
  normalizeTrafficPausePolicy,
} from "../src/agent/node-traffic-pause";
import { computeToleratedPacketLoss, filterLatencyStats } from "../src/routes/latency";
import {
  applyTunnelDnsPolicyOnSave,
  cleanupTunnelDnsPolicyOnDelete,
  handleDnsConfigSave,
  loadTunnelDnsPolicies,
  matchZoneForDomain,
  StrategyDnsEngine,
  syncStrategyDnsOnNodeIpChange,
  type FetchLike,
} from "../src/routes/dns";
import type { PanelDB } from "../src/db/queries";

async function apiPost<T = any>(
  path: string,
  body: Record<string, unknown> = {},
  token?: string,
  extraHeaders?: Record<string, string>,
): Promise<{ code: number; msg: string; data: T }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...extraHeaders,
  };
  if (token) headers.Authorization = token;
  const resp = await SELF.fetch(`https://panel.test${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return (await resp.json()) as { code: number; msg: string; data: T };
}

/** 模拟一个在线的 Go Agent，自动解密指令、记录收到的命令并按需回复 OK */
async function connectFakeAgent(
  secret: string,
  onCmd?: (cmd: { type: string; data: any; requestId?: string }) => {
    message?: string;
    type?: string;
    data?: unknown;
  } | null,
  version = "1.04",
) {
  const resp = await SELF.fetch(
    `https://panel.test/system-info?type=1&secret=${secret}&version=${version}&http=0&tls=0&socks=0`,
    { headers: { Upgrade: "websocket" } },
  );
  expect(resp.status).toBe(101);
  const ws = resp.webSocket!;
  ws.accept();

  const received: Array<{ type: string; data: any; requestId?: string; raw: string }> = [];
  const pongs: string[] = [];

  ws.addEventListener("message", (ev: MessageEvent) => {
    const raw = typeof ev.data === "string" ? ev.data : "";
    if (raw === "pong") {
      pongs.push(raw);
      return;
    }
    const plain = decryptIfNeeded(raw, secret);
    let parsed: any = null;
    try {
      parsed = JSON.parse(plain);
    } catch {
      return;
    }
    received.push({ ...parsed, raw: plain });
    if (parsed.requestId) {
      const custom = onCmd ? onCmd(parsed) : undefined;
      if (custom !== null) {
        const reply = {
          requestId: parsed.requestId,
          type: custom?.type ?? `${parsed.type}Response`,
          message: custom?.message ?? "OK",
          data: custom?.data,
        };
        ws.send(encryptForNode(secret, JSON.stringify(reply)));
      }
    }
  });

  return {
    ws,
    received,
    pongs,
    sendEncrypted(obj: unknown) {
      ws.send(encryptForNode(secret, JSON.stringify(obj)));
    },
    close() {
      ws.close(1000, "test done");
    },
  };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

describe("Crypto & Utils", () => {
  it("encrypts and decrypts AES-256-GCM compatible with Go agent", () => {
    const secret = "node-secret-abc123";
    const plain = JSON.stringify({ type: "AddService", requestId: "req-1" });
    const enc = aesEncrypt(secret, plain);
    expect(aesDecrypt(secret, enc)).toBe(plain);

    const wrapped = encryptForNode(secret, plain);
    expect(decryptIfNeeded(wrapped, secret)).toBe(plain);
  });

  it("signs and verifies JWT tokens", () => {
    const jwtSecret = "super-secret-jwt-key-12345";
    const token = generateToken({ id: 1, user: "admin", roleId: 0 }, jwtSecret);
    const claims = parseToken(token, jwtSecret);
    expect(claims).toEqual({ userId: 1, roleId: 0, name: "admin" });
    expect(parseToken(token, "wrong-secret")).toBeNull();
  });

  it("formats IPv6 and HTTPS addresses without mangling URLs", () => {
    expect(processServerAddress("https://panel.example.com/")).toBe("https://panel.example.com");
    expect(processServerAddress("https://panel.example.com:8443")).toBe(
      "https://panel.example.com:8443",
    );
    expect(processServerAddress("2001:db8::1:6365")).toBe("[2001:db8::1]:6365");
    expect(speedToMBps(100)).toBe("12.5");
    expect(speedToLimitRate(1)).toBe("125000B");
    expect(speedToLimitRate(10)).toBe("1250000B");
    expect(speedToLimitRate(100)).toBe("12500000B");
  });

  it("parses GitHub releases.atom feed and rejects non-WS /system-info probes", async () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed>
        <entry>
          <id>tag:github.com,2008:Repository/1/v1.04</id>
          <updated>2026-11-26T00:23:24Z</updated>
          <link rel="alternate" type="text/html" href="https://github.com/qqlikegi/forwardz/releases/tag/v1.04"/>
          <title>v1.04</title>
        </entry>
      </feed>`;
    expect(parseReleaseAtom(atom, "qqlikegi/forwardz")).toEqual({
      latestVersion: "1.04",
      releaseUrl: "https://github.com/qqlikegi/forwardz/releases/tag/v1.04",
      publishedAt: "2026-11-26T00:23:24Z",
    });

    const plainProbe = await SELF.fetch("https://panel.test/system-info?type=1&secret=bad");
    expect(plainProbe.status).toBe(426);
  });
});

describe("ForwardZ CF Panel End-to-End", () => {
  it("runs full lifecycle: setup, auth, nodes, WS telemetry, tunnel, forward, flow, cron, migrate", async () => {
    // 1. 首次部署状态 & 验证码默认关闭
    const s0 = await apiPost<{ needSetup: boolean }>("/api/v1/setup/status");
    expect(s0.code).toBe(0);
    expect(s0.data.needSetup).toBe(true);

    const cap = await apiPost<number>("/api/v1/captcha/check");
    expect(cap.code).toBe(0);
    expect(cap.data).toBe(0);

    // 2. 初始化管理员
    const init = await apiPost<{ token: string; name: string; role_id: number }>(
      "/api/v1/setup/init",
      { username: "rootadmin", password: "StrongPassword123" },
    );
    expect(init.code).toBe(0);
    expect(init.data.role_id).toBe(0);
    const adminToken = init.data.token;

    // 登录校验
    const badLogin = await apiPost("/api/v1/user/login", {
      username: "rootadmin",
      password: "wrong",
    });
    expect(badLogin.code).toBe(-1);

    const goodLogin = await apiPost<{ token: string }>("/api/v1/user/login", {
      username: "rootadmin",
      password: "StrongPassword123",
    });
    expect(goodLogin.code).toBe(0);

    // 未授权访问拦截
    const unauth = await apiPost("/api/v1/node/list");
    expect(unauth.code).toBe(401);

    // 3. 创建两个节点并获取其密钥
    expect(
      (
        await apiPost(
          "/api/v1/node/create",
          { name: "入口节点A", serverIp: "1.1.1.1", port: "10000-10020" },
          adminToken,
        )
      ).code,
    ).toBe(0);
    expect(
      (
        await apiPost(
          "/api/v1/node/create",
          { name: "出口节点B", serverIp: "2.2.2.2", port: "20000-20020" },
          adminToken,
        )
      ).code,
    ).toBe(0);

    const nodesRes = await apiPost<Array<{ id: number; name: string; status: number }>>(
      "/api/v1/node/list",
      {},
      adminToken,
    );
    expect(nodesRes.code).toBe(0);
    expect(nodesRes.data.length).toBe(2);
    const entryNodeId = nodesRes.data.find((n) => n.name === "入口节点A")!.id;
    const exitNodeId = nodesRes.data.find((n) => n.name === "出口节点B")!.id;

    // 从一键安装命令中提取 secret，同时验证默认使用当前 HTTPS 域名
    const installA = await apiPost<string>("/api/v1/node/install", { id: entryNodeId }, adminToken);
    const installB = await apiPost<string>("/api/v1/node/install", { id: exitNodeId }, adminToken);
    expect(installA.code).toBe(0);
    expect(installA.data).toContain("-a https://panel.test");
    const secretA = /-s (\S+)/.exec(installA.data)![1];
    const secretB = /-s (\S+)/.exec(installB.data)![1];

    // 4. 两个模拟 Agent 通过 WebSocket 连入，验证节能心跳 + 按需切换 2s 推送
    const onAgentACmd = (cmd: { type: string; data: any; requestId?: string }) => {
      if (cmd.type === "TcpPing") {
        return {
          type: "TcpPingResponse",
          message: "OK",
          data: { success: true, averageTime: 18.5, packetLoss: 0 },
        };
      }
      return { message: "OK" };
    };
    let agentA = await connectFakeAgent(secretA, onAgentACmd, "1.04");
    const agentB = await connectFakeAgent(secretB, (cmd) => {
      if (cmd.type === "TcpPing") {
        return {
          type: "TcpPingResponse",
          message: "OK",
          data: { success: true, averageTime: 25.0, packetLoss: 0 },
        };
      }
      return { message: "OK" };
    });
    await sleep(50);

    // 验证平台自动响应 ping -> pong（不唤醒 DO）
    agentA.ws.send("ping");
    await sleep(30);
    expect(agentA.pongs).toContain("pong");
    expect(
      agentA.received.some(
        (m) =>
          m.type === "SetReportInterval" &&
          m.data?.intervalSec === 0 &&
          m.data?.flowIntervalSec === 600 &&
          m.data?.flowThresholdBytes === 1024 * 1024 * 1024 &&
          m.data?.flowMinBytes === 64 * 1024,
      ),
    ).toBe(true);

    // 验证动态修改流量上报策略 -> 立即广播推送给所有在线节点
    const badPolicy = await apiPost(
      "/api/v1/node/flow-policy/save",
      { intervalMin: 0, thresholdMb: 512, minKb: 64 },
      adminToken,
    );
    expect(badPolicy.code).toBe(-1);

    const savePolicy = await apiPost<{
      intervalMin: number;
      thresholdMb: number;
      minKb: number;
      pushedNodes: number;
    }>(
      "/api/v1/node/flow-policy/save",
      { intervalMin: 15, thresholdMb: 512, minKb: 128 },
      adminToken,
    );
    expect(savePolicy.code).toBe(0);
    expect(savePolicy.data.pushedNodes).toBe(2);
    await sleep(40);
    const lastPolicyMsg = agentA.received.filter((m) => m.type === "SetReportInterval").at(-1);
    expect(lastPolicyMsg?.data?.flowIntervalSec).toBe(900);
    expect(lastPolicyMsg?.data?.flowThresholdBytes).toBe(512 * 1024 * 1024);
    expect(lastPolicyMsg?.data?.flowMinBytes).toBe(128 * 1024);

    // 验证延迟自动探测间隔配置接口（默认 60 秒，支持 0 关闭或 10秒–60分钟）
    const latPolInit = await apiPost<{ intervalSec: number; defaultIntervalSec: number }>(
      "/api/v1/latency/policy/get",
      {},
      adminToken,
    );
    expect(latPolInit.code).toBe(0);
    expect(latPolInit.data.intervalSec).toBe(60);
    expect((await apiPost("/api/v1/latency/policy/save", { intervalSec: 5 }, adminToken)).code).not.toBe(0);
    const latPol10s = await apiPost<{ intervalSec: number }>(
      "/api/v1/latency/policy/save",
      { intervalSec: 10 },
      adminToken,
    );
    expect(latPol10s.code).toBe(0);
    expect(latPol10s.data.intervalSec).toBe(10);
    // 切回 60s 避免测试结束时残留亚分钟 alarm
    expect((await apiPost("/api/v1/latency/policy/save", { intervalSec: 60 }, adminToken)).code).toBe(0);

    // 验证远程一键更新：1.04 节点接受指令、上报进度并重连升级为 1.05
    const upRes = await apiPost<{
      results: Array<{ nodeId: number; status: string }>;
    }>(
      "/api/v1/node/upgrade-all",
      { nodeIds: [entryNodeId], targetVersion: "1.05" },
      adminToken,
    );
    expect(upRes.code).toBe(0);
    expect(upRes.data.results[0].status).toBe("started");
    expect(agentA.received.some((m) => m.type === "UpgradeAgent")).toBe(true);

    agentA.sendEncrypted({
      type: "UpgradeStatus",
      data: { status: "downloading", fromVersion: "1.04", toVersion: "1.05", message: "正在下载..." },
    });
    await sleep(40);

    // 模拟节点 A 升级重启后以 1.05 重新上线
    agentA = await connectFakeAgent(secretA, onAgentACmd, "1.05");
    await sleep(50);
    const nodesAfterUp = await apiPost<Array<{ id: number; version: string }>>(
      "/api/v1/node/list",
      {},
      adminToken,
    );
    expect(nodesAfterUp.data.find((n) => n.id === entryNodeId)?.version).toBe("1.05");
    // 已是 1.05 再次触发升级 -> up_to_date
    const upAgain = await apiPost<{ results: Array<{ status: string }> }>(
      "/api/v1/node/upgrade-all",
      { nodeIds: [entryNodeId], targetVersion: "1.05" },
      adminToken,
    );
    expect(upAgain.code).toBe(0);
    expect(upAgain.data.results[0].status).toBe("up_to_date");

    // 管理员打开节点监控页连接 WS -> 节点应收到 SetReportInterval(2)
    const adminWsResp = await SELF.fetch(
      `https://panel.test/system-info?type=0&secret=${encodeURIComponent(adminToken)}`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(adminWsResp.status).toBe(101);
    const adminWs = adminWsResp.webSocket!;
    adminWs.accept();
    const adminMsgs: any[] = [];
    adminWs.addEventListener("message", (ev: MessageEvent) => {
      if (typeof ev.data === "string") adminMsgs.push(JSON.parse(ev.data));
    });
    await sleep(50);
    expect(
      agentA.received.some((m) => m.type === "SetReportInterval" && m.data?.intervalSec === 2),
    ).toBe(true);

    // 节点发送系统监控信息 -> 管理员实时收到，且持久保留最后记录的数据
    agentA.sendEncrypted({
      uptime: 1234,
      cpu_usage: 12.5,
      memory_usage: 41.2,
      bytes_received: 1000,
      bytes_transmitted: 2000,
    });
    await sleep(40);
    agentA.sendEncrypted({
      uptime: 1238,
      cpu_usage: 18.0,
      memory_usage: 43.5,
      bytes_received: 5000,
      bytes_transmitted: 10000,
    });
    await sleep(50);
    expect(adminMsgs.some((m) => m.type === "info" && m.id === String(entryNodeId))).toBe(true);

    // 节点发送非系统监控回包（如延迟探测 PingResponse / requestId 命令响应）绝不能按 type="info" 转发给管理员页冲掉监控数据
    const beforeNonTelemetryCount = adminMsgs.filter((m) => m.type === "info").length;
    agentA.sendEncrypted({
      type: "PingResponse",
      requestId: "dummy-req-id",
      message: "OK",
      data: { success: true, averageTime: 12.3, packetLoss: 0 },
    });
    await sleep(40);
    expect(adminMsgs.filter((m) => m.type === "info").length).toBe(beforeNonTelemetryCount);

    // 管理员关闭页面 -> 节点自动切回 intervalSec=0 节能模式，同时持久化最近一次监控快照
    adminWs.close(1000, "leave page");
    await sleep(50);
    expect(
      agentA.received.filter((m) => m.type === "SetReportInterval").at(-1)?.data?.intervalSec,
    ).toBe(0);

    const nodesWithTelemetry = await apiPost<Array<{
      id: number;
      systemInfo?: {
        cpuUsage: number;
        memoryUsage: number;
        uploadTraffic: number;
        downloadTraffic: number;
        uploadSpeed: number;
        downloadSpeed: number;
        uptime: number;
      } | null;
    }>>("/api/v1/node/list", {}, adminToken);
    expect(nodesWithTelemetry.code).toBe(0);
    const snapA = nodesWithTelemetry.data.find((n) => n.id === entryNodeId)?.systemInfo;
    expect(snapA).toBeTruthy();
    expect(snapA?.cpuUsage).toBe(18);
    expect(snapA?.memoryUsage).toBe(43.5);
    expect(snapA?.uploadTraffic).toBe(10000);
    expect(snapA?.downloadTraffic).toBe(5000);
    expect(snapA?.uploadSpeed).toBe(2000);
    expect(snapA?.downloadSpeed).toBe(1000);
    expect(snapA?.uptime).toBe(1238);

    // 5. 创建隧道转发（入口 -> 出口）
    const createTun = await apiPost(
      "/api/v1/tunnel/create",
      {
        name: "测试隧道1",
        type: 2,
        flow: 2,
        trafficRatio: 1,
        inNodeId: [{ nodeId: entryNodeId, chainType: 1 }],
        chainNodes: [],
        outNodeId: [{ nodeId: exitNodeId, chainType: 3, protocol: "tls", strategy: "round" }],
      },
      adminToken,
    );
    expect(createTun.code).toBe(0);
    expect(agentA.received.some((m) => m.type === "AddChains")).toBe(true);
    expect(agentB.received.some((m) => m.type === "AddService")).toBe(true);

    const tunList = await apiPost<Array<{ id: number }>>("/api/v1/tunnel/list", {}, adminToken);
    const tunnelId = tunList.data[0].id;

    // 并发隧道诊断
    const diag = await apiPost<{ results: Array<{ success: boolean; averageTime: number }> }>(
      "/api/v1/tunnel/diagnose",
      { tunnelId },
      adminToken,
    );
    expect(diag.code).toBe(0);
    expect(diag.data.results.length).toBeGreaterThanOrEqual(2);
    expect(diag.data.results.every((r) => r.success)).toBe(true);

    // 验证隧道 24h 延迟探测、历史汇总（最快/平均/最慢/丢包率）与手动立即探测
    const probeRes = await apiPost<
      Record<
        string,
        {
          minLatency: number | null;
          avgLatency: number | null;
          maxLatency: number | null;
          packetLoss: number | null;
          sampleCount: number;
          points: Array<{ ms: number; ok: boolean }>;
        }
      >
    >("/api/v1/tunnel/probe-now", { tunnelId }, adminToken);
    expect(probeRes.code).toBe(0);
    const latEntry = probeRes.data[String(tunnelId)];
    expect(latEntry).toBeDefined();
    expect(latEntry.sampleCount).toBeGreaterThanOrEqual(2); // 诊断写入 1 条 + probe-now 写入 1 条
    expect(latEntry.minLatency).toBeCloseTo(18.5, 1);
    expect(latEntry.avgLatency).toBeCloseTo(18.5, 1);
    expect(latEntry.maxLatency).toBeCloseTo(18.5, 1);
    expect(latEntry.packetLoss).toBe(0);

    const histRes = await apiPost<Record<string, { sampleCount: number }>>(
      "/api/v1/tunnel/latency-history",
      { hours: 24 },
      adminToken,
    );
    expect(histRes.code).toBe(0);
    expect(histRes.data[String(tunnelId)]?.sampleCount).toBeGreaterThanOrEqual(2);

    // 6. 创建普通用户、分配隧道（1 GB 配额）并创建转发
    const futureExp = Date.now() + 30 * 86_400_000;
    expect(
      (
        await apiPost(
          "/api/v1/user/create",
          {
            user: "alice",
            pwd: "alice-password",
            flow: 1,
            num: 5,
            expTime: futureExp,
            flowResetTime: 1,
          },
          adminToken,
        )
      ).code,
    ).toBe(0);

    const usersRes = await apiPost<Array<{ id: number; user: string }>>(
      "/api/v1/user/list",
      {},
      adminToken,
    );
    const aliceId = usersRes.data.find((u) => u.user === "alice")!.id;

    expect(
      (
        await apiPost(
          "/api/v1/tunnel/user/assign",
          {
            userId: aliceId,
            tunnelId,
            flow: 1,
            num: 5,
            flowResetTime: 1,
            expTime: futureExp,
          },
          adminToken,
        )
      ).code,
    ).toBe(0);

    const utList = await apiPost<Array<{ id: number }>>(
      "/api/v1/tunnel/user/list",
      { userId: aliceId },
      adminToken,
    );
    const userTunnelId = utList.data[0].id;

    const aliceLogin = await apiPost<{ token: string }>("/api/v1/user/login", {
      username: "alice",
      password: "alice-password",
    });
    expect(aliceLogin.code).toBe(0);
    const aliceToken = aliceLogin.data.token;

    // 验证普通用户可查看自己被分配的隧道列表与 24h 延迟历史，单条可测速，全量探测/未分配隧道被拦截
    const aliceTunnels = await apiPost<Array<{ id: number; name: string }>>(
      "/api/v1/tunnel/user/tunnel",
      {},
      aliceToken,
    );
    expect(aliceTunnels.code).toBe(0);
    expect(aliceTunnels.data.some((t) => t.id === tunnelId)).toBe(true);

    const aliceTunHist = await apiPost<Record<string, { sampleCount: number }>>(
      "/api/v1/tunnel/latency-history",
      { hours: 24 },
      aliceToken,
    );
    expect(aliceTunHist.code).toBe(0);
    expect(aliceTunHist.data[String(tunnelId)]?.sampleCount).toBeGreaterThanOrEqual(2);

    const aliceTunProbe = await apiPost<Record<string, { sampleCount: number }>>(
      "/api/v1/tunnel/probe-now",
      { tunnelId },
      aliceToken,
    );
    expect(aliceTunProbe.code).toBe(0);
    expect(aliceTunProbe.data[String(tunnelId)]?.sampleCount).toBeGreaterThanOrEqual(3);
    expect((await apiPost("/api/v1/tunnel/probe-now", {}, aliceToken)).code).toBe(403);
    expect((await apiPost("/api/v1/tunnel/probe-now", { tunnelId: 9999 }, aliceToken)).code).not.toBe(0);

    // 普通用户创建转发
    const createFwd = await apiPost(
      "/api/v1/forward/create",
      {
        name: "测试转发1",
        tunnelId,
        remoteAddr: "8.8.8.8:443",
        strategy: "fifo",
      },
      aliceToken,
    );
    expect(createFwd).toMatchObject({ code: 0 });

    const fwList = await apiPost<Array<{ id: number; status: number }>>(
      "/api/v1/forward/list",
      {},
      aliceToken,
    );
    expect(fwList.data.length).toBe(1);
    const forwardId = fwList.data[0].id;

    // 验证转发 24h 落地延迟诊断记录、单条立即测速、权限隔离与历史汇总
    const fwDiag = await apiPost<{ results: Array<{ success: boolean }> }>(
      "/api/v1/forward/diagnose",
      { forwardId },
      aliceToken,
    );
    expect(fwDiag.code).toBe(0);
    expect(fwDiag.data.results.some((r) => r.success)).toBe(true);

    const fwProbe = await apiPost<
      Record<
        string,
        {
          minLatency: number | null;
          avgLatency: number | null;
          maxLatency: number | null;
          packetLoss: number | null;
          sampleCount: number;
        }
      >
    >("/api/v1/forward/probe-now", { forwardId }, aliceToken);
    expect(fwProbe.code).toBe(0);
    expect(fwProbe.data[String(forwardId)]?.sampleCount).toBeGreaterThanOrEqual(2);
    // 出口节点(agentB) 探测目标地址的模拟延迟为 25ms，验证确实是从出口节点测到落地目标
    expect(fwProbe.data[String(forwardId)]?.avgLatency).toBeCloseTo(25, 1);
    expect(fwProbe.data[String(forwardId)]?.packetLoss).toBe(0);

    // 普通用户不允许无 ID 触发全量转发探测
    const fwProbeAllDenied = await apiPost("/api/v1/forward/probe-now", {}, aliceToken);
    expect(fwProbeAllDenied.code).toBe(403);

    const fwHist = await apiPost<Record<string, { sampleCount: number }>>(
      "/api/v1/forward/latency-history",
      { hours: 24 },
      aliceToken,
    );
    expect(fwHist.code).toBe(0);
    expect(fwHist.data[String(forwardId)]?.sampleCount).toBeGreaterThanOrEqual(2);

    // 7. 通过加密 WebSocket 上报超限流量（1 GB，双向 x2 = 2 GB）-> 自动暂停转发
    agentA.sendEncrypted({
      type: "FlowReport",
      data: [
        {
          n: `${forwardId}_${aliceId}_${userTunnelId}`,
          u: 600 * 1024 * 1024,
          d: 600 * 1024 * 1024,
        },
      ],
    });
    await sleep(100);

    expect(agentA.received.some((m) => m.type === "PauseService")).toBe(true);
    const fwAfter = await apiPost<Array<{ id: number; status: number; inFlow: number }>>(
      "/api/v1/forward/list",
      {},
      aliceToken,
    );
    expect(fwAfter.data[0].status).toBe(0);
    expect(fwAfter.data[0].inFlow).toBe(600 * 1024 * 1024 * 2);

    // 8. 触发整点统计 + 数据总览 + Sub-Store 订阅头
    const stub = env.PANEL_HUB.getByName("main");
    await stub.runHourlyStats();

    const overview = await apiPost<{
      nodeTotal: number;
      nodeOnline: number;
      totalUsedFlow: number;
      userCount: number;
    }>("/api/v1/dashboard/overview", {}, adminToken);
    expect(overview.code).toBe(0);
    expect(overview.data.nodeTotal).toBe(2);
    expect(overview.data.nodeOnline).toBe(2);
    expect(overview.data.userCount).toBe(1);
    expect(overview.data.totalUsedFlow).toBeGreaterThan(0);

    const subResp = await SELF.fetch(
      `https://panel.test/api/v1/open_api/sub_store?user=alice&pwd=alice-password`,
    );
    expect(subResp.status).toBe(200);
    expect(subResp.headers.get("subscription-userinfo")).toContain("total=1073741824");

    // 9. 验证换机自愈对账（/flow/config 上报空配置 -> 自动补发 AddChains/AddService）
    const beforeCount = agentA.received.length;
    const cfgResp = await SELF.fetch(
      `https://panel.test/flow/config?secret=${secretA}`,
      {
        method: "POST",
        body: encryptForNode(secretA, JSON.stringify({ limiters: [], chains: [], services: [] })),
      },
    );
    expect(await cfgResp.text()).toBe("ok");
    await sleep(100);
    const newCmds = agentA.received.slice(beforeCount).map((m) => m.type);
    expect(newCmds).toContain("AddChains");
    expect(newCmds).toContain("AddService");
    expect(newCmds).toContain("PauseService");

    // 9b. 验证新增更高 ID 出口节点并切换轮询（TCP 协议）时的三阶段安全下发顺序、重试与对账收敛
    expect(
      (
        await apiPost(
          "/api/v1/node/create",
          {
            name: "新增出口C",
            serverIp: "3.3.3.3",
            port: "30000-30050",
            tcpListenAddr: "[::]",
            udpListenAddr: "[::]",
          },
          adminToken,
        )
      ).code,
    ).toBe(0);
    const nodesAfterC = await apiPost<Array<{ id: number; name: string }>>(
      "/api/v1/node/list",
      {},
      adminToken,
    );
    const nodeC = nodesAfterC.data.find((n) => n.name === "新增出口C")!;
    expect(nodeC.id).toBeGreaterThan(entryNodeId);
    const installC = await apiPost<string>("/api/v1/node/install", { id: nodeC.id }, adminToken);
    expect(installC.code).toBe(0);
    const secretC = /-s (\S+)/.exec(installC.data)![1];
    const timeline: string[] = [];
    const onAMsg = (ev: MessageEvent) => {
      const raw = typeof ev.data === "string" ? ev.data : "";
      if (raw === "pong") return;
      try {
        const parsed = JSON.parse(decryptIfNeeded(raw, secretA));
        if (parsed.type === "UpdateChains" || parsed.type === "UpdateService") {
          timeline.push(`A:${parsed.type}`);
        }
      } catch {
        // ignore
      }
    };
    agentA.ws.addEventListener("message", onAMsg);
    const agentC = await connectFakeAgent(secretC, (cmd) => {
      if (cmd.type === "AddService" || cmd.type === "UpdateService") {
        timeline.push(`C:${cmd.type}`);
      }
      return {};
    });
    await sleep(50);

    const aLenBeforeEdit = agentA.received.length;
    const editRes = await apiPost(
      "/api/v1/tunnel/update",
      {
        id: tunnelId,
        name: "测试隧道1",
        type: 2,
        flow: 2,
        trafficRatio: 1,
        inNodeId: [{ nodeId: entryNodeId, chainType: 1 }],
        chainNodes: [],
        outNodeId: [
          { nodeId: exitNodeId, chainType: 3, protocol: "tcp", strategy: "round" },
          { nodeId: nodeC.id, chainType: 3, protocol: "tcp", strategy: "round" },
        ],
      },
      adminToken,
    );
    agentA.ws.removeEventListener("message", onAMsg);
    expect(editRes.code).toBe(0);

    const aEditCmds = agentA.received.slice(aLenBeforeEdit);
    const updChain = aEditCmds.find((m) => m.type === "UpdateChains");
    expect(updChain).toBeDefined();
    expect(updChain!.data.data.hops[0].selector.strategy).toBe("round");
    expect(updChain!.data.data.hops[0].selector.failTimeout).toBe(30_000_000_000);
    expect(updChain!.data.data.hops[0].nodes).toHaveLength(2);
    // 出口 C 的 AddService 必须在入口 A 的 UpdateChains 之前下发完成（先开端口再切路由）
    const cAddIdx = timeline.indexOf("C:AddService");
    const aUpdChainIdx = timeline.indexOf("A:UpdateChains");
    expect(cAddIdx).toBeGreaterThanOrEqual(0);
    expect(aUpdChainIdx).toBeGreaterThan(cAddIdx);
    const cAddSvc = agentC.received.find((m) => m.type === "AddService");
    expect(cAddSvc).toBeDefined();
    expect(cAddSvc!.data[0].listener.type).toBe("tcp");
    // 入口转发服务必须下发 retries=1 与 dialTimeout=5s，支持单次连接内自动故障重试
    const aUpdSvcs = aEditCmds.filter((m) => m.type === "UpdateService").flatMap((m) => m.data);
    expect(aUpdSvcs.length).toBeGreaterThanOrEqual(2);
    for (const s of aUpdSvcs) {
      expect(s.handler.retries).toBe(1);
      expect(s.metadata.dialTimeout).toBe("2500ms");
    }

    // 入口 A 回报当前已同步好的配置（模拟 Go 序列化），/flow/config 对账应 0 变更收敛
    const reportedServices = aUpdSvcs.map((s: any) => ({
      ...s,
      metadata: { ...s.metadata, paused: true },
    }));
    const aLenBeforeStable = agentA.received.length;
    const stableCfgResp = await SELF.fetch(
      `https://panel.test/flow/config?secret=${secretA}`,
      {
        method: "POST",
        body: encryptForNode(
          secretA,
          JSON.stringify({
            limiters: [],
            chains: [updChain!.data.data],
            services: reportedServices,
          }),
        ),
      },
    );
    expect(await stableCfgResp.text()).toBe("ok");
    await sleep(100);
    expect(agentA.received.slice(aLenBeforeStable)).toHaveLength(0);

    // 9c. 验证面板侧暂停/恢复：不对被暂停节点本身下发任何指令（保持正常运行状态），仅由上游/入口节点摘除或切回流量
    const aLenBeforePause = agentA.received.length;
    const bLenBeforePause = agentB.received.length;
    const futureResumeAt = Date.now() + 3600_000;
    const pauseRes = await apiPost<{ paused: boolean; pausedUntil: number }>(
      "/api/v1/node/pause",
      { id: exitNodeId, permanent: false, resumeAt: futureResumeAt },
      adminToken,
    );
    expect(pauseRes.code).toBe(0);
    expect(pauseRes.data.paused).toBe(true);
    expect(pauseRes.data.pausedUntil).toBe(futureResumeAt);

    // 节点列表应反映暂停状态与恢复时间戳
    const listWhilePaused = await apiPost<Array<{ id: number; paused: boolean; pausedUntil: number | null }>>(
      "/api/v1/node/list",
      {},
      adminToken,
    );
    const nodeBPaused = listWhilePaused.data.find((n) => n.id === exitNodeId)!;
    expect(nodeBPaused.paused).toBe(true);
    expect(nodeBPaused.pausedUntil).toBe(futureResumeAt);

    // 暂停行为校验：入口 A 收到 UpdateChains 摘除出口 B（只剩出口 C），且不触发入口转发 UpdateService；
    // 被暂停的出口 B 本身不接收任何命令（保持原样热备）
    const aCmdsAfterPause = agentA.received.slice(aLenBeforePause);
    const aChainAfterPause = aCmdsAfterPause.find((m) => m.type === "UpdateChains");
    expect(aChainAfterPause).toBeDefined();
    expect(aChainAfterPause!.data.data.hops[0].nodes).toHaveLength(1);
    expect(aChainAfterPause!.data.data.hops[0].nodes[0].name).toBe(`node_${nodeC.id}`);
    expect(aCmdsAfterPause.some((m) => m.type === "UpdateService")).toBe(false);
    expect(agentB.received.slice(bLenBeforePause)).toHaveLength(0);

    // 暂停期间执行隧道诊断：已暂停出口 B 直接返回 paused=true 已暂停标识且绝不发 TcpPing；健康出口 C 正常测速成功
    const aLenBeforeDiag = agentA.received.length;
    const bLenBeforeDiag = agentB.received.length;
    const diagWhilePaused = await apiPost<{
      results: Array<{ nodeId: number; targetIp: string; success: boolean; paused?: boolean; message: string }>;
    }>("/api/v1/tunnel/diagnose", { tunnelId }, adminToken);
    expect(diagWhilePaused.code).toBe(0);
    const activeDiag = diagWhilePaused.data.results.filter((r) => !r.paused);
    const pausedDiag = diagWhilePaused.data.results.filter((r) => r.paused);
    expect(activeDiag.length).toBeGreaterThanOrEqual(2);
    expect(activeDiag.every((r) => r.success)).toBe(true);
    expect(activeDiag.every((r) => r.nodeId !== exitNodeId && r.targetIp !== "2.2.2.2")).toBe(true);
    expect(pausedDiag.length).toBeGreaterThanOrEqual(2);
    expect(pausedDiag.every((r) => !r.success && r.message === "节点已暂停")).toBe(true);
    expect(agentB.received.slice(bLenBeforeDiag).some((m) => m.type === "TcpPing")).toBe(false);
    expect(
      agentA.received
        .slice(aLenBeforeDiag)
        .some((m) => m.type === "TcpPing" && m.data?.ip === "2.2.2.2"),
    ).toBe(false);

    // 暂停期间编辑隧道（例如切换协议 tcp -> tls）：跳过已暂停出口 B 的同步下发（避免断网/半开连接拖慢编辑超时）并标脏，入口 A 仍仅路由到出口 C
    const bLenBeforeEditPaused = agentB.received.length;
    const aLenBeforeEditPaused = agentA.received.length;
    const editWhilePaused = await apiPost(
      "/api/v1/tunnel/update",
      {
        id: tunnelId,
        name: "测试隧道1",
        type: 2,
        flow: 2,
        trafficRatio: 1,
        inNodeId: [{ nodeId: entryNodeId, chainType: 1 }],
        chainNodes: [],
        outNodeId: [
          { nodeId: exitNodeId, chainType: 3, protocol: "tls", strategy: "round" },
          { nodeId: nodeC.id, chainType: 3, protocol: "tls", strategy: "round" },
        ],
      },
      adminToken,
    );
    expect(editWhilePaused.code).toBe(0);
    const bCmdsEditPaused = agentB.received.slice(bLenBeforeEditPaused).map((m) => m.type);
    expect(bCmdsEditPaused).toHaveLength(0);
    const aChainEditPaused = agentA.received.slice(aLenBeforeEditPaused).find((m) => m.type === "UpdateChains");
    expect(aChainEditPaused).toBeDefined();
    expect(aChainEditPaused!.data.data.hops[0].nodes).toHaveLength(1);
    expect(aChainEditPaused!.data.data.hops[0].nodes[0].name).toBe(`node_${nodeC.id}`);

    // 上报旧配置（tcp + paused=true）：对账自动通过 UpdateService 一次性同步为新协议 tls 并拉起运行
    const bPrevSvcCmd = [...agentB.received]
      .reverse()
      .find((m) => m.type === "UpdateService" || m.type === "AddService");
    const bPrevSvc = bPrevSvcCmd!.data[0];
    const bLenBeforeWarmup = agentB.received.length;
    const warmupResp = await SELF.fetch(
      `https://panel.test/flow/config?secret=${secretB}`,
      {
        method: "POST",
        body: encryptForNode(
          secretB,
          JSON.stringify({
            limiters: [],
            chains: [],
            services: [
              {
                ...bPrevSvc,
                metadata: { ...(bPrevSvc.metadata ?? {}), paused: true },
                status: { state: "closed" },
              },
            ],
          }),
        ),
      },
    );
    expect(await warmupResp.text()).toBe("ok");
    await sleep(100);
    const bWarmupCmds = agentB.received.slice(bLenBeforeWarmup).map((m) => m.type);
    expect(bWarmupCmds).toContain("UpdateService");

    // 若新协议服务被旧版逻辑暂停（同指纹 + metadata.paused=true & status.state="closed"），对账应通过 ResumeService 拉起热备态
    const bUpdatedTlsSvc = agentB.received
      .slice(bLenBeforeWarmup)
      .find((m) => m.type === "UpdateService")!.data[0];
    const bLenBeforeResumeWarmup = agentB.received.length;
    const warmupResumeResp = await SELF.fetch(
      `https://panel.test/flow/config?secret=${secretB}`,
      {
        method: "POST",
        body: encryptForNode(
          secretB,
          JSON.stringify({
            limiters: [],
            chains: [],
            services: [
              {
                ...bUpdatedTlsSvc,
                metadata: { ...(bUpdatedTlsSvc.metadata ?? {}), paused: true },
                status: { state: "closed" },
              },
            ],
          }),
        ),
      },
    );
    expect(await warmupResumeResp.text()).toBe("ok");
    await sleep(100);
    expect(
      agentB.received.slice(bLenBeforeResumeWarmup).some((m) => m.type === "ResumeService"),
    ).toBe(true);

    // 恢复节点 B（对账已清理 dirty 标记）：不向出口 B 重复发指令，入口 A 立刻 UpdateChains 将出口 B 切回轮询
    const aLenBeforeResume = agentA.received.length;
    const bLenBeforeResume = agentB.received.length;
    const resumeRes = await apiPost<{ paused: boolean; pausedUntil: number | null }>(
      "/api/v1/node/resume",
      { id: exitNodeId },
      adminToken,
    );
    expect(resumeRes.code).toBe(0);
    expect(resumeRes.data.paused).toBe(false);
    expect(resumeRes.data.pausedUntil).toBeNull();

    const aChainAfterResume = agentA.received.slice(aLenBeforeResume).find((m) => m.type === "UpdateChains");
    expect(aChainAfterResume).toBeDefined();
    expect(aChainAfterResume!.data.data.hops[0].nodes).toHaveLength(2);
    expect(agentB.received.slice(bLenBeforeResume)).toHaveLength(0);

    // 永久暂停期间再次编辑隧道（无中途 /flow/config 上报）：恢复时应先补偿同步出口 B，再切回入口 A 路由
    const permPauseRes = await apiPost<{ paused: boolean; pausedUntil: number }>(
      "/api/v1/node/pause",
      { id: exitNodeId, permanent: true },
      adminToken,
    );
    expect(permPauseRes.code).toBe(0);
    expect(permPauseRes.data.pausedUntil).toBe(0);
    const bLenBeforeDirtyEdit = agentB.received.length;
    const editWhilePermPaused = await apiPost(
      "/api/v1/tunnel/update",
      {
        id: tunnelId,
        name: "测试隧道1",
        type: 2,
        flow: 2,
        trafficRatio: 1,
        inNodeId: [{ nodeId: entryNodeId, chainType: 1 }],
        chainNodes: [],
        outNodeId: [
          { nodeId: exitNodeId, chainType: 3, protocol: "tls", strategy: "round" },
          { nodeId: nodeC.id, chainType: 3, protocol: "tls", strategy: "round" },
        ],
      },
      adminToken,
    );
    expect(editWhilePermPaused.code).toBe(0);
    expect(agentB.received.slice(bLenBeforeDirtyEdit)).toHaveLength(0);
    const bLenBeforeDirtyResume = agentB.received.length;
    expect((await apiPost("/api/v1/node/resume", { id: exitNodeId }, adminToken)).code).toBe(0);
    const bDirtyResumeCmds = agentB.received.slice(bLenBeforeDirtyResume).map((m) => m.type);
    expect(bDirtyResumeCmds.some((t) => t === "AddService" || t === "UpdateService")).toBe(true);

    // 9d. 验证整段出口全部暂停时，入口转发端口级联暂停（不收流），且出口节点本身不收到任何指令；恢复任一出口后入口转发自动恢复
    expect(
      (
        await apiPost(
          "/api/v1/forward/create",
          {
            name: "级联暂停验证转发",
            tunnelId,
            remoteAddr: "1.1.1.1:443",
            strategy: "fifo",
          },
          adminToken,
        )
      ).code,
    ).toBe(0);
    const adminFwds = await apiPost<Array<{ id: number; name: string; status: number }>>(
      "/api/v1/forward/list",
      {},
      adminToken,
    );
    const cascadeFwd = adminFwds.data.find((f) => f.name === "级联暂停验证转发")!;
    expect(cascadeFwd).toBeDefined();
    expect(cascadeFwd.status).toBe(1);

    // 只暂停出口 B（出口 C 仍健康）：入口 A 上的级联转发服务不应被暂停，出口 B 不收到命令
    const aLenBeforeOneExitPause = agentA.received.length;
    const bLenBeforeOneExitPause = agentB.received.length;
    expect((await apiPost("/api/v1/node/pause", { id: exitNodeId, permanent: true }, adminToken)).code).toBe(0);
    expect(agentA.received.slice(aLenBeforeOneExitPause).some((m) => m.type === "PauseService")).toBe(false);
    expect(agentB.received.slice(bLenBeforeOneExitPause)).toHaveLength(0);

    // 再暂停出口 C（全部出口均暂停）：入口 A 必须收到 PauseService 暂停该转发的 tcp/udp 入口服务，出口 C 不收到命令
    const aLenBeforeAllExitPause = agentA.received.length;
    const cLenBeforeAllExitPause = agentC.received.length;
    expect((await apiPost("/api/v1/node/pause", { id: nodeC.id, permanent: true }, adminToken)).code).toBe(0);
    expect(agentC.received.slice(cLenBeforeAllExitPause)).toHaveLength(0);
    const aPauseAllCmds = agentA.received
      .slice(aLenBeforeAllExitPause)
      .filter((m) => m.type === "PauseService")
      .flatMap((m) => m.data.services as string[]);
    expect(aPauseAllCmds.some((s) => s.startsWith(`${cascadeFwd.id}_`) && s.endsWith("_tcp"))).toBe(true);
    expect(aPauseAllCmds.some((s) => s.startsWith(`${cascadeFwd.id}_`) && s.endsWith("_udp"))).toBe(true);

    // 全部出口暂停期间诊断该转发：所有结果直接返回 paused=true 且不向任何节点发 TcpPing
    const aLenBeforeAllPausedDiag = agentA.received.length;
    const bLenBeforeAllPausedDiag = agentB.received.length;
    const cLenBeforeAllPausedDiag = agentC.received.length;
    const fwdDiagAllPaused = await apiPost<{
      results: Array<{ success: boolean; paused?: boolean; message: string }>;
    }>("/api/v1/forward/diagnose", { forwardId: cascadeFwd.id }, adminToken);
    expect(fwdDiagAllPaused.code).toBe(0);
    expect(fwdDiagAllPaused.data.results.length).toBeGreaterThanOrEqual(4);
    expect(fwdDiagAllPaused.data.results.every((r) => r.paused === true && !r.success)).toBe(true);
    expect(agentA.received.slice(aLenBeforeAllPausedDiag).some((m) => m.type === "TcpPing")).toBe(false);
    expect(agentB.received.slice(bLenBeforeAllPausedDiag).some((m) => m.type === "TcpPing")).toBe(false);
    expect(agentC.received.slice(cLenBeforeAllPausedDiag).some((m) => m.type === "TcpPing")).toBe(false);

    // 恢复出口 C：入口 A 的级联转发服务应自动收到 ResumeService 恢复监听，出口 C 不收到命令
    const aLenBeforeCascadeResume = agentA.received.length;
    const cLenBeforeCascadeResume = agentC.received.length;
    expect((await apiPost("/api/v1/node/resume", { id: nodeC.id }, adminToken)).code).toBe(0);
    expect(agentC.received.slice(cLenBeforeCascadeResume)).toHaveLength(0);
    const aResumeCmds = agentA.received
      .slice(aLenBeforeCascadeResume)
      .filter((m) => m.type === "ResumeService")
      .flatMap((m) => m.data.services as string[]);
    expect(aResumeCmds.some((s) => s.startsWith(`${cascadeFwd.id}_`) && s.endsWith("_tcp"))).toBe(true);
    expect(aResumeCmds.some((s) => s.startsWith(`${cascadeFwd.id}_`) && s.endsWith("_udp"))).toBe(true);

    // 恢复出口 B 后模拟出口 B 关机/离线：离线瞬间入口 A 自动摘除出口 B（仅剩出口 C），离线状态下手动暂停/恢复接口均直接成功且绝不向离线节点切流
    expect((await apiPost("/api/v1/node/resume", { id: exitNodeId }, adminToken)).code).toBe(0);
    const aLenBeforeOffline = agentA.received.length;
    agentB.close();
    await sleep(80);
    const aChainAutoSkip = agentA.received.slice(aLenBeforeOffline).find((m) => m.type === "UpdateChains");
    expect(aChainAutoSkip).toBeDefined();
    expect(aChainAutoSkip!.data.data.hops[0].nodes).toHaveLength(1);
    expect(aChainAutoSkip!.data.data.hops[0].nodes[0].name).toBe(`node_${nodeC.id}`);

    expect((await apiPost("/api/v1/node/pause", { id: exitNodeId, permanent: true }, adminToken)).code).toBe(0);
    const aLenBeforeOfflineResume = agentA.received.length;
    expect((await apiPost("/api/v1/node/resume", { id: exitNodeId }, adminToken)).code).toBe(0);
    // 取消手动暂停时出口 B 仍处于离线状态，入口 A 保持跳过出口 B，直到其重新开机上线才切回
    expect(agentA.received.slice(aLenBeforeOfflineResume).some((m) => m.type === "UpdateChains")).toBe(false);

    // 9e. 验证系统设置「配置同步」接口：两阶段重推所有在线节点协议/限速/监听/转发链/转发服务，离线节点直接跳过不阻塞
    const aLenBeforeSync = agentA.received.length;
    const cLenBeforeSync = agentC.received.length;
    const syncRes = await apiPost<{
      total: number;
      online: number;
      synced: number;
      failed: number;
      offline: number;
      results: Array<{ nodeId: number; status: string; syncedItems: number }>;
    }>("/api/v1/node/sync-config", {}, adminToken);
    expect(syncRes.code).toBe(0);
    expect(syncRes.data.total).toBe(3);
    expect(syncRes.data.online).toBe(2);
    expect(syncRes.data.synced).toBe(2);
    expect(syncRes.data.failed).toBe(0);
    expect(syncRes.data.offline).toBe(1);
    expect(syncRes.data.results.find((r) => r.nodeId === exitNodeId)?.status).toBe("offline");
    const aSyncTypes = agentA.received.slice(aLenBeforeSync).map((m) => m.type);
    const cSyncTypes = agentC.received.slice(cLenBeforeSync).map((m) => m.type);
    expect(aSyncTypes).toContain("SetProtocol");
    expect(aSyncTypes).toContain("UpdateChains");
    expect(aSyncTypes).toContain("UpdateService");
    expect(cSyncTypes).toContain("SetProtocol");
    expect(cSyncTypes).toContain("UpdateService");

    agentC.close();
    agentA.close();
    await sleep(50);

    // 10. 验证受保护的分块 SQLite 迁移接口
    const denied = await apiPost("/api/v1/migrate/status", {}, undefined, {
      "X-Migration-Token": "wrong",
    });
    expect(denied.code).toBe(401);

    const migHeaders = { "X-Migration-Token": "test-migration-token-1234567890" };
    expect((await apiPost("/api/v1/migrate/reset", {}, undefined, migHeaders)).code).toBe(0);
    expect(
      (
        await apiPost(
          "/api/v1/migrate/batch",
          {
            table: "node",
            rows: [
              {
                id: 99,
                name: "旧VPS节点",
                secret: "old-secret-99",
                server_ip: "9.9.9.9",
                port: "1000-2000",
                created_time: 1700000000000,
                status: 1,
                http: 0,
                tls: 0,
                socks: 0,
                tcp_listen_addr: "[::]",
                udp_listen_addr: "[::]",
              },
            ],
          },
          undefined,
          migHeaders,
        )
      ).code,
    ).toBe(0);

    const fin = await apiPost<{ counts: Record<string, number> }>(
      "/api/v1/migrate/finalize",
      { sequences: { node: 99 }, panelAddr: "https://migrated.example.com" },
      undefined,
      migHeaders,
    );
    expect(fin.code).toBe(0);
    expect(fin.data.counts.node).toBe(1);
  });

  it("延迟滤波算法与 24h 10 次丢包容错边界", () => {
    // 1. 样本数 < 5 时保留原始精确值
    const small = filterLatencyStats(
      [
        { ms: 40, weight: 1, sum: 40 },
        { ms: 120, weight: 1, sum: 120 },
      ],
      40,
      120,
      80,
    );
    expect(small).toEqual({ min: 40, avg: 80, max: 120 });

    // 2. 20 个正常 40ms 桶混入 1 个 1500ms 极端毛刺：应剔除毛刺，最慢与平均保持平滑准确
    const normalWithSpike = [
      ...Array.from({ length: 20 }, (_, i) => {
        const ms = 38 + (i % 5);
        return { ms, weight: 5, sum: ms * 5 };
      }),
      { ms: 332, weight: 5, sum: 332 * 5 }, // 单包 1500ms 拉高后的桶均值
    ];
    const filtered = filterLatencyStats(normalWithSpike, 38, 1500, 54);
    expect(filtered.min).toBeGreaterThanOrEqual(38);
    expect(filtered.max).toBeLessThanOrEqual(45);
    expect(filtered.avg).toBeCloseTo(40, 0);

    // 3. 持续晚高峰波动（8h 140ms + 16h 60ms）属于真实趋势，不应被误剔除
    const eveningCongestion = [
      ...Array.from({ length: 16 }, () => ({ ms: 60, weight: 5, sum: 300 })),
      ...Array.from({ length: 8 }, () => ({ ms: 140, weight: 5, sum: 700 })),
    ];
    const kept = filterLatencyStats(eveningCongestion, 60, 140, 86.7);
    expect(kept.min).toBe(60);
    expect(kept.max).toBe(140);
    expect(kept.avg).toBeCloseTo(86.7, 1);

    // 4. 24h 丢包容错：<= 10 次丢包且主体连通视为 0%；> 10 次如实显示；全断/高丢包不隐藏
    expect(computeToleratedPacketLoss(100, 90, 1000, 24)).toBe(0); // 10 次丢包 → 正常 0%
    expect(computeToleratedPacketLoss(1440, 1430, 1000, 24)).toBe(0); // 10/1440 → 正常 0%
    expect(computeToleratedPacketLoss(100, 89, 1100, 24)).toBe(11); // 11 次丢包 → 11%
    expect(computeToleratedPacketLoss(1440, 1428, 1200, 24)).toBe(0.8); // 12/1440 → 0.8%
    expect(computeToleratedPacketLoss(5, 0, 500, 24)).toBe(100); // 全超时断连 → 100%
    expect(computeToleratedPacketLoss(10, 4, 600, 24)).toBe(60); // 丢包率 >= 50% 不隐藏 → 60%
    expect(computeToleratedPacketLoss(0, 0, 0, 24)).toBeNull();
  });

  it("策略 DNS：Cloudflare 域名同步、删旧建新 A 记录、峰值带宽/累计流量循环切换与 3 分钟冷却", async () => {
    // 1. 构造内存 Mock PanelDB + Mock Cloudflare API v4
    const settings = new Map<string, string>();
    const mockNodes = new Map<number, { id: number; name: string; serverIp: string; status: number }>([
      [1, { id: 1, name: "入口A", serverIp: "1.1.1.10", status: 1 }],
      [2, { id: 2, name: "入口B", serverIp: "2.2.2.20", status: 1 }],
    ]);
    const mockDb = {
      getSetting: (k: string) => settings.get(k) ?? "",
      setSetting: (k: string, v: string) => {
        settings.set(k, v);
      },
      getNode: (id: number) => mockNodes.get(id) ?? null,
      listChains: (_where?: string, tid?: number) =>
        tid === 10
          ? [
              { id: 1, tunnelId: 10, chainType: 1, nodeId: 1, port: null, strategy: null, inx: null, protocol: null },
              { id: 2, tunnelId: 10, chainType: 1, nodeId: 2, port: null, strategy: null, inx: null, protocol: null },
            ]
          : [],
    } as unknown as PanelDB;

    interface MockRec {
      id: string;
      name: string;
      type: string;
      content: string;
      ttl: number;
      proxied: boolean;
    }
    const cfRecords: MockRec[] = [
      // 模拟目标子域名已被旧 CNAME 记录占用
      { id: "old-cname-1", name: "hk.demo.com", type: "CNAME", content: "legacy.target.net", ttl: 1, proxied: true },
    ];
    let seq = 1;
    const cfCalls: string[] = [];

    const mockCfFetch: FetchLike = async (input, init) => {
      const u = new URL(String(input));
      const method = (init?.method || "GET").toUpperCase();
      cfCalls.push(`${method} ${u.pathname}${u.search}`);

      const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization;
      expect(authHeader).toBe("Bearer cf-test-token-1234567890");

      if (method === "GET" && u.pathname === "/client/v4/zones") {
        return new Response(
          JSON.stringify({
            success: true,
            result: [
              { id: "zone-demo", name: "demo.com", status: "active" },
              { id: "zone-sub", name: "cn.demo.com", status: "active" },
            ],
            result_info: { page: 1, per_page: 50, total_count: 2, total_pages: 1 },
          }),
        );
      }
      if (method === "GET" && u.pathname === "/client/v4/zones/zone-demo/dns_records") {
        const nameFilter = u.searchParams.get("name");
        const matched = nameFilter
          ? cfRecords.filter((r) => r.name.toLowerCase() === nameFilter.toLowerCase())
          : cfRecords;
        return new Response(JSON.stringify({ success: true, result: matched }));
      }
      if (method === "DELETE" && u.pathname.startsWith("/client/v4/zones/zone-demo/dns_records/")) {
        const recId = u.pathname.split("/").pop()!;
        const idx = cfRecords.findIndex((r) => r.id === recId);
        if (idx >= 0) cfRecords.splice(idx, 1);
        return new Response(JSON.stringify({ success: true, result: { id: recId } }));
      }
      if (method === "POST" && u.pathname === "/client/v4/zones/zone-demo/dns_records") {
        const body = JSON.parse(String(init?.body || "{}"));
        const rec: MockRec = {
          id: `rec-${seq++}`,
          name: body.name,
          type: body.type,
          content: body.content,
          ttl: body.ttl,
          proxied: Boolean(body.proxied),
        };
        cfRecords.push(rec);
        return new Response(JSON.stringify({ success: true, result: rec }));
      }
      if (method === "PATCH" && u.pathname.startsWith("/client/v4/zones/zone-demo/dns_records/")) {
        const recId = u.pathname.split("/").pop()!;
        const body = JSON.parse(String(init?.body || "{}"));
        const rec = cfRecords.find((r) => r.id === recId);
        if (!rec) {
          return new Response(JSON.stringify({ success: false, errors: [{ message: "not found" }] }), { status: 404 });
        }
        rec.content = body.content;
        rec.type = body.type;
        rec.ttl = body.ttl;
        rec.proxied = Boolean(body.proxied);
        return new Response(JSON.stringify({ success: true, result: rec }));
      }
      return new Response(JSON.stringify({ success: false, errors: [{ message: "unexpected path" }] }), { status: 404 });
    };

    // 2. 保存凭证并拉取账号下所有域名
    const savedCfg = await handleDnsConfigSave(
      mockDb,
      { authMode: "token", apiKey: "cf-test-token-1234567890", syncZones: true },
      mockCfFetch,
    );
    expect(savedCfg.code).toBe(0);
    expect((savedCfg.data as any).hasApiKey).toBe(true);
    expect((savedCfg.data as any).apiKeyMask).not.toContain("1234567890");
    expect((savedCfg.data as any).zones.map((z: any) => z.name)).toEqual(["cn.demo.com", "demo.com"]);
    expect(matchZoneForDomain("a.cn.demo.com", (savedCfg.data as any).zones)?.id).toBe("zone-sub");

    // 3. 隧道绑定 hk.demo.com -> 必须先删除旧 CNAME，再新建仅 DNS 的 A 记录指向入口 A (1.1.1.10)
    const bindRes = await applyTunnelDnsPolicyOnSave(
      mockDb,
      10,
      [1, 2],
      {
        enabled: true,
        domain: "hk.demo.com",
        preferredNodeId: 1,
        peakBandwidthMbps: 100,
        peakDurationSec: 30,
        trafficLimitMb: 500,
        cooldownSec: 180,
        ttl: 60,
        syncInIp: true,
      },
      new Map(),
      mockCfFetch,
    );
    expect(bindRes.ok).toBe(true);
    expect(cfRecords).toHaveLength(1);
    expect(cfRecords[0]).toMatchObject({
      id: "rec-1",
      name: "hk.demo.com",
      type: "A",
      content: "1.1.1.10",
      ttl: 60,
      proxied: false,
    });
    expect(cfCalls).toContain("DELETE /client/v4/zones/zone-demo/dns_records/old-cname-1");

    // 4. 持续高带宽达标切换：10s 抖动不切换，持续 >= 30s 自动无缝切换到入口 B 并给入口 A 施加 3 分钟冷却
    const engine = new StrategyDnsEngine();
    const telemetry = new Map();
    let switchNotifyCount = 0;
    const host = {
      db: mockDb,
      getTelemetryMap: () => telemetry,
      onActiveNodeSwitched: () => {
        switchNotifyCount++;
      },
      fetchImpl: mockCfFetch,
    };

    const t0 = 1_700_000_000_000;
    // 120 Mbps = 15_000_000 Bytes/s
    await engine.onTelemetrySample(
      host,
      1,
      { cpuUsage: 20, memoryUsage: 30, uploadTraffic: 100_000_000, downloadTraffic: 100_000_000, uploadSpeed: 15_000_000, downloadSpeed: 15_000_000, uptime: 100 },
      t0,
    );
    expect(engine.getPolicies(mockDb).get(10)?.activeNodeId).toBe(1);

    // 仅持续 20s（未到 30s）：不切换
    await engine.onTelemetrySample(
      host,
      1,
      { cpuUsage: 22, memoryUsage: 30, uploadTraffic: 200_000_000, downloadTraffic: 200_000_000, uploadSpeed: 15_000_000, downloadSpeed: 15_000_000, uptime: 120 },
      t0 + 20_000,
    );
    expect(engine.getPolicies(mockDb).get(10)?.activeNodeId).toBe(1);

    // 持续到达 30s（120 Mbps 持续传输 >= 20s）：大文件下载保护生效，暂缓切换并标记 pendingSwitchReason
    await engine.onTelemetrySample(
      host,
      1,
      { cpuUsage: 25, memoryUsage: 31, uploadTraffic: 300_000_000, downloadTraffic: 300_000_000, uploadSpeed: 15_000_000, downloadSpeed: 15_000_000, uptime: 130 },
      t0 + 30_000,
    );
    const polDeferred = engine.getPolicies(mockDb).get(10)!;
    expect(polDeferred.activeNodeId).toBe(1);
    expect(polDeferred.pendingSwitchReason).toContain("峰值带宽持续");
    expect(cfRecords[0].content).toBe("1.1.1.10");

    // 仍在持续下载（40 Mbps >= 8 Mbps）：继续保护不中断
    await engine.onTelemetrySample(
      host,
      1,
      { cpuUsage: 22, memoryUsage: 31, uploadTraffic: 350_000_000, downloadTraffic: 350_000_000, uploadSpeed: 5_000_000, downloadSpeed: 5_000_000, uptime: 140 },
      t0 + 40_000,
    );
    expect(engine.getPolicies(mockDb).get(10)?.activeNodeId).toBe(1);

    // 大文件下载结束，速率回落到 0.8 Mbps (< 8 Mbps)：立即完成无缝切换到入口 B (2.2.2.20)，入口 A 冷却 180 秒
    await engine.onTelemetrySample(
      host,
      1,
      { cpuUsage: 10, memoryUsage: 25, uploadTraffic: 351_000_000, downloadTraffic: 351_000_000, uploadSpeed: 100_000, downloadSpeed: 100_000, uptime: 150 },
      t0 + 50_000,
    );
    const polAfterBw = engine.getPolicies(mockDb).get(10)!;
    expect(polAfterBw.activeNodeId).toBe(2);
    expect(polAfterBw.activeIp).toBe("2.2.2.20");
    expect(polAfterBw.pendingSwitchReason).toBe("");
    expect(polAfterBw.cooldownUntil["1"]).toBe(t0 + 50_000 + 180_000);
    expect(polAfterBw.propagationUntil).toBe(t0 + 50_000 + 90_000);
    expect(polAfterBw.drainingNodeId).toBe(1);
    expect(cfRecords[0].content).toBe("2.2.2.20");
    expect(switchNotifyCount).toBe(1);

    // 5. 累计流量达标切换 + 3 分钟冷却保护：
    // 入口 B 在入口 A 仍在冷却期（+80s）时累计流量超过 500MB（速率低于大文件阈值）-> 不提前切回正在冷却的入口 A
    await engine.onTelemetrySample(
      host,
      2,
      { cpuUsage: 10, memoryUsage: 20, uploadTraffic: 10_000_000, downloadTraffic: 10_000_000, uploadSpeed: 500_000, downloadSpeed: 500_000, uptime: 200 },
      t0 + 60_000,
    );
    await engine.onTelemetrySample(
      host,
      2,
      { cpuUsage: 10, memoryUsage: 20, uploadTraffic: 310_000_000, downloadTraffic: 310_000_000, uploadSpeed: 500_000, downloadSpeed: 500_000, uptime: 220 },
      t0 + 80_000,
    );
    expect(engine.getPolicies(mockDb).get(10)?.activeNodeId).toBe(2);

    // 3 分钟冷却结束后（t0 + 240s）再收到帧：立即循环切回入口 A (1.1.1.10)，入口 B 进入 3 分钟冷却
    await engine.onTelemetrySample(
      host,
      2,
      { cpuUsage: 10, memoryUsage: 20, uploadTraffic: 320_000_000, downloadTraffic: 320_000_000, uploadSpeed: 500_000, downloadSpeed: 500_000, uptime: 230 },
      t0 + 240_000,
    );
    const polCycleBack = engine.getPolicies(mockDb).get(10)!;
    expect(polCycleBack.activeNodeId).toBe(1);
    expect(polCycleBack.activeIp).toBe("1.1.1.10");
    expect(polCycleBack.cooldownUntil["2"]).toBe(t0 + 240_000 + 180_000);
    expect(polCycleBack.propagationUntil).toBe(t0 + 240_000 + 90_000);
    expect(polCycleBack.drainingNodeId).toBe(2);
    expect(cfRecords[0].content).toBe("1.1.1.10");

    // 5.5 手动切换不受冷却时间限制，且不施加冷却：入口 B 仍在冷却期时手动切入口应立即切过去，且入口 A 不会被加冷却
    const manualRes = await engine.performSwitch(
      host,
      10,
      "手动切换入口",
      undefined,
      true,
      t0 + 250_000,
      true,
    );
    expect(manualRes.ok).toBe(true);
    const polAfterManual = engine.getPolicies(mockDb).get(10)!;
    expect(polAfterManual.activeNodeId).toBe(2);
    expect(polAfterManual.cooldownUntil["1"]).toBeUndefined();
    expect(polAfterManual.cooldownUntil["2"]).toBeUndefined();
    expect(polAfterManual.lastSwitchReason).toBe("手动切换入口：入口A → 入口B");

    // 再手动切回入口 A 验证来回自由无冷却阻塞
    const manualBack = await engine.performSwitch(
      host,
      10,
      "手动切换入口",
      undefined,
      true,
      t0 + 251_000,
      true,
    );
    expect(manualBack.ok).toBe(true);
    expect(engine.getPolicies(mockDb).get(10)?.activeNodeId).toBe(1);

    // 6. 活跃入口离线时故障转移（即使备用入口处于冷却期也优先保障业务可用）
    mockNodes.get(1)!.status = 0;
    await engine.checkHealthAndFailover(host, 1, t0 + 260_000);
    expect(engine.getPolicies(mockDb).get(10)?.activeNodeId).toBe(2);
    expect(cfRecords[0].content).toBe("2.2.2.20");

    // 7. 删除隧道时清理受管 CF A 记录
    await cleanupTunnelDnsPolicyOnDelete(mockDb, 10, mockCfFetch);
    expect(cfRecords).toHaveLength(0);
  });

  it("策略 DNS 全链路 HTTP API（系统设置同步 + 隧道绑定 + 手动切入口 + 活跃节点 10s 轻量采样）", async () => {
    const liveRecords: Array<{ id: string; name: string; type: string; content: string; ttl: number; proxied: boolean }> = [
      { id: "stale-a-1", name: "auto.edge.test", type: "A", content: "9.9.9.9", ttl: 120, proxied: false },
    ];
    let nextRecId = 100;
    const origFetch = globalThis.fetch.bind(globalThis);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!urlStr.startsWith("https://api.cloudflare.com/client/v4/")) {
        return origFetch(input, init);
      }
      const u = new URL(urlStr);
      const method = (init?.method || "GET").toUpperCase();

      if (method === "GET" && u.pathname === "/client/v4/zones") {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ id: "z-edge", name: "edge.test", status: "active" }],
            result_info: { page: 1, per_page: 50, total_count: 1, total_pages: 1 },
          }),
        );
      }
      if (method === "GET" && u.pathname === "/client/v4/zones/z-edge/dns_records") {
        const nameFilter = u.searchParams.get("name");
        const matched = nameFilter
          ? liveRecords.filter((r) => r.name.toLowerCase() === nameFilter.toLowerCase())
          : liveRecords;
        return new Response(JSON.stringify({ success: true, result: matched }));
      }
      if (method === "DELETE" && u.pathname.startsWith("/client/v4/zones/z-edge/dns_records/")) {
        const id = u.pathname.split("/").pop()!;
        const idx = liveRecords.findIndex((r) => r.id === id);
        if (idx >= 0) liveRecords.splice(idx, 1);
        return new Response(JSON.stringify({ success: true, result: { id } }));
      }
      if (method === "POST" && u.pathname === "/client/v4/zones/z-edge/dns_records") {
        const b = JSON.parse(String(init?.body || "{}"));
        const rec = {
          id: `live-${nextRecId++}`,
          name: b.name,
          type: b.type,
          content: b.content,
          ttl: b.ttl,
          proxied: Boolean(b.proxied),
        };
        liveRecords.push(rec);
        return new Response(JSON.stringify({ success: true, result: rec }));
      }
      if (method === "PATCH" && u.pathname.startsWith("/client/v4/zones/z-edge/dns_records/")) {
        const id = u.pathname.split("/").pop()!;
        const b = JSON.parse(String(init?.body || "{}"));
        const rec = liveRecords.find((r) => r.id === id);
        if (rec) {
          rec.content = b.content;
          rec.ttl = b.ttl;
        }
        return new Response(JSON.stringify({ success: true, result: rec ?? { id } }));
      }
      return new Response(JSON.stringify({ success: false, errors: [{ message: "unexpected cf api call" }] }), {
        status: 404,
      });
    });

    try {
      // 初始化管理员并登录
      const st = await apiPost<{ needSetup: boolean }>("/api/v1/setup/status");
      let token = "";
      if (st.data?.needSetup) {
        const init = await apiPost<{ token: string }>("/api/v1/setup/init", {
          username: "dnsadmin",
          password: "DnsPassword#2026",
        });
        token = init.data.token;
      } else {
        const login = await apiPost<{ token: string }>("/api/v1/user/login", {
          username: "boss",
          password: "StrongPassword#2026",
        });
        token = login.data.token;
      }

      // 1. 系统设置保存 CF 凭证并拉取域名
      const dnsSave = await apiPost<{ zones: Array<{ name: string }>; hasApiKey: boolean }>(
        "/api/v1/dns/config/save",
        { authMode: "token", apiKey: "live-cf-token-abcdef123456", syncZones: true },
        token,
      );
      expect(dnsSave.code).toBe(0);
      expect(dnsSave.data.hasApiKey).toBe(true);
      expect(dnsSave.data.zones.map((z) => z.name)).toEqual(["edge.test"]);

      const dnsGet = await apiPost<{ hasApiKey: boolean; zones: Array<{ name: string }> }>(
        "/api/v1/dns/config/get",
        {},
        token,
      );
      expect(dnsGet.code).toBe(0);
      expect(dnsGet.data.zones[0].name).toBe("edge.test");

      // 2. 创建两个在线入口机并接入模拟 Agent
      expect(
        (
          await apiPost(
            "/api/v1/node/create",
            { name: "DNS入口1", serverIp: "10.20.30.1", port: "20000-20010" },
            token,
          )
        ).code,
      ).toBe(0);
      expect(
        (
          await apiPost(
            "/api/v1/node/create",
            { name: "DNS入口2", serverIp: "10.20.30.2", port: "20000-20010" },
            token,
          )
        ).code,
      ).toBe(0);

      const nList = await apiPost<Array<{ id: number; name: string }>>("/api/v1/node/list", {}, token);
      const n1 = nList.data.find((n) => n.name === "DNS入口1")!.id;
      const n2 = nList.data.find((n) => n.name === "DNS入口2")!.id;
      const s1 = /-s (\S+)/.exec((await apiPost<string>("/api/v1/node/install", { id: n1 }, token)).data)![1];
      const s2 = /-s (\S+)/.exec((await apiPost<string>("/api/v1/node/install", { id: n2 }, token)).data)![1];
      const a1 = await connectFakeAgent(s1);
      const a2 = await connectFakeAgent(s2);
      await sleep(50);

      // 3. 新建双入口端口转发隧道并启用策略 DNS
      const createRes = await apiPost(
        "/api/v1/tunnel/create",
        {
          name: "策略DNS双入口测试",
          type: 1,
          flow: 2,
          trafficRatio: 1,
          inNodeId: [{ nodeId: n1 }, { nodeId: n2 }],
          dnsPolicy: {
            enabled: true,
            domain: "auto.edge.test",
            preferredNodeId: n1,
            peakBandwidthMbps: 80,
            peakDurationSec: 30,
            trafficLimitMb: 1024,
            cooldownSec: 180,
            syncInIp: true,
          },
        },
        token,
      );
      expect(createRes.code).toBe(0);
      await sleep(50);

      // 旧 A 记录 9.9.9.9 已被删除，新建指向 10.20.30.1
      expect(liveRecords).toHaveLength(1);
      expect(liveRecords[0].content).toBe("10.20.30.1");

      // 活跃入口 n1 自动切到 10s 轻量遥测，备入口 n2 保持 0 节能保活
      expect(a1.received.filter((m) => m.type === "SetReportInterval").at(-1)?.data?.intervalSec).toBe(10);
      expect(a2.received.filter((m) => m.type === "SetReportInterval").at(-1)?.data?.intervalSec).toBe(0);

      const tList = await apiPost<Array<{ id: number; name: string; inIp: string; dnsPolicy?: any }>>(
        "/api/v1/tunnel/list",
        {},
        token,
      );
      const createdTun = tList.data.find((t) => t.name === "策略DNS双入口测试")!;
      expect(createdTun.inIp).toBe("auto.edge.test");
      expect(createdTun.dnsPolicy?.activeNodeId).toBe(n1);
      expect(createdTun.dnsPolicy?.activeIp).toBe("10.20.30.1");

      // 4. 手动切入口 -> A 记录更新为 10.20.30.2，10s 遥测自动移交到 n2
      const sw = await apiPost<{ activeNodeId: number; activeIp: string }>(
        "/api/v1/tunnel/dns/switch",
        { tunnelId: createdTun.id },
        token,
      );
      expect(sw.code).toBe(0);
      expect(sw.data.activeNodeId).toBe(n2);
      expect(sw.data.activeIp).toBe("10.20.30.2");
      expect(liveRecords[0].content).toBe("10.20.30.2");
      await sleep(50);
      expect(a1.received.filter((m) => m.type === "SetReportInterval").at(-1)?.data?.intervalSec).toBe(0);
      expect(a2.received.filter((m) => m.type === "SetReportInterval").at(-1)?.data?.intervalSec).toBe(10);

      // 5. 删除隧道自动清理受管 CF A 记录
      expect((await apiPost("/api/v1/tunnel/delete", { id: createdTun.id }, token)).code).toBe(0);
      expect(liveRecords).toHaveLength(0);

      a1.ws.close(1000, "done");
      a2.ws.close(1000, "done");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("用户编辑到期时间：默认不同步隧道，仅显式 syncTunnelExpTime=true 时同步至隧道权限", async () => {
    const st = await apiPost<{ needSetup: boolean }>("/api/v1/setup/status");
    let token = "";
    if (st.data?.needSetup) {
      const init = await apiPost<{ token: string }>("/api/v1/setup/init", {
        username: "expadmin",
        password: "ExpPassword#2026",
      });
      token = init.data.token;
    } else {
      const login = await apiPost<{ token: string }>("/api/v1/user/login", {
        username: "dnsadmin",
        password: "DnsPassword#2026",
      });
      token = login.data.token;
    }

    const baseExp = Date.now() + 30 * 86400_000;
    const tunExp = Date.now() + 20 * 86400_000;
    expect(
      (
        await apiPost(
          "/api/v1/user/create",
          { user: "sync_exp_u1", pwd: "UserPass123", flow: 100, num: 10, expTime: baseExp, flowResetTime: 0 },
          token,
        )
      ).code,
    ).toBe(0);
    const uList = await apiPost<Array<{ id: number; user: string; expTime: number }>>("/api/v1/user/list", {}, token);
    const u1 = uList.data.find((u) => u.user === "sync_exp_u1")!;

    // 建一个节点+端口转发隧道并分配给该用户
    expect(
      (await apiPost("/api/v1/node/create", { name: "ExpNode", serverIp: "10.30.40.1", port: "25000-25010" }, token))
        .code,
    ).toBe(0);
    const nList = await apiPost<Array<{ id: number; name: string }>>("/api/v1/node/list", {}, token);
    const nid = nList.data.find((n) => n.name === "ExpNode")!.id;
    const nSec = /-s (\S+)/.exec((await apiPost<string>("/api/v1/node/install", { id: nid }, token)).data)![1];
    const ag = await connectFakeAgent(nSec);
    await sleep(40);

    expect(
      (
        await apiPost(
          "/api/v1/tunnel/create",
          { name: "ExpTunnel", type: 1, flow: 1, trafficRatio: 1, inNodeId: [{ nodeId: nid }] },
          token,
        )
      ).code,
    ).toBe(0);
    const tList = await apiPost<Array<{ id: number; name: string }>>("/api/v1/tunnel/list", {}, token);
    const tid = tList.data.find((t) => t.name === "ExpTunnel")!.id;

    expect(
      (
        await apiPost(
          "/api/v1/tunnel/user/assign",
          { userId: u1.id, tunnelId: tid, flow: 50, num: 5, expTime: tunExp, flowResetTime: 0 },
          token,
        )
      ).code,
    ).toBe(0);

    // 1. 仅更新用户到期时间（syncTunnelExpTime=false）-> 隧道到期时间保持 tunExp 不变
    const expOnlyUser = Date.now() + 60 * 86400_000;
    expect(
      (
        await apiPost(
          "/api/v1/user/update",
          { id: u1.id, user: "sync_exp_u1", flow: 100, num: 10, expTime: expOnlyUser, flowResetTime: 0, status: 1, syncTunnelExpTime: false },
          token,
        )
      ).code,
    ).toBe(0);
    const utAfterNoSync = await apiPost<Array<{ tunnelId: number; expTime: number }>>(
      "/api/v1/tunnel/user/list",
      { userId: u1.id },
      token,
    );
    expect(utAfterNoSync.data.find((r) => r.tunnelId === tid)?.expTime).toBe(tunExp);

    // 2. 显式 syncTunnelExpTime=true -> 同步更新隧道到期时间为 expWithSync
    const expWithSync = Date.now() + 90 * 86400_000;
    expect(
      (
        await apiPost(
          "/api/v1/user/update",
          { id: u1.id, user: "sync_exp_u1", flow: 100, num: 10, expTime: expWithSync, flowResetTime: 0, status: 1, syncTunnelExpTime: true },
          token,
        )
      ).code,
    ).toBe(0);
    const utAfterSync = await apiPost<Array<{ tunnelId: number; expTime: number }>>(
      "/api/v1/tunnel/user/list",
      { userId: u1.id },
      token,
    );
    expect(utAfterSync.data.find((r) => r.tunnelId === tid)?.expTime).toBe(expWithSync);

    ag.ws.close(1000, "done");
  });

  it("策略 DNS：TTL 缓存无缝切换保护（同域原子 PATCH + 90s 传播防震荡 + 冷却下限 + 动态尾流提前切换）", async () => {
    const settings = new Map<string, string>();
    const mockNodes = new Map<number, { id: number; name: string; serverIp: string; status: number }>([
      [1, { id: 1, name: "入口A", serverIp: "10.0.0.1", status: 1 }],
      [2, { id: 2, name: "入口B", serverIp: "10.0.0.2", status: 1 }],
      [3, { id: 3, name: "入口C", serverIp: "10.0.0.3", status: 1 }],
    ]);
    const mockDb = {
      getSetting: (k: string) => settings.get(k) ?? "",
      setSetting: (k: string, v: string) => {
        settings.set(k, v);
      },
      getNode: (id: number) => mockNodes.get(id) ?? null,
      listChains: () => [
        { nodeId: 1, chainType: 1, inx: 0 },
        { nodeId: 2, chainType: 1, inx: 1 },
        { nodeId: 3, chainType: 1, inx: 2 },
      ],
    } as unknown as Parameters<typeof handleDnsConfigSave>[0];

    const cfCalls: string[] = [];
    const cfRecords: Array<{ id: string; name: string; type: string; content: string; ttl: number; proxied: boolean }> = [];
    let recSeq = 1;
    const mockCfFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method || "GET").toUpperCase();
      cfCalls.push(`${method} ${url.pathname}`);
      if (method === "GET" && url.pathname === "/client/v4/zones") {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ id: "zone-ttl", name: "ttl.test", status: "active" }],
            result_info: { total_pages: 1 },
          }),
        );
      }
      if (method === "GET" && url.pathname === "/client/v4/zones/zone-ttl/dns_records") {
        const name = url.searchParams.get("name");
        return new Response(
          JSON.stringify({
            success: true,
            result: cfRecords.filter((r) => !name || r.name === name),
          }),
        );
      }
      if (method === "POST" && url.pathname === "/client/v4/zones/zone-ttl/dns_records") {
        const body = JSON.parse(String(init?.body || "{}"));
        const rec = {
          id: `ttl-rec-${recSeq++}`,
          name: body.name,
          type: body.type,
          content: body.content,
          ttl: body.ttl,
          proxied: Boolean(body.proxied),
        };
        cfRecords.push(rec);
        return new Response(JSON.stringify({ success: true, result: rec }));
      }
      if (method === "PATCH" && url.pathname.startsWith("/client/v4/zones/zone-ttl/dns_records/")) {
        const id = url.pathname.split("/").pop()!;
        const rec = cfRecords.find((r) => r.id === id);
        if (!rec) {
          return new Response(JSON.stringify({ success: false, errors: [{ message: "not found" }] }), { status: 404 });
        }
        const body = JSON.parse(String(init?.body || "{}"));
        rec.content = body.content;
        rec.ttl = body.ttl;
        rec.proxied = Boolean(body.proxied);
        return new Response(JSON.stringify({ success: true, result: rec }));
      }
      return new Response(JSON.stringify({ success: false, errors: [{ message: "unexpected" }] }), { status: 404 });
    };

    await handleDnsConfigSave(
      mockDb,
      { authMode: "token", apiKey: "cf-ttl-token-1234567890", syncZones: true },
      mockCfFetch,
    );

    // 1. 首次绑定创建 A 记录 (TTL 60s, cooldownSec=60s 故意设短以验证自动补齐到 90s 下限)
    const bind1 = await applyTunnelDnsPolicyOnSave(
      mockDb,
      20,
      [1, 2, 3],
      {
        enabled: true,
        domain: "edge.ttl.test",
        preferredNodeId: 1,
        peakBandwidthMbps: 50,
        peakDurationSec: 20,
        trafficLimitMb: 1000,
        cooldownSec: 60,
        ttl: 60,
        deferOnLargeDownload: false,
      },
      new Map(),
      mockCfFetch,
    );
    expect(bind1.ok).toBe(true);
    expect(cfRecords[0].id).toBe("ttl-rec-1");

    // 2. 同域编辑策略参数必须走原子 PATCH，不得触发 DELETE 造成 NXDOMAIN 负缓存空窗
    cfCalls.length = 0;
    const bind2 = await applyTunnelDnsPolicyOnSave(
      mockDb,
      20,
      [1, 2, 3],
      {
        enabled: true,
        domain: "edge.ttl.test",
        preferredNodeId: 1,
        peakBandwidthMbps: 50,
        peakDurationSec: 20,
        trafficLimitMb: 1000,
        cooldownSec: 60,
        ttl: 60,
        deferOnLargeDownload: false,
      },
      new Map(),
      mockCfFetch,
    );
    expect(bind2.ok).toBe(true);
    expect(cfCalls).toEqual(["PATCH /client/v4/zones/zone-ttl/dns_records/ttl-rec-1"]);

    // 3. 入口 A 峰值带宽持续达标 -> 自动切到入口 B，入口 A 冷却被自动兜底抬升至 90s（TTL 60s + 30s）
    const engine = new StrategyDnsEngine();
    const host = {
      db: mockDb,
      getTelemetryMap: () => new Map(),
      fetchImpl: mockCfFetch,
    };
    const t0 = 1_710_000_000_000;
    // 80 Mbps = 10_000_000 B/s
    await engine.onTelemetrySample(
      host,
      1,
      { cpuUsage: 20, memoryUsage: 20, uploadTraffic: 0, downloadTraffic: 0, uploadSpeed: 10_000_000, downloadSpeed: 10_000_000, uptime: 100 },
      t0,
    );
    await engine.onTelemetrySample(
      host,
      1,
      { cpuUsage: 20, memoryUsage: 20, uploadTraffic: 100_000_000, downloadTraffic: 100_000_000, uploadSpeed: 10_000_000, downloadSpeed: 10_000_000, uptime: 125 },
      t0 + 25_000,
    );
    const polB = engine.getPolicies(mockDb).get(20)!;
    expect(polB.activeNodeId).toBe(2);
    expect(polB.drainingNodeId).toBe(1);
    expect(polB.propagationUntil).toBe(t0 + 25_000 + 90_000);
    expect(polB.cooldownUntil["1"]).toBe(t0 + 25_000 + 90_000);
    expect(cfRecords[0].content).toBe("10.0.0.2");

    // 4. 在 90s TTL 传播稳定期内，即使入口 C 完全健康且无冷却、入口 B 持续高带宽 + 大流量，也严禁再次自动切换防震荡
    await engine.onTelemetrySample(
      host,
      2,
      { cpuUsage: 30, memoryUsage: 30, uploadTraffic: 10_000_000, downloadTraffic: 10_000_000, uploadSpeed: 10_000_000, downloadSpeed: 10_000_000, uptime: 200 },
      t0 + 35_000,
    );
    await engine.onTelemetrySample(
      host,
      2,
      { cpuUsage: 30, memoryUsage: 30, uploadTraffic: 410_000_000, downloadTraffic: 410_000_000, uploadSpeed: 10_000_000, downloadSpeed: 10_000_000, uptime: 245 },
      t0 + 80_000,
    );
    const polDuringProp = engine.getPolicies(mockDb).get(20)!;
    expect(polDuringProp.activeNodeId).toBe(2);
    expect(polDuringProp.highBwSinceMs).toBe(0);
    expect(cfRecords[0].content).toBe("10.0.0.2");

    // 5. 90s TTL 传播稳定期结束后 (t0 + 120s > t0 + 115s)：
    // 入口 B 累计流量达到 919.3 MB (< 1000 MB)，加上当前 3 MB/s × 30s(半个TTL) = ~85.8 MB 预计尾流 >= 1000 MB，
    // 在撞上限速线之前提前无缝切换到入口 C，且切换原因明确标注 TTL 排空余量
    await engine.onTelemetrySample(
      host,
      2,
      {
        cpuUsage: 15,
        memoryUsage: 25,
        uploadTraffic: 492_000_000,
        downloadTraffic: 492_000_000,
        uploadSpeed: 1_500_000,
        downloadSpeed: 1_500_000,
        uptime: 285,
      },
      t0 + 120_000,
    );
    const polC = engine.getPolicies(mockDb).get(20)!;
    expect(polC.activeNodeId).toBe(3);
    expect(polC.activeIp).toBe("10.0.0.3");
    expect(polC.drainingNodeId).toBe(2);
    expect(polC.propagationUntil).toBe(t0 + 120_000 + 90_000);
    expect(polC.lastSwitchReason).toContain("累计流量预留 TTL 排空余量达标");
    expect(polC.lastSwitchReason).toContain("入口B → 入口C");
    expect(cfRecords[0].content).toBe("10.0.0.3");
  });

  it("编辑转发支持修改关联隧道：自动迁移新节点、清理旧节点、端口自动分配与离线回滚", async () => {
    const login = await apiPost<{ token: string }>("/api/v1/user/login", {
      username: "dnsadmin",
      password: "DnsPassword#2026",
    });
    const token = login.data.token;

    // 1. 创建两个入口节点（NodeA 端口 31000-31010，NodeB 端口 31000-31005，NodeC 端口 32000-32005）
    expect(
      (await apiPost("/api/v1/node/create", { name: "MigNodeA", serverIp: "10.50.0.1", port: "31000-31010" }, token))
        .code,
    ).toBe(0);
    expect(
      (await apiPost("/api/v1/node/create", { name: "MigNodeB", serverIp: "10.50.0.2", port: "31000-31005" }, token))
        .code,
    ).toBe(0);
    expect(
      (await apiPost("/api/v1/node/create", { name: "MigNodeC", serverIp: "10.50.0.3", port: "32000-32005" }, token))
        .code,
    ).toBe(0);
    const nList = await apiPost<Array<{ id: number; name: string }>>("/api/v1/node/list", {}, token);
    const nA = nList.data.find((n) => n.name === "MigNodeA")!.id;
    const nB = nList.data.find((n) => n.name === "MigNodeB")!.id;
    const nC = nList.data.find((n) => n.name === "MigNodeC")!.id;

    const secA = /-s (\S+)/.exec((await apiPost<string>("/api/v1/node/install", { id: nA }, token)).data)![1];
    const secB = /-s (\S+)/.exec((await apiPost<string>("/api/v1/node/install", { id: nB }, token)).data)![1];
    const secC = /-s (\S+)/.exec((await apiPost<string>("/api/v1/node/install", { id: nC }, token)).data)![1];
    const agA = await connectFakeAgent(secA);
    const agB = await connectFakeAgent(secB);
    const agC = await connectFakeAgent(secC);
    await sleep(40);

    // 2. 创建 3 条端口转发隧道
    expect(
      (await apiPost("/api/v1/tunnel/create", { name: "MigTunnelA", type: 1, flow: 1, trafficRatio: 1, inNodeId: [{ nodeId: nA }] }, token)).code,
    ).toBe(0);
    expect(
      (await apiPost("/api/v1/tunnel/create", { name: "MigTunnelB", type: 1, flow: 1, trafficRatio: 1, inNodeId: [{ nodeId: nB }] }, token)).code,
    ).toBe(0);
    expect(
      (await apiPost("/api/v1/tunnel/create", { name: "MigTunnelC", type: 1, flow: 1, trafficRatio: 1, inNodeId: [{ nodeId: nC }] }, token)).code,
    ).toBe(0);
    const tList = await apiPost<Array<{ id: number; name: string }>>("/api/v1/tunnel/list", {}, token);
    const tA = tList.data.find((t) => t.name === "MigTunnelA")!.id;
    const tB = tList.data.find((t) => t.name === "MigTunnelB")!.id;
    const tC = tList.data.find((t) => t.name === "MigTunnelC")!.id;

    // 3. 在 MigTunnelA 上新建转发（端口 31002）
    expect(
      (
        await apiPost(
          "/api/v1/forward/create",
          { name: "MigFwd", tunnelId: tA, inPort: 31002, remoteAddr: "1.2.3.4:8080", strategy: "fifo" },
          token,
        )
      ).code,
    ).toBe(0);
    let fList = await apiPost<Array<{ id: number; userId: number; name: string; tunnelId: number; inIp: string; inPort: number }>>(
      "/api/v1/forward/list",
      {},
      token,
    );
    const fwd = fList.data.find((f) => f.name === "MigFwd")!;
    expect(fwd.tunnelId).toBe(tA);
    expect(fwd.inPort).toBe(31002);
    expect(fwd.inIp).toBe("10.50.0.1:31002");

    // 4. 编辑转发切换到 MigTunnelB（保留端口 31002）：NodeB 收到 AddService，NodeA 收到 DeleteService
    agA.received.length = 0;
    agB.received.length = 0;
    expect(
      (
        await apiPost(
          "/api/v1/forward/update",
          { id: fwd.id, userId: fwd.userId, name: "MigFwd-B", tunnelId: tB, inPort: 31002, remoteAddr: "1.2.3.4:8080", strategy: "fifo" },
          token,
        )
      ).code,
    ).toBe(0);
    fList = await apiPost<Array<{ id: number; userId: number; name: string; tunnelId: number; inIp: string; inPort: number }>>(
      "/api/v1/forward/list",
      {},
      token,
    );
    const fwdAfterB = fList.data.find((f) => f.id === fwd.id)!;
    expect(fwdAfterB.tunnelId).toBe(tB);
    expect(fwdAfterB.inPort).toBe(31002);
    expect(fwdAfterB.inIp).toBe("10.50.0.2:31002");
    expect(agB.received.some((m) => m.type === "AddService")).toBe(true);
    expect(agA.received.some((m) => m.type === "DeleteService")).toBe(true);

    // 5. 切换到端口范围不兼容的 MigTunnelC：保留原端口 31002 应报错并提示可清空入口端口；留空 inPort=null 则自动分配 32000
    const badPortRes = await apiPost(
      "/api/v1/forward/update",
      { id: fwd.id, userId: fwd.userId, name: "MigFwd-C", tunnelId: tC, inPort: 31002, remoteAddr: "1.2.3.4:8080", strategy: "fifo" },
      token,
    );
    expect(badPortRes.code).not.toBe(0);
    expect(badPortRes.msg).toContain("可清空入口端口以自动分配");

    agB.received.length = 0;
    agC.received.length = 0;
    expect(
      (
        await apiPost(
          "/api/v1/forward/update",
          { id: fwd.id, userId: fwd.userId, name: "MigFwd-C", tunnelId: tC, inPort: null, remoteAddr: "1.2.3.4:8080", strategy: "fifo" },
          token,
        )
      ).code,
    ).toBe(0);
    fList = await apiPost<Array<{ id: number; userId: number; name: string; tunnelId: number; inIp: string; inPort: number }>>(
      "/api/v1/forward/list",
      {},
      token,
    );
    const fwdAfterC = fList.data.find((f) => f.id === fwd.id)!;
    expect(fwdAfterC.tunnelId).toBe(tC);
    expect(fwdAfterC.inPort).toBe(32000);
    expect(fwdAfterC.inIp).toBe("10.50.0.3:32000");
    expect(agC.received.some((m) => m.type === "AddService")).toBe(true);
    expect(agB.received.some((m) => m.type === "DeleteService")).toBe(true);

    // 6. 目标节点离线时切换失败且不破坏当前隧道与端口
    agA.ws.close(1000, "offline");
    await sleep(40);
    const offlineRes = await apiPost(
      "/api/v1/forward/update",
      { id: fwd.id, userId: fwd.userId, name: "MigFwd-BackA", tunnelId: tA, inPort: null, remoteAddr: "1.2.3.4:8080", strategy: "fifo" },
      token,
    );
    expect(offlineRes.code).not.toBe(0);
    fList = await apiPost<Array<{ id: number; userId: number; name: string; tunnelId: number; inIp: string; inPort: number }>>(
      "/api/v1/forward/list",
      {},
      token,
    );
    const fwdIntact = fList.data.find((f) => f.id === fwd.id)!;
    expect(fwdIntact.tunnelId).toBe(tC);
    expect(fwdIntact.inPort).toBe(32000);

    agB.ws.close(1000, "done");
    agC.ws.close(1000, "done");
  });

  it("关闭策略 DNS 自动恢复入口 IP、触发零中断自愈校验且多入口诊断展示来源 IP", async () => {
    const liveRecords: Array<{
      id: string;
      name: string;
      type: string;
      content: string;
      ttl: number;
      proxied: boolean;
    }> = [];
    let nextRecId = 100;
    const origFetch = globalThis.fetch.bind(globalThis);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!urlStr.startsWith("https://api.cloudflare.com/client/v4")) {
        return origFetch(input as any, init);
      }
      const u = new URL(urlStr);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && u.pathname === "/client/v4/zones") {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ id: "z-heal", name: "heal.test", status: "active" }],
            result_info: { page: 1, per_page: 50, total_count: 1, total_pages: 1 },
          }),
        );
      }
      if (method === "GET" && u.pathname === "/client/v4/zones/z-heal/dns_records") {
        const nameFilter = u.searchParams.get("name");
        const matched = nameFilter
          ? liveRecords.filter((r) => r.name.toLowerCase() === nameFilter.toLowerCase())
          : liveRecords;
        return new Response(JSON.stringify({ success: true, result: matched }));
      }
      if (method === "DELETE" && u.pathname.startsWith("/client/v4/zones/z-heal/dns_records/")) {
        const id = u.pathname.split("/").pop()!;
        const idx = liveRecords.findIndex((r) => r.id === id);
        if (idx >= 0) liveRecords.splice(idx, 1);
        return new Response(JSON.stringify({ success: true, result: { id } }));
      }
      if (method === "POST" && u.pathname === "/client/v4/zones/z-heal/dns_records") {
        const b = JSON.parse(String(init?.body || "{}"));
        const rec = {
          id: `heal-${nextRecId++}`,
          name: b.name,
          type: b.type,
          content: b.content,
          ttl: b.ttl,
          proxied: Boolean(b.proxied),
        };
        liveRecords.push(rec);
        return new Response(JSON.stringify({ success: true, result: rec }));
      }
      return new Response(JSON.stringify({ success: false, errors: [{ message: "unexpected cf call" }] }), {
        status: 404,
      });
    });

    try {
      const st = await apiPost<{ needSetup: boolean }>("/api/v1/setup/status");
      let token = "";
      if (st.data?.needSetup) {
        const init = await apiPost<{ token: string }>("/api/v1/setup/init", {
          username: "dnsadmin",
          password: "DnsPassword#2026",
        });
        token = init.data.token;
      } else {
        const login = await apiPost<{ token: string }>("/api/v1/user/login", {
          username: "dnsadmin",
          password: "DnsPassword#2026",
        });
        token = login.data.token;
      }

      // 配置 CF 域名 heal.test
      expect(
        (
          await apiPost(
            "/api/v1/dns/config/save",
            { authMode: "token", apiKey: "heal-cf-token-1234567890", syncZones: true },
            token,
          )
        ).code,
      ).toBe(0);

      // 创建 2 个入口节点 + 1 个出口节点
      for (const item of [
        { name: "HealIn1", serverIp: "10.60.0.1", port: "33000-33020" },
        { name: "HealIn2", serverIp: "10.60.0.2", port: "33000-33020" },
        { name: "HealOut", serverIp: "10.60.0.9", port: "33000-33020" },
      ]) {
        expect((await apiPost("/api/v1/node/create", item, token)).code).toBe(0);
      }
      const nList = await apiPost<Array<{ id: number; name: string }>>("/api/v1/node/list", {}, token);
      const in1 = nList.data.find((n) => n.name === "HealIn1")!.id;
      const in2 = nList.data.find((n) => n.name === "HealIn2")!.id;
      const out1 = nList.data.find((n) => n.name === "HealOut")!.id;

      const secIn1 = /-s (\S+)/.exec((await apiPost<string>("/api/v1/node/install", { id: in1 }, token)).data)![1];
      const secIn2 = /-s (\S+)/.exec((await apiPost<string>("/api/v1/node/install", { id: in2 }, token)).data)![1];
      const secOut = /-s (\S+)/.exec((await apiPost<string>("/api/v1/node/install", { id: out1 }, token)).data)![1];
      const agIn1 = await connectFakeAgent(secIn1);
      const agIn2 = await connectFakeAgent(secIn2);
      const agOut = await connectFakeAgent(secOut);
      await sleep(50);

      // 1. 创建双入口隧道转发并启用策略 DNS（syncInIp=true）
      expect(
        (
          await apiPost(
            "/api/v1/tunnel/create",
            {
              name: "HealDnsTunnel",
              type: 2,
              flow: 2,
              trafficRatio: 1,
              inNodeId: [{ nodeId: in1 }, { nodeId: in2 }],
              chainNodes: [],
              outNodeId: [{ nodeId: out1, chainType: 3, protocol: "tls", strategy: "round" }],
              dnsPolicy: {
                enabled: true,
                domain: "entry.heal.test",
                preferredNodeId: in1,
                peakBandwidthMbps: 100,
                peakDurationSec: 30,
                trafficLimitMb: 2048,
                cooldownSec: 180,
                syncInIp: true,
              },
            },
            token,
          )
        ).code,
      ).toBe(0);
      const tList1 = await apiPost<Array<{ id: number; name: string; inIp: string }>>(
        "/api/v1/tunnel/list",
        {},
        token,
      );
      const tun = tList1.data.find((t) => t.name === "HealDnsTunnel")!;
      expect(tun.inIp).toBe("entry.heal.test");
      expect(liveRecords).toHaveLength(1);
      expect(liveRecords[0].content).toBe("10.60.0.1");

      // 在该隧道下建一条转发
      expect(
        (
          await apiPost(
            "/api/v1/forward/create",
            { name: "HealFwd", tunnelId: tun.id, inPort: 33005, remoteAddr: "1.1.1.1:443", strategy: "fifo" },
            token,
          )
        ).code,
      ).toBe(0);
      let fList = await apiPost<Array<{ id: number; name: string; inIp: string }>>(
        "/api/v1/forward/list",
        {},
        token,
      );
      expect(fList.data.find((f) => f.name === "HealFwd")!.inIp).toBe("entry.heal.test:33005");

      // 2. 模拟编辑关闭策略 DNS（即使前端仍把旧策略域名 entry.heal.test 放在 inIp 提交，且节点列表未变更）
      agIn1.received.length = 0;
      agIn2.received.length = 0;
      agOut.received.length = 0;
      expect(
        (
          await apiPost(
            "/api/v1/tunnel/update",
            {
              id: tun.id,
              name: "HealDnsTunnel",
              type: 2,
              flow: 2,
              trafficRatio: 1,
              inIp: "entry.heal.test",
              inNodeId: [{ nodeId: in1 }, { nodeId: in2 }],
              chainNodes: [],
              outNodeId: [{ nodeId: out1, chainType: 3, protocol: "tls", strategy: "round" }],
              dnsPolicy: {
                enabled: false,
                domain: "entry.heal.test",
                syncInIp: true,
              },
            },
            token,
          )
        ).code,
      ).toBe(0);

      // 2a. 策略域名 CF A 记录已清理，tunnel.inIp 与 forward.inIp 均自动恢复为两个入口节点真实 IP
      expect(liveRecords).toHaveLength(0);
      const tList2 = await apiPost<Array<{ id: number; name: string; inIp: string; dnsPolicy?: any }>>(
        "/api/v1/tunnel/list",
        {},
        token,
      );
      const tunAfter = tList2.data.find((t) => t.id === tun.id)!;
      expect(tunAfter.inIp).toBe("10.60.0.1,10.60.0.2");
      expect(tunAfter.dnsPolicy ?? null).toBeNull();

      fList = await apiPost<Array<{ id: number; name: string; inIp: string }>>(
        "/api/v1/forward/list",
        {},
        token,
      );
      expect(fList.data.find((f) => f.name === "HealFwd")!.inIp).toBe("10.60.0.1:33005,10.60.0.2:33005");

      // 2b. 零中断自愈校验已自动同步在线节点：出口补齐 _tls，双入口热更新 chains_{id} 并校验转发服务，且不触发断流 UpdateService/PauseService
      expect(agOut.received.some((m) => m.type === "AddService")).toBe(true);
      expect(agOut.received.some((m) => m.type === "UpdateService" || m.type === "PauseService")).toBe(false);
      for (const ag of [agIn1, agIn2]) {
        expect(ag.received.some((m) => m.type === "UpdateChains")).toBe(true);
        expect(ag.received.some((m) => m.type === "AddService")).toBe(true);
        expect(ag.received.some((m) => m.type === "UpdateService" || m.type === "PauseService")).toBe(false);
      }

      // 3. 隧道诊断返回每条入口探测各自的 sourceIp，避免双入口只显示相同出口 IP 产生混淆
      const diagRes = await apiPost<{
        results: Array<{ nodeId: number; sourceIp?: string; targetIp: string; fromChainType: number }>;
      }>("/api/v1/tunnel/diagnose", { tunnelId: tun.id }, token);
      expect(diagRes.code).toBe(0);
      const entryDiags = diagRes.data.results.filter((r) => r.fromChainType === 1);
      expect(entryDiags).toHaveLength(2);
      expect(entryDiags.map((r) => r.sourceIp).sort()).toEqual(["10.60.0.1", "10.60.0.2"]);
      expect(entryDiags.every((r) => r.targetIp === "10.60.0.9")).toBe(true);

      agIn1.ws.close(1000, "done");
      agIn2.ws.close(1000, "done");
      agOut.ws.close(1000, "done");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("普通用户首页周期用量：今日/本周/本月统计（含自然周一边界、跨年跨月、新用户首小时与流量重置）", async () => {
    // 1. 单元测试：formatLocalWeekStart（UTC+8，周一为一周第一天）
    const tz = 480;
    expect(formatLocalWeekStart(Date.parse("2026-12-19T08:00:00+08:00"), tz)).toBe("2026-12-14"); // 周六
    expect(formatLocalWeekStart(Date.parse("2026-12-20T23:59:59+08:00"), tz)).toBe("2026-12-14"); // 周日
    expect(formatLocalWeekStart(Date.parse("2026-12-14T00:00:01+08:00"), tz)).toBe("2026-12-14"); // 周一
    expect(formatLocalWeekStart(Date.parse("2027-01-01T10:00:00+08:00"), tz)).toBe("2026-12-28"); // 跨年周五

    // 2. 单元测试：computeUserFlowSummary 覆盖跨周/跨月/00:00归属昨日/重置流量
    const makeMockDb = (
      statsRows: Array<{ user_id: number; flow: number; total_flow: number; created_time: number }>,
      dailyRows: Array<{ user_id: number; day: string; flow: number }>,
    ) => {
      const exec = (sql: string, ...args: unknown[]) => {
        if (sql.includes("FROM statistics_flow WHERE user_id = ? AND created_time >=")) {
          const [uid, since] = args as [number, number];
          const sum = statsRows
            .filter((r) => r.user_id === uid && r.created_time >= since)
            .reduce((acc, r) => acc + r.flow, 0);
          return { one: () => ({ s: sum }), toArray: () => [{ s: sum }] };
        }
        if (sql.includes("FROM statistics_flow") && sql.includes("created_time > ?")) {
          const [uid, since] = args as [number, number];
          const sum = statsRows
            .filter((r) => r.user_id === uid && r.created_time > since)
            .slice(-24)
            .reduce((acc, r) => acc + r.flow, 0);
          return { one: () => ({ s: sum }), toArray: () => [{ s: sum }] };
        }
        if (sql.includes("FROM user_flow_daily WHERE user_id = ? AND day = ?")) {
          const [uid, day] = args as [number, string];
          const sum = dailyRows
            .filter((r) => r.user_id === uid && r.day === day)
            .reduce((acc, r) => acc + r.flow, 0);
          return { one: () => ({ s: sum }), toArray: () => [{ s: sum }] };
        }
        if (sql.includes("FROM user_flow_daily WHERE user_id = ? AND day >= ? AND day < ?")) {
          const [uid, from, to] = args as [number, string, string];
          const sum = dailyRows
            .filter((r) => r.user_id === uid && r.day >= from && r.day < to)
            .reduce((acc, r) => acc + r.flow, 0);
          return { one: () => ({ s: sum }), toArray: () => [{ s: sum }] };
        }
        if (sql.includes("SELECT total_flow FROM statistics_flow")) {
          const [uid] = args as [number];
          const matched = statsRows.filter((r) => r.user_id === uid);
          const last = matched.length > 0 ? [{ total_flow: matched[matched.length - 1].total_flow }] : [];
          return { one: () => last[0], toArray: () => last };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      };
      return { sql: { exec } } as unknown as PanelDB;
    };

    // 2a. 周六 2026-12-19 10:30（同月不同周）
    const satNow = Date.parse("2026-12-19T10:30:00+08:00");
    const satDayStart = localDayStartMs(satNow, tz);
    const mockDb1 = makeMockDb(
      [
        // 超过 24 小时前（昨日 09:00），不应计入最近 24 小时
        { user_id: 7, flow: 777, total_flow: 4001, created_time: satNow - 25 * 3600_000 },
        // 00:00:05 整点统计属于昨日最后一小时，不计入今日，但仍在最近 24 小时内
        { user_id: 7, flow: 999, total_flow: 5000, created_time: satDayStart + 5_000 },
        // 今日 09:00 整点入账 300
        { user_id: 7, flow: 300, total_flow: 5300, created_time: satDayStart + 9 * 3600_000 },
      ],
      [
        { user_id: 7, day: "2026-12-05", flow: 2000 }, // 本月但非本周
        { user_id: 7, day: "2026-12-14", flow: 1000 }, // 本周一
        { user_id: 7, day: "2026-12-18", flow: 500 },  // 本周五
        { user_id: 7, day: "2026-12-19", flow: 300 },  // 今日已入账
      ],
    );
    const baseUser = {
      id: 7,
      user: "u7",
      pwd: "",
      roleId: 1,
      expTime: satNow + 86_400_000,
      flow: 100,
      inFlow: 3000,
      outFlow: 2450, // total=5450 => pending = 5450 - 5300 = 150
      flowResetTime: 1,
      num: 10,
      speedLimit: 0,
      createdTime: satDayStart - 10 * 86_400_000,
      updatedTime: null,
      status: 1,
    };
    const sum1 = computeUserFlowSummary(mockDb1, baseUser, tz, satNow);
    expect(sum1.todayFlow).toBe(450);            // 300 + 150（不含 00:00 的 999）
    expect(sum1.last24hFlow).toBe(999 + 300 + 150); // 1449（含 24h 内的 00:00，不含 25h 前的 777）
    expect(sum1.weekFlow).toBe(1000 + 500 + 450); // 1950
    expect(sum1.monthFlow).toBe(2000 + 1000 + 500 + 450); // 3950

    // 2b. 流量中途被重置（used=80 < lastTotal=5300 => pending=80，今日/最近24h/本周/本月历史不丢失）
    const sumReset = computeUserFlowSummary(
      mockDb1,
      { ...baseUser, inFlow: 50, outFlow: 30 },
      tz,
      satNow,
    );
    expect(sumReset.todayFlow).toBe(380);
    expect(sumReset.last24hFlow).toBe(999 + 300 + 80);
    expect(sumReset.weekFlow).toBe(1880);
    expect(sumReset.monthFlow).toBe(3880);

    // 2c. 跨年跨月周五 2027-01-01 10:30：本周含 2026-12-28..31，本月仅含 2027-01-01
    const jan1Now = Date.parse("2027-01-01T10:30:00+08:00");
    const jan1Start = localDayStartMs(jan1Now, tz);
    const mockDbCross = makeMockDb(
      [{ user_id: 8, flow: 100, total_flow: 100, created_time: jan1Start + 3600_000 }],
      [
        { user_id: 8, day: "2026-12-27", flow: 5000 }, // 上周日（不计入本周/本月）
        { user_id: 8, day: "2026-12-28", flow: 700 },  // 本周一（计入本周，不计入 1 月）
        { user_id: 8, day: "2026-12-31", flow: 800 },  // 本周四（计入本周，不计入 1 月）
      ],
    );
    const sumCross = computeUserFlowSummary(
      mockDbCross,
      { ...baseUser, id: 8, inFlow: 120, outFlow: 30 }, // total=150 => pending=50
      tz,
      jan1Now,
    );
    expect(sumCross.todayFlow).toBe(150);
    expect(sumCross.weekFlow).toBe(700 + 800 + 150);
    expect(sumCross.monthFlow).toBe(150);

    // 3. 端到端验证：普通用户调用 /api/v1/user/package 实时看到 todayFlow / weekFlow / monthFlow
    const st = await apiPost<{ needSetup: boolean }>("/api/v1/setup/status");
    let adminToken = "";
    if (st.data?.needSetup) {
      const init = await apiPost<{ token: string }>("/api/v1/setup/init", {
        username: "dnsadmin",
        password: "DnsPassword#2026",
      });
      adminToken = init.data.token;
    } else {
      const login = await apiPost<{ token: string }>("/api/v1/user/login", {
        username: "dnsadmin",
        password: "DnsPassword#2026",
      });
      adminToken = login.data.token;
    }

    expect(
      (
        await apiPost(
          "/api/v1/user/create",
          {
            user: "flow_pkg_user",
            pwd: "UserPass#2026",
            flow: 100,
            num: 5,
            expTime: Date.now() + 30 * 86_400_000,
            flowResetTime: 1,
          },
          adminToken,
        )
      ).code,
    ).toBe(0);
    const uList = await apiPost<Array<{ id: number; user: string }>>("/api/v1/user/list", {}, adminToken);
    const normalUser = uList.data.find((u) => u.user === "flow_pkg_user")!;
    const userLogin = await apiPost<{ token: string }>("/api/v1/user/login", {
      username: "flow_pkg_user",
      password: "UserPass#2026",
    });
    expect(userLogin.code).toBe(0);
    const userToken = userLogin.data.token;

    // 初始为 0
    const pkg0 = await apiPost<{ todayFlow: number; weekFlow: number; monthFlow: number }>(
      "/api/v1/user/package",
      {},
      userToken,
    );
    expect(pkg0.code).toBe(0);
    expect(pkg0.data.todayFlow).toBe(0);
    expect(pkg0.data.weekFlow).toBe(0);
    expect(pkg0.data.monthFlow).toBe(0);

    // 建节点 + 隧道 + 分配权限 + 建转发，并上报第一笔流量（尚未跑整点任务时即可实时看到）
    expect(
      (await apiPost("/api/v1/node/create", { name: "PkgNode", serverIp: "10.70.0.1", port: "34000-34010" }, adminToken))
        .code,
    ).toBe(0);
    const nList = await apiPost<Array<{ id: number; name: string }>>("/api/v1/node/list", {}, adminToken);
    const pkgNodeId = nList.data.find((n) => n.name === "PkgNode")!.id;
    const pkgSec = /-s (\S+)/.exec(
      (await apiPost<string>("/api/v1/node/install", { id: pkgNodeId }, adminToken)).data,
    )![1];
    const pkgAg = await connectFakeAgent(pkgSec);
    await sleep(40);

    expect(
      (
        await apiPost(
          "/api/v1/tunnel/create",
          { name: "PkgTunnel", type: 1, flow: 1, trafficRatio: 1, inNodeId: [{ nodeId: pkgNodeId }] },
          adminToken,
        )
      ).code,
    ).toBe(0);
    const tList = await apiPost<Array<{ id: number; name: string }>>("/api/v1/tunnel/list", {}, adminToken);
    const pkgTunnelId = tList.data.find((t) => t.name === "PkgTunnel")!.id;

    expect(
      (
        await apiPost(
          "/api/v1/tunnel/user/assign",
          {
            userId: normalUser.id,
            tunnelId: pkgTunnelId,
            flow: 100,
            num: 5,
            expTime: Date.now() + 30 * 86_400_000,
            flowResetTime: 1,
          },
          adminToken,
        )
      ).code,
    ).toBe(0);
    const utList = await apiPost<Array<{ id: number; tunnelId: number }>>(
      "/api/v1/tunnel/user/list",
      { userId: normalUser.id },
      adminToken,
    );
    const pkgUtId = utList.data.find((ut) => ut.tunnelId === pkgTunnelId)!.id;

    expect(
      (
        await apiPost(
          "/api/v1/forward/create",
          { name: "PkgFwd", tunnelId: pkgTunnelId, inPort: 34001, remoteAddr: "1.1.1.1:443", strategy: "fifo" },
          userToken,
        )
      ).code,
    ).toBe(0);
    const fList = await apiPost<Array<{ id: number; name: string }>>("/api/v1/forward/list", {}, userToken);
    const pkgFwdId = fList.data.find((f) => f.name === "PkgFwd")!.id;

    const uploadFlow = async (up: number, down: number) => {
      const resp = await SELF.fetch(`https://panel.test/flow/upload?secret=${pkgSec}`, {
        method: "POST",
        body: encryptForNode(
          pkgSec,
          JSON.stringify([{ n: `${pkgFwdId}_${normalUser.id}_${pkgUtId}`, u: up, d: down }]),
        ),
      });
      expect(await resp.text()).toBe("ok");
    };

    // 首次上报 600KB（尚未触发整点任务，因新用户为今日新建，应实时体现在今日/最近24h/本周/本月）
    await uploadFlow(200_000, 400_000);
    const pkgLive1 = await apiPost<{ todayFlow: number; last24hFlow: number; weekFlow: number; monthFlow: number }>(
      "/api/v1/user/package",
      {},
      userToken,
    );
    expect(pkgLive1.data.todayFlow).toBe(600_000);
    expect(pkgLive1.data.last24hFlow).toBe(600_000);
    expect(pkgLive1.data.weekFlow).toBe(600_000);
    expect(pkgLive1.data.monthFlow).toBe(600_000);

    // 触发整点统计后继续上报 250KB -> 合计 850KB
    const stub = env.PANEL_HUB.getByName("main");
    await stub.runHourlyStats();
    await uploadFlow(100_000, 150_000);
    const pkgLive2 = await apiPost<{ todayFlow: number; last24hFlow: number; weekFlow: number; monthFlow: number }>(
      "/api/v1/user/package",
      {},
      userToken,
    );
    expect(pkgLive2.data.todayFlow).toBe(850_000);
    expect(pkgLive2.data.last24hFlow).toBe(850_000);
    expect(pkgLive2.data.weekFlow).toBe(850_000);
    expect(pkgLive2.data.monthFlow).toBe(850_000);

    // 管理员重置用户流量后再上报 100KB -> 已入账 600KB + 重置后新增 100KB = 700KB（不归零丢失）
    expect((await apiPost("/api/v1/user/reset", { id: normalUser.id, type: 1 }, adminToken)).code).toBe(0);
    await uploadFlow(40_000, 60_000);
    const pkgAfterReset = await apiPost<{ todayFlow: number; last24hFlow: number; weekFlow: number; monthFlow: number }>(
      "/api/v1/user/package",
      {},
      userToken,
    );
    expect(pkgAfterReset.data.todayFlow).toBe(700_000);
    expect(pkgAfterReset.data.last24hFlow).toBe(700_000);
    expect(pkgAfterReset.data.weekFlow).toBe(700_000);
    expect(pkgAfterReset.data.monthFlow).toBe(700_000);

    pkgAg.ws.close(1000, "done");
  });

  it("隧道限速全链路：每隧道默认卡片、用户全局上限优先、管理员可选、北京时间到期自动移除与旧配置对账", async () => {
    const st = await apiPost<{ needSetup: boolean }>("/api/v1/setup/status");
    let adminToken = "";
    if (st.data?.needSetup) {
      const init = await apiPost<{ token: string }>("/api/v1/setup/init", {
        username: "dnsadmin",
        password: "DnsPassword#2026",
      });
      adminToken = init.data.token;
    } else {
      const login = await apiPost<{ token: string }>("/api/v1/user/login", {
        username: "dnsadmin",
        password: "DnsPassword#2026",
      });
      adminToken = login.data.token;
    }

    // 1. 建两个节点（在线入口 + 出口），创建隧道后令出口离线，验证每隧道自动出现限速卡片且离线出口不阻塞维护
    expect(
      (await apiPost("/api/v1/node/create", { name: "LimEntry", serverIp: "10.80.0.1", port: "35000-35020" }, adminToken))
        .code,
    ).toBe(0);
    expect(
      (await apiPost("/api/v1/node/create", { name: "LimExit", serverIp: "10.80.0.2", port: "35000-35020" }, adminToken))
        .code,
    ).toBe(0);
    const nList = await apiPost<Array<{ id: number; name: string }>>("/api/v1/node/list", {}, adminToken);
    const entryId = nList.data.find((n) => n.name === "LimEntry")!.id;
    const exitId = nList.data.find((n) => n.name === "LimExit")!.id;
    const entrySec = /-s (\S+)/.exec(
      (await apiPost<string>("/api/v1/node/install", { id: entryId }, adminToken)).data,
    )![1];
    const exitSec = /-s (\S+)/.exec(
      (await apiPost<string>("/api/v1/node/install", { id: exitId }, adminToken)).data,
    )![1];

    let failFirstUpdateLimiter = false;
    const agEntry = await connectFakeAgent(entrySec, (cmd) => {
      if (cmd.type === "UpdateLimiters" && failFirstUpdateLimiter) {
        failFirstUpdateLimiter = false;
        return { message: `limiter ${cmd.data?.limiter} not found` };
      }
      return { message: "OK" };
    });
    const agExit = await connectFakeAgent(exitSec);
    await sleep(40);

    expect(
      (
        await apiPost(
          "/api/v1/tunnel/create",
          {
            name: "LimTunnel",
            type: 2,
            flow: 2,
            trafficRatio: 1,
            inNodeId: [{ nodeId: entryId, chainType: 1 }],
            chainNodes: [],
            outNodeId: [{ nodeId: exitId, chainType: 3, protocol: "tls", strategy: "round" }],
          },
          adminToken,
        )
      ).code,
    ).toBe(0);
    const tList = await apiPost<Array<{ id: number; name: string }>>("/api/v1/tunnel/list", {}, adminToken);
    const limTunnelId = tList.data.find((t) => t.name === "LimTunnel")!.id;

    // 令出口节点离线，验证限速维护不受非入口离线节点阻塞
    agExit.close();
    await sleep(40);

    type SpeedCardResp = {
      tunnelId: number;
      tunnelName: string;
      tunnelType: number;
      rules: Array<{
        userId: number;
        userName: string;
        roleId: number;
        userGlobalSpeed: number;
        speed: number;
        effectiveSpeed: number;
        cappedByGlobal: boolean;
        expireTime: number;
      }>;
    };

    // 新建隧道后，限速列表自动包含该隧道的默认卡片
    const initCards = await apiPost<SpeedCardResp[]>("/api/v1/speed-limit/list", {}, adminToken);
    expect(initCards.code).toBe(0);
    const limCard0 = initCards.data.find((c) => c.tunnelId === limTunnelId);
    expect(limCard0).toBeDefined();
    expect(limCard0?.tunnelName).toBe("LimTunnel");
    expect(limCard0?.rules).toEqual([]);

    // 2. 创建带全局限速上限 50 Mbps 的普通用户，校验可添加用户列表包含管理员自己
    const futureExp = Date.now() + 30 * 86_400_000;
    expect(
      (
        await apiPost(
          "/api/v1/user/create",
          {
            user: "lim_user",
            pwd: "LimUser#2026",
            flow: 100,
            num: 5,
            expTime: futureExp,
            flowResetTime: 0,
            speedLimit: 50,
          },
          adminToken,
        )
      ).code,
    ).toBe(0);
    const spUsers = await apiPost<Array<{ id: number; user: string; roleId: number; speedLimit: number }>>(
      "/api/v1/speed-limit/users",
      {},
      adminToken,
    );
    expect(spUsers.code).toBe(0);
    const adminUser = spUsers.data.find((u) => u.roleId === 0)!;
    const limUser = spUsers.data.find((u) => u.user === "lim_user")!;
    expect(adminUser).toBeDefined();
    expect(limUser.speedLimit).toBe(50);

    const limUserToken = (
      await apiPost<{ token: string }>("/api/v1/user/login", {
        username: "lim_user",
        password: "LimUser#2026",
      })
    ).data.token;

    expect(
      (
        await apiPost(
          "/api/v1/tunnel/user/assign",
          {
            userId: limUser.id,
            tunnelId: limTunnelId,
            flow: 100,
            num: 5,
            expTime: futureExp,
            flowResetTime: 0,
          },
          adminToken,
        )
      ).code,
    ).toBe(0);

    // 普通用户新建转发 -> 自动按全局上限 50 Mbps 下发 u_{uid}（并验证 not found 回退 AddLimiters）
    agEntry.received.length = 0;
    failFirstUpdateLimiter = true;
    expect(
      (
        await apiPost(
          "/api/v1/forward/create",
          { name: "LimFwd1", tunnelId: limTunnelId, inPort: 35001, remoteAddr: "1.1.1.1:443", strategy: "fifo" },
          limUserToken,
        )
      ).code,
    ).toBe(0);
    expect(agEntry.received.some((m) => m.type === "UpdateLimiters")).toBe(true);
    const userAddLim = agEntry.received.find((m) => m.type === "AddLimiters");
    expect(userAddLim?.data).toEqual({
      name: `u_${limUser.id}`,
      limits: ["$ 6250000B 6250000B"],
    });
    const userAddSvc = agEntry.received.find((m) => m.type === "AddService");
    expect((userAddSvc?.data as Array<{ limiter?: string }>).every((s) => s.limiter === `u_${limUser.id}`)).toBe(true);

    // 管理员新建转发 -> 默认无全局限速，服务不带 limiter
    agEntry.received.length = 0;
    expect(
      (
        await apiPost(
          "/api/v1/forward/create",
          { name: "AdminFwd1", tunnelId: limTunnelId, inPort: 35002, remoteAddr: "1.1.1.1:443", strategy: "fifo" },
          adminToken,
        )
      ).code,
    ).toBe(0);
    const adminAddSvc = agEntry.received.find((m) => m.type === "AddService");
    expect((adminAddSvc?.data as Array<{ limiter?: string }>).every((s) => !s.limiter)).toBe(true);

    // 3. 参数校验：拒绝小数 Mbps、0 Mbps、已过去时间
    expect(
      (
        await apiPost(
          "/api/v1/speed-limit/tunnel/save",
          { tunnelId: limTunnelId, rules: [{ userId: limUser.id, speed: 12.5, expireTime: 0 }] },
          adminToken,
        )
      ).code,
    ).not.toBe(0);
    expect(
      (
        await apiPost(
          "/api/v1/speed-limit/tunnel/save",
          { tunnelId: limTunnelId, rules: [{ userId: limUser.id, speed: 0, expireTime: 0 }] },
          adminToken,
        )
      ).code,
    ).not.toBe(0);
    expect(
      (
        await apiPost(
          "/api/v1/speed-limit/tunnel/save",
          { tunnelId: limTunnelId, rules: [{ userId: limUser.id, speed: 20, expireTime: Date.now() - 1000 }] },
          adminToken,
        )
      ).code,
    ).not.toBe(0);

    // 4. 在隧道卡片里设置：lim_user=80 Mbps（> 全局 50，应仍按 50 生效），admin=100 Mbps（永久，管理员生效）
    agEntry.received.length = 0;
    expect(
      (
        await apiPost(
          "/api/v1/speed-limit/tunnel/save",
          {
            tunnelId: limTunnelId,
            rules: [
              { userId: limUser.id, speed: 80, expireTime: 0 },
              { userId: adminUser.id, speed: 100, expireTime: 0 },
            ],
          },
          adminToken,
        )
      ).code,
    ).toBe(0);
    const adminLimName = `u_${adminUser.id}_t_${limTunnelId}`;
    expect(
      agEntry.received.find((m) => m.type === "AddLimiters")?.data,
    ).toEqual({
      name: adminLimName,
      limits: ["$ 12500000B 12500000B"],
    });
    // 管理员服务被绑定到 adminLimName；lim_user 因受 50 Mbps 全局上限封顶，服务保持 u_{uid} 不触发无谓更新
    const updSvcs1 = agEntry.received
      .filter((m) => m.type === "UpdateService")
      .flatMap((m) => m.data as Array<{ name: string; limiter?: string }>);
    expect(updSvcs1.some((s) => s.limiter === adminLimName)).toBe(true);
    expect(updSvcs1.some((s) => s.limiter === `u_${limUser.id}_t_${limTunnelId}`)).toBe(false);

    const cardsAfter4 = await apiPost<SpeedCardResp[]>("/api/v1/speed-limit/list", {}, adminToken);
    const card4 = cardsAfter4.data.find((c) => c.tunnelId === limTunnelId)!;
    const uRule4 = card4.rules.find((r) => r.userId === limUser.id)!;
    expect(uRule4.speed).toBe(80);
    expect(uRule4.effectiveSpeed).toBe(50);
    expect(uRule4.cappedByGlobal).toBe(true);
    const aRule4 = card4.rules.find((r) => r.userId === adminUser.id)!;
    expect(aRule4.speed).toBe(100);
    expect(aRule4.effectiveSpeed).toBe(100);
    expect(aRule4.cappedByGlobal).toBe(false);

    // 5. 将 lim_user 隧道限速下调为 30 Mbps（< 全局 50）并设置短时自动取消，验证切到 u_{uid}_t_{tid} 及到期自动回退
    agEntry.received.length = 0;
    const shortExpire = Date.now() + 800;
    expect(
      (
        await apiPost(
          "/api/v1/speed-limit/tunnel/save",
          {
            tunnelId: limTunnelId,
            rules: [
              { userId: limUser.id, speed: 30, expireTime: shortExpire },
              { userId: adminUser.id, speed: 100, expireTime: 0 },
            ],
          },
          adminToken,
        )
      ).code,
    ).toBe(0);
    const userTunnelLim = `u_${limUser.id}_t_${limTunnelId}`;
    expect(
      agEntry.received.find((m) => m.type === "AddLimiters")?.data,
    ).toEqual({
      name: userTunnelLim,
      limits: ["$ 3750000B 3750000B"],
    });
    expect(
      agEntry.received.some(
        (m) =>
          m.type === "UpdateService" &&
          (m.data as Array<{ limiter?: string }>).every((s) => s.limiter === userTunnelLim),
      ),
    ).toBe(true);
    expect(
      agEntry.received.some((m) => m.type === "DeleteLimiters" && m.data?.limiter === `u_${limUser.id}`),
    ).toBe(true);

    // 实时检查用户端 /user/package 与管理端 /tunnel/user/list 均展示 30 Mbps
    const pkgBeforeExp = await apiPost<{ tunnelPermissions: Array<{ tunnelId: number; speed: number; speedLimitName: string }> }>(
      "/api/v1/user/package",
      {},
      limUserToken,
    );
    expect(pkgBeforeExp.data.tunnelPermissions.find((t) => t.tunnelId === limTunnelId)?.speed).toBe(30);

    // 等待超过 shortExpire，刷新限速列表触发到期自动清理：规则自动删除，入口节点恢复用户全局上限 50 Mbps
    await sleep(950);
    agEntry.received.length = 0;
    const cardsAfterExp = await apiPost<SpeedCardResp[]>("/api/v1/speed-limit/list", {}, adminToken);
    const cardAfterExp = cardsAfterExp.data.find((c) => c.tunnelId === limTunnelId)!;
    expect(cardAfterExp.rules.some((r) => r.userId === limUser.id)).toBe(false);
    expect(cardAfterExp.rules.some((r) => r.userId === adminUser.id)).toBe(true);
    expect(
      agEntry.received.find((m) => m.type === "AddLimiters")?.data,
    ).toEqual({
      name: `u_${limUser.id}`,
      limits: ["$ 6250000B 6250000B"],
    });
    expect(
      agEntry.received.some(
        (m) =>
          m.type === "UpdateService" &&
          (m.data as Array<{ limiter?: string }>).every((s) => s.limiter === `u_${limUser.id}`),
      ),
    ).toBe(true);
    expect(
      agEntry.received.some((m) => m.type === "DeleteLimiters" && m.data?.limiter === userTunnelLim),
    ).toBe(true);

    // 6. 在用户管理中下调全局限速上限 50 -> 20 Mbps，实时同步至入口节点 "$ 2500000B 2500000B"
    agEntry.received.length = 0;
    expect(
      (
        await apiPost(
          "/api/v1/user/update",
          {
            id: limUser.id,
            user: "lim_user",
            flow: 100,
            num: 5,
            expTime: futureExp,
            flowResetTime: 0,
            status: 1,
            speedLimit: 20,
          },
          adminToken,
        )
      ).code,
    ).toBe(0);
    expect(
      agEntry.received.find((m) => m.type === "UpdateLimiters")?.data,
    ).toEqual({
      limiter: `u_${limUser.id}`,
      data: { name: `u_${limUser.id}`, limits: ["$ 2500000B 2500000B"] },
    });

    // 7. 模拟旧节点通过 /flow/config 上报旧小数限速与历史纯数字限速器 "99" -> 自动升级为整数并清理旧数字限速器
    agEntry.received.length = 0;
    const reconcileResp = await SELF.fetch(`https://panel.test/flow/config?secret=${entrySec}`, {
      method: "POST",
      body: encryptForNode(
        entrySec,
        JSON.stringify({
          limiters: [
            { name: `u_${limUser.id}`, limits: ["$ 6.3MB 6.3MB"] },
            { name: "99", limits: ["$ 12.5MB 12.5MB"] },
          ],
          chains: [],
          services: [],
        }),
      ),
    });
    expect(await reconcileResp.text()).toBe("ok");
    await sleep(100);
    expect(
      agEntry.received.find((m) => m.type === "UpdateLimiters" && m.data?.limiter === `u_${limUser.id}`)?.data,
    ).toEqual({
      limiter: `u_${limUser.id}`,
      data: { name: `u_${limUser.id}`, limits: ["$ 2500000B 2500000B"] },
    });
    expect(
      agEntry.received.some((m) => m.type === "DeleteLimiters" && m.data?.limiter === "99"),
    ).toBe(true);

    // 8. 隧道改名/删除自动同步限速卡片（建一条端口转发隧道验证新建->改名->删除完整同步）
    expect(
      (
        await apiPost(
          "/api/v1/tunnel/create",
          {
            name: "LimPortCard",
            type: 1,
            flow: 1,
            trafficRatio: 1,
            inNodeId: [{ nodeId: entryId, chainType: 1 }],
            chainNodes: [],
            outNodeId: [],
          },
          adminToken,
        )
      ).code,
    ).toBe(0);
    const portTid = (
      await apiPost<Array<{ id: number; name: string }>>("/api/v1/tunnel/list", {}, adminToken)
    ).data.find((t) => t.name === "LimPortCard")!.id;
    expect(
      (await apiPost<SpeedCardResp[]>("/api/v1/speed-limit/list", {}, adminToken)).data.some(
        (c) => c.tunnelId === portTid && c.tunnelName === "LimPortCard",
      ),
    ).toBe(true);
    expect(
      (
        await apiPost(
          "/api/v1/tunnel/update",
          {
            id: portTid,
            name: "LimPortRenamed",
            type: 1,
            flow: 1,
            trafficRatio: 1,
            inNodeId: [{ nodeId: entryId, chainType: 1 }],
            chainNodes: [],
            outNodeId: [],
          },
          adminToken,
        )
      ).code,
    ).toBe(0);
    expect(
      (await apiPost<SpeedCardResp[]>("/api/v1/speed-limit/list", {}, adminToken)).data.some(
        (c) => c.tunnelId === portTid && c.tunnelName === "LimPortRenamed",
      ),
    ).toBe(true);
    expect((await apiPost("/api/v1/tunnel/delete", { id: portTid }, adminToken)).code).toBe(0);
    expect(
      (await apiPost<SpeedCardResp[]>("/api/v1/speed-limit/list", {}, adminToken)).data.some(
        (c) => c.tunnelId === portTid,
      ),
    ).toBe(false);

    agEntry.close();
  });

  it("节点周期流量暂停：北京时间自然月/指定日/周/自定义周期计算、重启防丢统计、达量自动暂停与手动恢复本周期放行", async () => {
    // 1. 纯算法验证（严格按中国北京时间 UTC+8 计算）
    const bj = (iso: string) => Date.parse(`${iso}+08:00`);
    const natWin1 = computeTrafficCycleWindow(
      { cycleType: "natural_month", resetDay: 1, cycleDays: 30, anchorDate: "2026-12-01", resetHour: 6, resetMinute: 0 },
      bj("2026-12-24T15:00:00"),
    );
    expect(natWin1.cycleStartMs).toBe(bj("2026-12-01T06:00:00"));
    expect(natWin1.cycleEndMs).toBe(bj("2027-01-01T06:00:00"));

    // 次月 1 日 05:59 尚未到 06:00 重置点 -> 仍在 12 月周期内
    const natWinBefore6 = computeTrafficCycleWindow(
      { cycleType: "natural_month", resetDay: 1, cycleDays: 30, anchorDate: "2026-12-01", resetHour: 6, resetMinute: 0 },
      bj("2027-01-01T05:59:00"),
    );
    expect(natWinBefore6.cycleStartMs).toBe(bj("2026-12-01T06:00:00"));
    expect(natWinBefore6.cycleEndMs).toBe(bj("2027-01-01T06:00:00"));

    // 次月 1 日 06:00 整 -> 进入 1 月新周期
    const natWinAt6 = computeTrafficCycleWindow(
      { cycleType: "natural_month", resetDay: 1, cycleDays: 30, anchorDate: "2026-12-01", resetHour: 6, resetMinute: 0 },
      bj("2027-01-01T06:00:00"),
    );
    expect(natWinAt6.cycleStartMs).toBe(bj("2027-01-01T06:00:00"));
    expect(natWinAt6.cycleEndMs).toBe(bj("2027-02-01T06:00:00"));

    // 每月 31 号：1 月 31 日 -> 2 月 28 日自动夹紧月末
    const mday31 = computeTrafficCycleWindow(
      { cycleType: "monthly_day", resetDay: 31, cycleDays: 30, anchorDate: "2027-01-31", resetHour: 6, resetMinute: 0 },
      bj("2027-01-31T06:00:00"),
    );
    expect(mday31.cycleStartMs).toBe(bj("2027-01-31T06:00:00"));
    expect(mday31.cycleEndMs).toBe(bj("2027-02-28T06:00:00"));

    // 2. 重启防回退 + 达量触发 + 跨周期自动滚转清零
    const GB = 1024 * 1024 * 1024;
    const t0 = bj("2026-12-20T12:00:00");
    const pol = normalizeTrafficPausePolicy(
      { enabled: true, cycleType: "natural_month", resetHour: 6, resetMinute: 0, countMode: "both", limitGb: 10 },
      t0,
    )!;
    // 首帧建立基线（不计入此前流量）
    expect(ingestNodeTrafficSample(pol, { uploadTraffic: 50 * GB, downloadTraffic: 50 * GB, uptime: 1000 }, t0).shouldAutoPause).toBe(false);
    // 增长 +4GB 上行 +2GB 下行 = 6GB（< 10GB）
    expect(ingestNodeTrafficSample(pol, { uploadTraffic: 54 * GB, downloadTraffic: 52 * GB, uptime: 1060 }, t0 + 60_000).shouldAutoPause).toBe(false);
    expect(pol.usedUpBytes + pol.usedDownBytes).toBe(6 * GB);
    // 模拟 VPS 重启（uptime 归小、计数器回绕），重启后新跑了 3GB+2GB=5GB -> 累计 11GB >= 10GB 触发暂停至下月 1 日 06:00
    const trig = ingestNodeTrafficSample(pol, { uploadTraffic: 3 * GB, downloadTraffic: 2 * GB, uptime: 120 }, t0 + 180_000);
    expect(trig.shouldAutoPause).toBe(true);
    expect(trig.resumeAt).toBe(bj("2027-01-01T06:00:00"));
    // 跨过下月 1 日 06:00 后自动滚转新周期并清零计数与触发状态
    const rolled = ingestNodeTrafficSample(pol, { uploadTraffic: 4 * GB, downloadTraffic: 3 * GB, uptime: 5000 }, bj("2027-01-01T06:01:00"));
    expect(rolled.rolledOver).toBe(true);
    expect(rolled.shouldAutoPause).toBe(false);
    expect(pol.usedUpBytes).toBe(0);
    expect(pol.usedDownBytes).toBe(0);
    expect(pol.triggeredCycleStartMs).toBe(0);

    // 3. 端到端 API 验证：配置流量暂停 -> 下发 60s 采样 -> 实时累计达量自动暂停 -> 手动恢复本周期放行
    const st = await apiPost<{ needSetup: boolean }>("/api/v1/setup/status");
    let adminToken = "";
    if (st.data?.needSetup) {
      adminToken = (
        await apiPost<{ token: string }>("/api/v1/setup/init", {
          username: "dnsadmin",
          password: "DnsPassword#2026",
        })
      ).data.token;
    } else {
      adminToken = (
        await apiPost<{ token: string }>("/api/v1/user/login", {
          username: "dnsadmin",
          password: "DnsPassword#2026",
        })
      ).data.token;
    }

    expect(
      (await apiPost("/api/v1/node/create", { name: "TpNodeA", serverIp: "10.88.0.1", port: "36000-36020" }, adminToken)).code,
    ).toBe(0);
    const nList = await apiPost<Array<{ id: number; name: string }>>("/api/v1/node/list", {}, adminToken);
    const tpNodeId = nList.data.find((n) => n.name === "TpNodeA")!.id;
    const tpSec = /-s (\S+)/.exec(
      (await apiPost<string>("/api/v1/node/install", { id: tpNodeId }, adminToken)).data,
    )![1];

    const agTp = await connectFakeAgent(tpSec);
    await sleep(40);
    // 先上报基线监控帧（10 GB / 10 GB）
    agTp.sendEncrypted({
      uptime: 500,
      cpu_usage: 5,
      memory_usage: 20,
      bytes_transmitted: 10 * GB,
      bytes_received: 10 * GB,
    });
    await sleep(40);

    // 开启自然月 2 GB 上限、下月 1 日 06:00（北京时间）重置恢复 -> 在线节点应收到 intervalSec=60
    agTp.received.length = 0;
    const saveRes = await apiPost<{
      paused: boolean;
      trafficPause: { enabled: boolean; limitGb: number; cycleEndMs: number };
    }>(
      "/api/v1/node/traffic-pause/save",
      {
        id: tpNodeId,
        enabled: true,
        cycleType: "natural_month",
        resetHour: 6,
        resetMinute: 0,
        countMode: "both",
        limitGb: 2,
        usedOffsetGb: 0,
      },
      adminToken,
    );
    expect(saveRes.code).toBe(0);
    expect(saveRes.data.paused).toBe(false);
    expect(saveRes.data.trafficPause.enabled).toBe(true);
    expect(
      agTp.received.some((m) => m.type === "SetReportInterval" && m.data?.intervalSec === 60),
    ).toBe(true);

    // 模拟新增上行 1.2 GB + 下行 1.0 GB = 2.2 GB >= 2 GB -> 自动触发节点暂停，pausedUntil = cycleEndMs
    agTp.sendEncrypted({
      uptime: 560,
      cpu_usage: 12,
      memory_usage: 25,
      bytes_transmitted: Math.round(11.2 * GB),
      bytes_received: Math.round(11.0 * GB),
    });
    await sleep(80);

    const afterTrig = await apiPost<
      Array<{
        id: number;
        paused: boolean;
        pausedUntil: number | null;
        pauseReason: string | null;
        trafficPause?: { usedBytes: number; triggered: boolean; bypassed: boolean; cycleEndMs: number } | null;
      }>
    >("/api/v1/node/list", {}, adminToken);
    const tpRow = afterTrig.data.find((n) => n.id === tpNodeId)!;
    expect(tpRow.paused).toBe(true);
    expect(tpRow.pauseReason).toBe("traffic");
    expect(tpRow.pausedUntil).toBe(saveRes.data.trafficPause.cycleEndMs);
    expect(tpRow.trafficPause?.triggered).toBe(true);

    // 管理员手动点击恢复 -> 本周期标记 bypassed，后续继续跑流量不会再次瞬间暂停
    expect((await apiPost("/api/v1/node/resume", { id: tpNodeId }, adminToken)).code).toBe(0);
    agTp.sendEncrypted({
      uptime: 620,
      cpu_usage: 15,
      memory_usage: 28,
      bytes_transmitted: Math.round(12.5 * GB),
      bytes_received: Math.round(12.0 * GB),
    });
    await sleep(60);
    const afterResume = await apiPost<
      Array<{ id: number; paused: boolean; trafficPause?: { bypassed: boolean } | null }>
    >("/api/v1/node/list", {}, adminToken);
    const tpRow2 = afterResume.data.find((n) => n.id === tpNodeId)!;
    expect(tpRow2.paused).toBe(false);
    expect(tpRow2.trafficPause?.bypassed).toBe(true);

    agTp.close();
  });

  it("generates matching derived AnyTLS password for chain dialer and exit listener without leaking node secret", () => {
    const exitSecret = "node-exit-secret-xyz";
    const nodes = new Map([
      [
        1,
        {
          id: 1,
          createdTime: 0,
          updatedTime: null,
          status: 1,
          name: "entry",
          secret: "entry-secret",
          serverIp: "1.1.1.1",
          version: "1.10",
          port: "10000-20000",
          http: 0,
          tls: 0,
          socks: 0,
          interfaceName: null,
          tcpListenAddr: "0.0.0.0",
          udpListenAddr: "0.0.0.0",
        },
      ],
      [
        2,
        {
          id: 2,
          createdTime: 0,
          updatedTime: null,
          status: 1,
          name: "exit",
          secret: exitSecret,
          serverIp: "2.2.2.2",
          version: "1.10",
          port: "10000-20000",
          http: 0,
          tls: 0,
          socks: 0,
          interfaceName: null,
          tcpListenAddr: "0.0.0.0",
          udpListenAddr: "0.0.0.0",
        },
      ],
    ]);
    const ct = {
      id: 1,
      tunnelId: 7,
      chainType: 3,
      nodeId: 2,
      port: 8443,
      strategy: "round",
      inx: null,
      protocol: "anytls",
    };

    const chain = chainData(1, [ct], nodes) as any;
    const dialer = chain.hops[0].nodes[0].dialer;
    const svc = chainServiceData(2, ct, nodes, 0) as any;
    const listener = svc.listener;

    expect(dialer.type).toBe("anytls");
    expect(listener.type).toBe("anytls");
    expect(dialer.metadata.handshakeTimeout).toBe("2500ms");
    expect(dialer.metadata.password).toBe(anytlsPassword(7, exitSecret));
    expect(listener.metadata.password).toBe(dialer.metadata.password);
    expect(dialer.metadata.password).toHaveLength(32);
    expect(dialer.metadata.password).not.toBe(exitSecret);
  });

  it("forces UpdateService on dirty nodes in ensureTunnelSynced and patches Strategy DNS on node IP change", async () => {
    const sent: Array<{ nodeId: number; typ: string }> = [];
    const messenger = {
      nodeOnline: () => true,
      async sendMsg(nodeId: number, _data: unknown, typ: string) {
        sent.push({ nodeId, typ });
        return { msg: "OK" };
      },
    };
    const want = newNodeState();
    want.services.set("9_tls", { name: "9_tls", addr: "0.0.0.0:1000", listener: { type: "anytls" } });
    const after = new Map([[2, want]]);

    // 非脏节点走零中断 AddService
    await ensureTunnelSynced(messenger, 9, [2], new Set(), after, undefined, new Set());
    expect(sent.map((x) => x.typ)).toEqual(["AddService"]);

    // 脏节点（上次同步失败漂移）强制走 UpdateService 拉齐
    sent.length = 0;
    await ensureTunnelSynced(messenger, 9, [2], new Set(), after, undefined, new Set([2]));
    expect(sent.map((x) => x.typ)).toEqual(["UpdateService"]);

    // 节点换 IP 联动更新策略 DNS A 记录
    const settings = new Map<string, string>();
    settings.set(
      "cf_dns_config",
      JSON.stringify({
        authMode: "token",
        email: "",
        apiKey: "test-token",
        zones: [{ id: "z1", name: "example.com", status: "active" }],
        updatedAt: 1,
      }),
    );
    settings.set(
      "tunnel_dns_policies",
      JSON.stringify({
        "5": {
          enabled: true,
          domain: "hk.example.com",
          zoneId: "z1",
          zoneName: "example.com",
          recordId: "rec-1",
          ttl: 60,
          syncInIp: true,
          activeNodeId: 10,
          activeIp: "1.1.1.1",
        },
      }),
    );
    const mockDb = {
      getSetting: (k: string) => settings.get(k) ?? "",
      setSetting: (k: string, v: string) => {
        settings.set(k, v);
      },
    } as unknown as PanelDB;

    const cfCalls: Array<{ method: string; url: string; body: any }> = [];
    const mockFetch: FetchLike = async (url, init) => {
      cfCalls.push({
        method: init?.method ?? "GET",
        url: String(url),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response(
        JSON.stringify({ success: true, result: { id: "rec-1", name: "hk.example.com", content: "2.2.2.2" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const syncRes = await syncStrategyDnsOnNodeIpChange(mockDb, 10, "2.2.2.2", mockFetch);
    expect(syncRes.updated).toBe(1);
    expect(syncRes.errs).toEqual([]);
    expect(cfCalls).toHaveLength(1);
    expect(cfCalls[0].method).toBe("PATCH");
    expect(cfCalls[0].body.content).toBe("2.2.2.2");
    expect(loadTunnelDnsPolicies(mockDb).get(5)?.activeIp).toBe("2.2.2.2");
  });

  it("skips paused nodes and batches ResumeService in ensureTunnelSynced to avoid 30s timeouts", async () => {
    const calls: Array<{ nodeId: number; typ: string; data: any }> = [];
    const messenger = {
      nodeOnline: () => true,
      async sendMsg(nodeId: number, data: unknown, typ: string) {
        calls.push({ nodeId, typ, data });
        if (typ === "AddService") return { msg: "service already exists" };
        return { msg: "OK" };
      },
    };

    const entryWant = newNodeState();
    for (let i = 1; i <= 5; i++) {
      entryWant.services.set(`${i}_1_0_tcp`, { name: `${i}_1_0_tcp`, addr: `0.0.0.0:${10000 + i}` });
      entryWant.services.set(`${i}_1_0_udp`, { name: `${i}_1_0_udp`, addr: `0.0.0.0:${10000 + i}` });
    }
    const pausedExitWant = newNodeState();
    pausedExitWant.services.set("9_tls", { name: "9_tls", addr: "0.0.0.0:1000" });

    const after = new Map([
      [1, entryWant],
      [99, pausedExitWant],
    ]);

    await ensureTunnelSynced(
      messenger,
      9,
      [1, 99],
      new Set([1, 2, 3, 4, 5]),
      after,
      undefined,
      new Set(),
      new Set(),
      new Set([99]), // 节点 99 已暂停，必须跳过
    );

    // 绝不向已暂停节点 99 发任何指令
    expect(calls.some((c) => c.nodeId === 99)).toBe(false);
    // 10 个已存在转发服务只合并发 1 次批量 ResumeService，而不是 10 次串行
    const resumeCalls = calls.filter((c) => c.typ === "ResumeService");
    expect(resumeCalls).toHaveLength(1);
    expect(resumeCalls[0].data.services).toHaveLength(10);
  });

  it("uses 443 with same-protocol exit reuse, falls back to random reliable ports on conflict, and never touches entry forward ports", async () => {
    const st = await apiPost<{ needSetup: boolean }>("/api/v1/setup/status");
    const adminToken = st.data?.needSetup
      ? (
          await apiPost<{ token: string }>("/api/v1/setup/init", {
            username: "dnsadmin",
            password: "DnsPassword#2026",
          })
        ).data.token
      : (
          await apiPost<{ token: string }>("/api/v1/user/login", {
            username: "dnsadmin",
            password: "DnsPassword#2026",
          })
        ).data.token;

    // 创建 1 个入口节点 + 2 个默认 1000-65535 的出口节点（其中 exitBusy443 模拟 443 被 nginx 占用）
    expect(
      (
        await apiPost(
          "/api/v1/node/create",
          { name: "Port443In", serverIp: "10.90.0.1", port: "40000-40020" },
          adminToken,
        )
      ).code,
    ).toBe(0);
    expect(
      (
        await apiPost(
          "/api/v1/node/create",
          { name: "Port443OutFree", serverIp: "10.90.0.2", port: "1000-65535" },
          adminToken,
        )
      ).code,
    ).toBe(0);
    expect(
      (
        await apiPost(
          "/api/v1/node/create",
          { name: "Port443OutBusy", serverIp: "10.90.0.3", port: "1000-65535" },
          adminToken,
        )
      ).code,
    ).toBe(0);

    const nodes = (
      await apiPost<Array<{ id: number; name: string }>>("/api/v1/node/list", {}, adminToken)
    ).data;
    const inNode = nodes.find((n) => n.name === "Port443In")!;
    const outFree = nodes.find((n) => n.name === "Port443OutFree")!;
    const outBusy = nodes.find((n) => n.name === "Port443OutBusy")!;
    const secretOf = async (id: number) =>
      /-s (\S+)/.exec((await apiPost<string>("/api/v1/node/install", { id }, adminToken)).data)![1];

    const agIn = await connectFakeAgent(await secretOf(inNode.id));
    const createdSvcsOnFree = new Set<string>();
    const agFree = await connectFakeAgent(await secretOf(outFree.id), (cmd) => {
      if (cmd.type === "AddService" && Array.isArray(cmd.data)) {
        const name = String(cmd.data[0]?.name ?? "");
        if (createdSvcsOnFree.has(name)) {
          return { message: `service ${name} already exists` };
        }
        createdSvcsOnFree.add(name);
      }
      if (cmd.type === "DeleteService" && Array.isArray(cmd.data?.services)) {
        for (const s of cmd.data.services) createdSvcsOnFree.delete(String(s));
      }
      return {};
    });
    const agBusy = await connectFakeAgent(await secretOf(outBusy.id), (cmd) => {
      if ((cmd.type === "AddService" || cmd.type === "UpdateService") && Array.isArray(cmd.data)) {
        const addr = String(cmd.data[0]?.addr ?? "");
        if (addr.endsWith(":443")) {
          return {
            message: `create service ${cmd.data[0]?.name} failed: listen tcp ${addr}: bind: address already in use`,
          };
        }
      }
      return {};
    });

    try {
      // 1. 新建 AnyTLS 隧道 1（同时指向空闲 443 的 outFree 与外部占用 443 的 outBusy）
      expect(
        (
          await apiPost(
            "/api/v1/tunnel/create",
            {
              name: "AnyTLS-443-A",
              type: 2,
              flow: 2,
              trafficRatio: 1,
              inNodeId: [{ nodeId: inNode.id, chainType: 1 }],
              chainNodes: [],
              outNodeId: [
                { nodeId: outFree.id, chainType: 3, protocol: "anytls", strategy: "round" },
                { nodeId: outBusy.id, chainType: 3, protocol: "anytls", strategy: "round" },
              ],
            },
            adminToken,
          )
        ).code,
      ).toBe(0);

      // 创建一条转发规则，记录其入口端口，后续编辑隧道协议/出口时入口端口必须原封不动
      let tunnels = (
        await apiPost<
          Array<{
            id: number;
            name: string;
            outNodeId: Array<{ nodeId: number; port: number; protocol: string }>;
          }>
        >("/api/v1/tunnel/list", {}, adminToken)
      ).data;
      const tA = tunnels.find((t) => t.name === "AnyTLS-443-A")!;
      const tAOutFree = tA.outNodeId.find((o) => o.nodeId === outFree.id)!;
      const tAOutBusy = tA.outNodeId.find((o) => o.nodeId === outBusy.id)!;
      expect(tAOutFree.port).toBe(443);
      // outBusy 的 443 被模拟 nginx 占用 -> 自动无感降级到 10000–32767 高可靠随机端口（绝不是 1000）
      expect(tAOutBusy.port).toBeGreaterThanOrEqual(10000);
      expect(tAOutBusy.port).toBeLessThanOrEqual(32767);

      // 入口添加转发规则，验证入口端口仍在入口自身范围内（40000），不受隧道 443 策略影响
      expect(
        (
          await apiPost(
            "/api/v1/forward/create",
            { name: "入口保活转发", tunnelId: tA.id, remoteAddr: "1.1.1.1:443", strategy: "fifo" },
            adminToken,
          )
        ).code,
      ).toBe(0);
      const fwdsBefore = (
        await apiPost<Array<{ id: number; name: string; inPort: number }>>("/api/v1/forward/list", {}, adminToken)
      ).data;
      const origForward = fwdsBefore.find((f) => f.name === "入口保活转发")!;
      expect(origForward.inPort).toBe(40000);

      // 2. 新建第 2 条同协议 AnyTLS 隧道指向 outFree -> 自动复用 443 共享监听 shared_443_anytls_tls
      expect(
        (
          await apiPost(
            "/api/v1/tunnel/create",
            {
              name: "AnyTLS-443-B",
              type: 2,
              flow: 2,
              trafficRatio: 1,
              inNodeId: [{ nodeId: inNode.id, chainType: 1 }],
              chainNodes: [],
              outNodeId: [{ nodeId: outFree.id, chainType: 3, protocol: "anytls", strategy: "round" }],
            },
            adminToken,
          )
        ).code,
      ).toBe(0);

      // 3. 新建第 3 条不同协议（tls）隧道指向 outFree -> 443 已被 anytls 复用，自动随机分配 10000–32767 高可靠端口
      expect(
        (
          await apiPost(
            "/api/v1/tunnel/create",
            {
              name: "TLS-Fallback-C",
              type: 2,
              flow: 2,
              trafficRatio: 1,
              inNodeId: [{ nodeId: inNode.id, chainType: 1 }],
              chainNodes: [],
              outNodeId: [{ nodeId: outFree.id, chainType: 3, protocol: "tls", strategy: "round" }],
            },
            adminToken,
          )
        ).code,
      ).toBe(0);

      tunnels = (
        await apiPost<
          Array<{
            id: number;
            name: string;
            outNodeId: Array<{ nodeId: number; port: number; protocol: string }>;
          }>
        >("/api/v1/tunnel/list", {}, adminToken)
      ).data;
      const tB = tunnels.find((t) => t.name === "AnyTLS-443-B")!;
      const tC = tunnels.find((t) => t.name === "TLS-Fallback-C")!;
      expect(tB.outNodeId[0].port).toBe(443);
      expect(tC.outNodeId[0].port).toBeGreaterThanOrEqual(10000);
      expect(tC.outNodeId[0].port).toBeLessThanOrEqual(32767);

      // 4. 删除隧道 B 时，outFree 仍有隧道 A 在复用 shared_443_anytls_tls -> 绝不删除共享监听
      const freeLenBeforeDelB = agFree.received.length;
      expect((await apiPost("/api/v1/tunnel/delete", { id: tB.id }, adminToken)).code).toBe(0);
      expect(
        agFree.received
          .slice(freeLenBeforeDelB)
          .some((m) => m.type === "DeleteService" && m.data?.services?.includes("shared_443_anytls_tls")),
      ).toBe(false);

      // 5. 编辑隧道 A 切换到 MTLS 再切回 AnyTLS：已有入口转发端口 40000 必须原封不动，且 outBusy 仍能自动避开 443 冲突成功保存
      const editRes = await apiPost(
        "/api/v1/tunnel/update",
        {
          id: tA.id,
          name: "AnyTLS-443-A",
          type: 2,
          flow: 2,
          trafficRatio: 1,
          inNodeId: [{ nodeId: inNode.id, chainType: 1 }],
          chainNodes: [],
          outNodeId: [
            { nodeId: outFree.id, chainType: 3, protocol: "mtls", strategy: "round" },
            { nodeId: outBusy.id, chainType: 3, protocol: "mtls", strategy: "round" },
          ],
        },
        adminToken,
      );
      expect(editRes.code).toBe(0);

      const fwdsAfter = (
        await apiPost<Array<{ id: number; name: string; inPort: number }>>("/api/v1/forward/list", {}, adminToken)
      ).data;
      expect(fwdsAfter.find((f) => f.id === origForward.id)?.inPort).toBe(40000);

      // 清理临时隧道
      expect((await apiPost("/api/v1/tunnel/delete", { id: tA.id }, adminToken)).code).toBe(0);
      expect((await apiPost("/api/v1/tunnel/delete", { id: tC.id }, adminToken)).code).toBe(0);
      // 最后一条使用 443 的隧道删掉后，outFree 上的 shared_443_mtls_tls 应被正确清理
      expect(
        agFree.received.some(
          (m) => m.type === "DeleteService" && m.data?.services?.includes("shared_443_mtls_tls"),
        ),
      ).toBe(true);
    } finally {
      agIn.close();
      agFree.close();
      agBusy.close();
    }
  });

  it("auto-skips unexpectedly offline nodes in tunnels, verifies PeerHealthEvent via 3s HealthPing, auto-restores on reconnect, and never unpauses manually paused nodes", async () => {
    const st = await apiPost<{ needSetup: boolean }>("/api/v1/setup/status");
    const adminToken = st.data?.needSetup
      ? (
          await apiPost<{ token: string }>("/api/v1/setup/init", {
            username: "dnsadmin",
            password: "DnsPassword#2026",
          })
        ).data.token
      : (
          await apiPost<{ token: string }>("/api/v1/user/login", {
            username: "dnsadmin",
            password: "DnsPassword#2026",
          })
        ).data.token;

    for (const n of [
      { name: "AutoSkipIn", serverIp: "10.95.0.1", port: "41000-41020" },
      { name: "AutoSkipOut1", serverIp: "10.95.0.2", port: "41000-41020" },
      { name: "AutoSkipOut2", serverIp: "10.95.0.3", port: "41000-41020" },
      { name: "AutoSkipOutManual", serverIp: "10.95.0.4", port: "41000-41020" },
    ]) {
      expect((await apiPost("/api/v1/node/create", n, adminToken)).code).toBe(0);
    }
    const list = (await apiPost<Array<{ id: number; name: string }>>("/api/v1/node/list", {}, adminToken)).data;
    const nIn = list.find((n) => n.name === "AutoSkipIn")!;
    const nOut1 = list.find((n) => n.name === "AutoSkipOut1")!;
    const nOut2 = list.find((n) => n.name === "AutoSkipOut2")!;
    const nOutMan = list.find((n) => n.name === "AutoSkipOutManual")!;
    const secretOf = async (id: number) =>
      /-s (\S+)/.exec((await apiPost<string>("/api/v1/node/install", { id }, adminToken)).data)![1];

    const secIn = await secretOf(nIn.id);
    const secOut1 = await secretOf(nOut1.id);
    const secOut2 = await secretOf(nOut2.id);
    const secOutMan = await secretOf(nOutMan.id);

    const agIn = await connectFakeAgent(secIn);
    const agOut1 = await connectFakeAgent(secOut1);
    let out2Blackhole = false;
    let agOut2 = await connectFakeAgent(secOut2, (cmd) => {
      if (out2Blackhole && cmd.type === "HealthPing") return null; // 模拟硬断电：对 HealthPing 完全无响应
      return {};
    });
    let agOutMan = await connectFakeAgent(secOutMan);

    try {
      // 创建 1 入口 -> 3 出口的轮询隧道
      expect(
        (
          await apiPost(
            "/api/v1/tunnel/create",
            {
              name: "AutoSkip-Tunnel",
              type: 2,
              flow: 2,
              trafficRatio: 1,
              inNodeId: [{ nodeId: nIn.id, chainType: 1 }],
              chainNodes: [],
              outNodeId: [
                { nodeId: nOut1.id, chainType: 3, protocol: "anytls", strategy: "round" },
                { nodeId: nOut2.id, chainType: 3, protocol: "anytls", strategy: "round" },
                { nodeId: nOutMan.id, chainType: 3, protocol: "anytls", strategy: "round" },
              ],
            },
            adminToken,
          )
        ).code,
      ).toBe(0);
      const tList = (await apiPost<Array<{ id: number; name: string }>>("/api/v1/tunnel/list", {}, adminToken)).data;
      const tid = tList.find((t) => t.name === "AutoSkip-Tunnel")!.id;

      // 手动永久暂停 OutManual（如流量用尽节点）
      expect((await apiPost("/api/v1/node/pause", { id: nOutMan.id, permanent: true }, adminToken)).code).toBe(0);

      // 1. 入口上报 PeerHealthEvent 称 Out1 故障，但 Out1 实际在线能回 HealthPing（模拟仅入口→出口被墙）-> 绝不误杀 Out1
      const inLenBeforeFalse = agIn.received.length;
      agIn.sendEncrypted({
        type: "PeerHealthEvent",
        data: { hop: `hop_${tid}`, nodeName: `node_${nOut1.id}`, nodeId: nOut1.id, healthy: false },
      });
      await sleep(200);
      expect(agOut1.received.some((m) => m.type === "HealthPing")).toBe(true);
      let curNodes = (
        await apiPost<Array<{ id: number; status: number; paused?: boolean; autoSkipped?: boolean }>>(
          "/api/v1/node/list",
          {},
          adminToken,
        )
      ).data;
      expect(curNodes.find((n) => n.id === nOut1.id)?.status).toBe(1);
      expect(agIn.received.slice(inLenBeforeFalse).some((m) => m.type === "UpdateChains")).toBe(false);

      // 2. 模拟 Out2 意外硬断电（WS 半开不回包），入口上报 PeerHealthEvent -> 面板 3s HealthPing 超时后立刻置离线并从隧道摘除 Out2
      out2Blackhole = true;
      const inLenBeforeDead = agIn.received.length;
      agIn.sendEncrypted({
        type: "PeerHealthEvent",
        data: { hop: `hop_${tid}`, nodeName: `node_${nOut2.id}`, nodeId: nOut2.id, healthy: false },
      });
      await sleep(3400);

      curNodes = (
        await apiPost<Array<{ id: number; status: number; paused: boolean; autoSkipped?: boolean }>>(
          "/api/v1/node/list",
          {},
          adminToken,
        )
      ).data;
      const out2Row = curNodes.find((n) => n.id === nOut2.id)!;
      expect(out2Row.status).toBe(0);
      expect(out2Row.paused).toBe(false);
      expect(out2Row.autoSkipped).toBe(true);

      const chainAfterDead = agIn.received
        .slice(inLenBeforeDead)
        .filter((m) => m.type === "UpdateChains")
        .pop();
      expect(chainAfterDead).toBeDefined();
      const hopNodeNamesAfterDead = chainAfterDead!.data.data.hops[0].nodes.map((x: any) => x.name);
      expect(hopNodeNamesAfterDead).toEqual([`node_${nOut1.id}`]);

      // 手动诊断应立即识别离线自动跳过，而不耗时探测死节点
      const diag = await apiPost<{ results: Array<{ targetIp: string; paused?: boolean; message: string }> }>(
        "/api/v1/tunnel/diagnose",
        { tunnelId: tid },
        adminToken,
      );
      expect(diag.code).toBe(0);
      expect(
        diag.data.results.some((r) => r.targetIp === "10.95.0.3" && r.paused === true && r.message.includes("自动跳过")),
      ).toBe(true);

      // 3. Out2 重新开机上线 -> 自动恢复回隧道轮询，取消跳过！
      out2Blackhole = false;
      const inLenBeforeRevive = agIn.received.length;
      agOut2 = await connectFakeAgent(secOut2);
      await sleep(250);
      const chainAfterRevive = agIn.received
        .slice(inLenBeforeRevive)
        .filter((m) => m.type === "UpdateChains")
        .pop();
      expect(chainAfterRevive).toBeDefined();
      const hopNodeNamesAfterRevive = chainAfterRevive!.data.data.hops[0].nodes.map((x: any) => x.name);
      expect(hopNodeNamesAfterRevive).toEqual([`node_${nOut1.id}`, `node_${nOut2.id}`]);

      // 4. 手动暂停的 OutManual 断线重连上线 -> 必须严格维持手动暂停，绝不能误恢复到隧道中
      agOutMan.close();
      await sleep(100);
      const inLenBeforeManReconn = agIn.received.length;
      agOutMan = await connectFakeAgent(secOutMan);
      await sleep(250);
      expect(agIn.received.slice(inLenBeforeManReconn).some((m) => m.type === "UpdateChains")).toBe(false);

      expect((await apiPost("/api/v1/tunnel/delete", { id: tid }, adminToken)).code).toBe(0);
    } finally {
      agIn.close();
      agOut1.close();
      agOut2.close();
      agOutMan.close();
    }
  });

  it("accumulates node monitor traffic across VPS reboots without resetting and preserves used traffic when editing traffic-pause dates/limits", async () => {
    const st = await apiPost<{ needSetup: boolean }>("/api/v1/setup/status");
    const adminToken = st.data?.needSetup
      ? (
          await apiPost<{ token: string }>("/api/v1/setup/init", {
            username: "dnsadmin",
            password: "DnsPassword#2026",
          })
        ).data.token
      : (
          await apiPost<{ token: string }>("/api/v1/user/login", {
            username: "dnsadmin",
            password: "DnsPassword#2026",
          })
        ).data.token;

    expect(
      (
        await apiPost(
          "/api/v1/node/create",
          { name: "PersistTrafficNode", serverIp: "10.96.0.1", port: "42000-42010" },
          adminToken,
        )
      ).code,
    ).toBe(0);
    const list = (await apiPost<Array<{ id: number; name: string }>>("/api/v1/node/list", {}, adminToken)).data;
    const node = list.find((n) => n.name === "PersistTrafficNode")!;
    const secret = /-s (\S+)/.exec(
      (await apiPost<string>("/api/v1/node/install", { id: node.id }, adminToken)).data,
    )![1];

    const ag = await connectFakeAgent(secret);
    const GB = 1024 * 1024 * 1024;
    try {
      // 1. 启用周期流量暂停（自然月 100GB）
      expect(
        (
          await apiPost(
            "/api/v1/node/traffic-pause/save",
            {
              id: node.id,
              enabled: true,
              cycleType: "natural_month",
              resetHour: 6,
              resetMinute: 0,
              countMode: "both",
              limitGb: 100,
              usedOffsetGb: 0,
            },
            adminToken,
          )
        ).code,
      ).toBe(0);

      // 重启前两帧：基线 10GB/20GB -> 增长到 12GB/25GB（增量 +2GB上 / +5GB下 = +7GB）
      ag.sendEncrypted({
        uptime: 10000,
        bytes_transmitted: 10 * GB,
        bytes_received: 20 * GB,
        cpu_usage: 10,
        memory_usage: 25,
      });
      await sleep(50);
      ag.sendEncrypted({
        uptime: 10010,
        bytes_transmitted: 12 * GB,
        bytes_received: 25 * GB,
        cpu_usage: 15,
        memory_usage: 30,
      });
      await sleep(50);

      // 2. 模拟 VPS 意外断电重启：uptime 归小至 15s，网卡重新从 1GB/2GB 起步 -> 再增长到 3GB/5GB
      ag.sendEncrypted({
        uptime: 15,
        bytes_transmitted: 1 * GB,
        bytes_received: 2 * GB,
        cpu_usage: 5,
        memory_usage: 18,
      });
      await sleep(50);
      ag.sendEncrypted({
        uptime: 25,
        bytes_transmitted: 3 * GB,
        bytes_received: 5 * GB,
        cpu_usage: 8,
        memory_usage: 20,
      });
      await sleep(80);

      let curList = (
        await apiPost<
          Array<{
            id: number;
            systemInfo: {
              uploadTraffic: number;
              downloadTraffic: number;
              uploadSpeed: number;
              downloadSpeed: number;
              uptime: number;
            };
            trafficPause: { usedUpBytes: number; usedDownBytes: number; usedBytes: number; usedOffsetGb: number };
          }>
        >("/api/v1/node/list", {}, adminToken)
      ).data;
      const cur = curList.find((n) => n.id === node.id)!;
      // 节点监控累计流量无缝累加：12+3=15GB 上行、25+5=30GB 下行，绝不归零！
      expect(cur.systemInfo.uploadTraffic).toBe(15 * GB);
      expect(cur.systemInfo.downloadTraffic).toBe(30 * GB);
      expect(cur.systemInfo.uploadSpeed).toBeGreaterThan(0);
      expect(cur.systemInfo.downloadSpeed).toBeGreaterThan(0);
      // 周期流量暂停只按原始增量计：(+2+1+2)=5GB 上行、(+5+2+3)=10GB 下行 = 15GB，绝无重复累加！
      expect(cur.trafficPause.usedUpBytes).toBe(5 * GB);
      expect(cur.trafficPause.usedDownBytes).toBe(10 * GB);
      expect(cur.trafficPause.usedBytes).toBe(15 * GB);

      // 3. 修改流量暂停的账单日、重置时刻、上限与校准偏移（例如改为每月 15 号 00:00、上限 200GB、偏移 4GB）：
      //    必须保留并合并原来的 15GB 已统计流量 -> 15GB + 4GB = 19GB，绝不清零！
      const editTp = await apiPost<{
        trafficPause: { usedUpBytes: number; usedDownBytes: number; usedBytes: number; limitGb: number };
      }>(
        "/api/v1/node/traffic-pause/save",
        {
          id: node.id,
          enabled: true,
          cycleType: "monthly_day",
          resetDay: 15,
          resetHour: 0,
          resetMinute: 0,
          countMode: "both",
          limitGb: 200,
          usedOffsetGb: 4,
          resetCounter: false,
        },
        adminToken,
      );
      expect(editTp.code).toBe(0);
      expect(editTp.data.trafficPause.usedUpBytes).toBe(5 * GB);
      expect(editTp.data.trafficPause.usedDownBytes).toBe(10 * GB);
      expect(editTp.data.trafficPause.usedBytes).toBe(19 * GB);

      // 4. 仅显式点 resetCounter: true 时才清零已统计计数
      const resetTp = await apiPost<{
        trafficPause: { usedUpBytes: number; usedDownBytes: number; usedBytes: number };
      }>(
        "/api/v1/node/traffic-pause/save",
        {
          id: node.id,
          enabled: true,
          cycleType: "monthly_day",
          resetDay: 15,
          resetHour: 0,
          resetMinute: 0,
          countMode: "both",
          limitGb: 200,
          usedOffsetGb: 0,
          resetCounter: true,
        },
        adminToken,
      );
      expect(resetTp.code).toBe(0);
      expect(resetTp.data.trafficPause.usedUpBytes).toBe(0);
      expect(resetTp.data.trafficPause.usedDownBytes).toBe(0);
      expect(resetTp.data.trafficPause.usedBytes).toBe(0);
    } finally {
      ag.close();
    }
  });
});

import { DurableObject } from "cloudflare:workers";
import type { AgentMessenger, AgentResult } from "./agent/commands";
import { loadNodePauseMap, nextNodePauseDueMs } from "./agent/node-pause";
import {
  getActiveTrafficPauseNodeIds,
  ingestNodeTrafficSample,
  loadNodeTrafficPauseMap,
  type NodeTrafficPausePolicy,
  saveNodeTrafficPauseMap,
} from "./agent/node-traffic-pause";
import { retryDirtyNodesSync } from "./agent/reconcile";
import {
  type Claims,
  decryptIfNeeded,
  encryptForNode,
  newRandomHex,
  newUUID,
  parseToken,
} from "./crypto";
import { PanelDB } from "./db/queries";
import { initDatabase } from "./db/schema";
import {
  type BackupHost,
  handleBackupGet,
  handleBackupList,
  handleBackupRun,
  handleBackupSave,
  handleBackupTest,
  loadBackupConfig,
  nextBackupRunMs,
  runBackupNow,
} from "./routes/backup";
import {
  getActiveStrategyDnsNodeIds,
  handleDnsConfigGet,
  handleDnsConfigSave,
  handleDnsZonesSync,
  StrategyDnsEngine,
  syncStrategyDnsOnNodeIpChange,
  type StrategyDnsRuntimeHost,
} from "./routes/dns";
import {
  type FlowItem,
  handleDashboardOverview,
  handleFlowConfig,
  handleFlowUpload,
  processFlowItems,
  runResetFlowTask,
  runStatisticsFlow,
} from "./routes/flow";
import {
  changeForwardStatus,
  cleanupExpiredSpeedRules,
  collectAllForwardsLatencySamples,
  deleteForwardInternal,
  type ForwardRouteDeps,
  handleForwardCreate,
  handleForwardDelete,
  handleForwardDiagnose,
  handleForwardForceDelete,
  handleForwardLatencyHistory,
  handleForwardList,
  handleForwardProbeNow,
  handleForwardUpdate,
  handleForwardUpdateOrder,
  handleOpenSubStore,
  handleSpeedList,
  handleSpeedUsers,
  handleTunnelSpeedSave,
  nextSpeedRuleExpireMs,
  syncForward,
} from "./routes/forward";
import {
  handleLatencyPolicyGet,
  handleLatencyPolicySave,
  LATENCY_PROBE_LAST_KEY,
  loadLatencyProbeIntervalSec,
  recordLatencySamples,
} from "./routes/latency";
import {
  handleMigrateBatch,
  handleMigrateFinalize,
  handleMigrateReset,
  handleMigrateStatus,
  verifyMigrationToken,
} from "./routes/migrate";
import {
  autoPauseNodeByTraffic,
  type FlowReportPolicy,
  handleConfigGet,
  handleConfigList,
  handleConfigUpdate,
  handleConfigUpdateSingle,
  handleFingerprintGet,
  handleFingerprintSave,
  handleFlowPolicyGet,
  handleFlowPolicySave,
  handleNodeCreate,
  handleNodeDelete,
  handleNodeInstall,
  handleNodeList,
  handleNodePause,
  handleNodeResume,
  handleNodeSyncConfig,
  handleNodeTrafficPauseSave,
  handleNodeUpdate,
  handleNodeUpgradeAll,
  handleNodeUpgradeInfo,
  loadFlowReportPolicy,
  loadNodeTelemetryMap,
  type NodeRouteDeps,
  type NodeTelemetrySnapshot,
  type NodeUpgradeDeps,
  type NodeUpgradeState,
  normalizeVersion,
  type ReleaseCache,
  resumeDuePausedNodes,
  rolloverTrafficPauseCycles,
  saveNodeTelemetryMap,
  syncNodeAvailabilityRouting,
  type UpgradeStatusKind,
} from "./routes/node";
import {
  collectAllTunnelsLatencySamples,
  deleteTunnelInternal,
  handleTunnelCreate,
  handleTunnelDelete,
  handleTunnelDiagnose,
  handleTunnelForUser,
  handleTunnelLatencyHistory,
  handleTunnelList,
  handleTunnelProbeNow,
  handleTunnelUpdate,
  handleUserTunnelAssign,
  handleUserTunnelList,
  handleUserTunnelRemove,
  handleUserTunnelUpdate,
  type QuickPingResult,
  type TunnelRouteDeps,
} from "./routes/tunnel";
import {
  handleSetupInit,
  handleSetupStatus,
  handleUserCreate,
  handleUserDelete,
  handleUserList,
  handleUserLogin,
  handleUserPackage,
  handleUserReset,
  handleUserUpdate,
  handleUserUpdatePassword,
  type UserRouteDeps,
} from "./routes/user";
import { parseTzOffsetMinutes } from "./utils/timezone";
import {
  BizError,
  failCode,
  ok,
  paramInt,
  type R,
  ValidError,
} from "./utils/validation";

interface WsAttachment {
  isNode: boolean;
  id: number;
  secret: string;
  version: string;
  connectedAt?: number;
}

const NODE_HEARTBEAT_TIMEOUT_MS = 45_000;
const LEGACY_60S_HEARTBEAT_TIMEOUT_MS = 75_000;
const PEER_VERIFY_TIMEOUT_MS = 3_000;
const PEER_VERIFY_COOLDOWN_MS = 10_000;

function isAgentVersionAtLeast(ver: string | undefined, major: number, minor: number): boolean {
  const m = /(\d+)\.(\d+)/.exec((ver ?? "").trim());
  if (!m) return false;
  const ma = parseInt(m[1], 10);
  const mi = parseInt(m[2], 10);
  return ma > major || (ma === major && mi >= minor);
}

interface PendingRequest {
  resolve: (r: AgentResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

const NOT_FOUND_HTML =
  "<!DOCTYPE html><html lang='zh-CN'><head><meta charset='UTF-8'><meta name='viewport' content='width=device-width, initial-scale=1.0'><title>错误 404</title><style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;margin:0;min-height:100vh;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center}.c{font-size:6rem;color:#333;font-weight:300;margin:0}.t{font-size:1.2rem;color:#666;margin-top:20px}</style></head><body><div class='c'>404</div><div class='t'>你推开了后端的大门，却发现里面只有寂寞。</div></body></html>";

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Expose-Headers": "Authorization",
    "Access-Control-Max-Age": "3600",
  };
}

function jsonResp(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json;charset=UTF-8",
      ...corsHeaders(),
      ...extraHeaders,
    },
  });
}

function textResp(body: string, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain;charset=UTF-8",
      ...corsHeaders(),
      ...extraHeaders,
    },
  });
}

export class PanelHub extends DurableObject<Env> implements AgentMessenger {
  private readonly db: PanelDB;
  private readonly tzOffsetMin: number;
  private readonly panelVersion: string;
  private readonly releaseRepo: string;
  private jwtSecretCache: string | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly upgradeStates = new Map<number, NodeUpgradeState>();
  private telemetryCache: Map<number, NodeTelemetrySnapshot> | null = null;
  private telemetryDirty = false;
  private lastTelemetryPersistMs = 0;
  private trafficPauseCache: Record<number, NodeTrafficPausePolicy> | null = null;
  private trafficPauseDirty = false;
  private lastTrafficPausePersistMs = 0;
  private readonly dnsEngine = new StrategyDnsEngine();
  private readonly releaseCache: ReleaseCache = { value: null, fetchedAt: 0 };
  private readonly lastNodeSeenMs = new Map<number, number>();
  private readonly peerVerifyInFlight = new Set<number>();
  private readonly peerVerifyLastMs = new Map<number, number>();
  private lockTail: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = new PanelDB(ctx.storage.sql);
    this.tzOffsetMin = parseTzOffsetMinutes(env.TZ_OFFSET_MINUTES);
    this.panelVersion = env.PANEL_VERSION || "1.08-cf";
    this.releaseRepo = env.RELEASE_REPO || "qqlikegi/forwardz";

    // Free Plan 核心优化：平台层零计费自动响应 ping -> pong，不唤醒 DO
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

    ctx.blockConcurrencyWhile(async () => {
      initDatabase(ctx.storage.sql);
      // 同步数据库中的在线状态与当前存活的休眠 WebSocket，清理僵尸在线状态
      const liveNodeIds = new Set<number>();
      for (const ws of ctx.getWebSockets("node")) {
        const att = ws.deserializeAttachment() as WsAttachment | null;
        if (att?.isNode) liveNodeIds.add(att.id);
      }
      for (const n of this.db.listNodes("WHERE status = 1")) {
        if (!liveNodeIds.has(n.id)) {
          this.db.sql.exec("UPDATE node SET status = 0 WHERE id = ?", n.id);
        }
      }
      await this.scheduleNextBackupAlarm();
    });
  }

  private getJwtSecret(): string {
    if (this.jwtSecretCache) return this.jwtSecretCache;
    const fromEnv = (this.env.JWT_SECRET ?? "").trim();
    if (fromEnv.length >= 16) {
      this.jwtSecretCache = fromEnv;
      return fromEnv;
    }
    const stored = this.db.getSetting("jwt_secret").trim();
    if (stored.length >= 16) {
      this.jwtSecretCache = stored;
      return stored;
    }
    const created = newRandomHex(32);
    this.db.setSetting("jwt_secret", created);
    this.jwtSecretCache = created;
    return created;
  }

  /** 串行化涉及端口规划/配置同步的写操作（不阻塞普通查询或 WS 回包） */
  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lockTail;
    let release!: () => void;
    this.lockTail = new Promise<void>((r) => {
      release = r;
    });
    return prev.then(async () => {
      try {
        return await fn();
      } finally {
        release();
      }
    });
  }

  // ---------- AgentMessenger 实现（基于 WebSocket Hibernation） ----------

  private getNodeSocket(nodeId: number): { ws: WebSocket; att: WsAttachment } | null {
    const sockets = this.ctx.getWebSockets(`node:${nodeId}`);
    for (let i = sockets.length - 1; i >= 0; i--) {
      const ws = sockets[i];
      if (ws.readyState === WebSocket.OPEN) {
        const att = ws.deserializeAttachment() as WsAttachment | null;
        if (att) return { ws, att };
      }
    }
    return null;
  }

  nodeOnline(nodeId: number): boolean {
    return this.getNodeSocket(nodeId) !== null;
  }

  private sendRawToNode(ws: WebSocket, secret: string, payload: string): void {
    const out = encryptForNode(secret, payload);
    ws.send(out);
  }

  private broadcastToAdmins(v: unknown): void {
    const msg = JSON.stringify(v);
    for (const ws of this.ctx.getWebSockets("admin")) {
      try {
        ws.send(msg);
      } catch {
        // 忽略已失效连接
      }
    }
  }

  /** 构造带流量上报策略的 SetReportInterval 载荷（向后兼容 v1.03） */
  private buildReportIntervalPayload(intervalSec: number, policy?: FlowReportPolicy): string {
    const p = policy ?? loadFlowReportPolicy(this.db);
    return JSON.stringify({
      type: "SetReportInterval",
      data: {
        intervalSec,
        flowIntervalSec: p.flowIntervalSec,
        flowThresholdBytes: p.flowThresholdBytes,
        flowMinBytes: p.flowMinBytes,
      },
    });
  }

  /** 计算某节点期望的监控上报间隔：有管理员看页=2s，策略 DNS 活跃入口=10s，启用周期流量暂停=60s，其余=0 节能保活 */
  private desiredReportIntervalForNode(
    nodeId: number,
    activeDnsNodes?: Set<number>,
    activeTrafficNodes?: Set<number>,
  ): number {
    const hasAdmin = this.ctx
      .getWebSockets("admin")
      .some((s) => s.readyState === WebSocket.OPEN);
    if (hasAdmin) return 2;
    const dnsSet = activeDnsNodes ?? getActiveStrategyDnsNodeIds(this.db);
    if (dnsSet.has(nodeId)) return 10;
    const tpSet = activeTrafficNodes ?? this.getActiveTrafficPauseIds();
    return tpSet.has(nodeId) ? 60 : 0;
  }

  /** 按当前管理员状态、策略 DNS 活跃入口与周期流量暂停节点，为在线节点下发精准上报频率 */
  private syncAllNodeReportIntervals(policy?: FlowReportPolicy): number {
    const activeDnsNodes = getActiveStrategyDnsNodeIds(this.db);
    const activeTrafficNodes = this.getActiveTrafficPauseIds();
    let pushed = 0;
    for (const ws of this.ctx.getWebSockets("node")) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (!att?.isNode) continue;
      const sec = this.desiredReportIntervalForNode(att.id, activeDnsNodes, activeTrafficNodes);
      try {
        this.sendRawToNode(ws, att.secret, this.buildReportIntervalPayload(sec, policy));
        pushed++;
      } catch {
        // 忽略发送失败
      }
    }
    return pushed;
  }

  /** 按当前是否有管理员打开节点页，动态切换节点端系统信息上报频率 */
  private notifyTelemetryMode(intervalSec: number, targetNodeId?: number): void {
    const activeDnsNodes = intervalSec === 0 ? getActiveStrategyDnsNodeIds(this.db) : null;
    const activeTrafficNodes = intervalSec === 0 ? this.getActiveTrafficPauseIds() : null;
    const sockets =
      targetNodeId !== undefined
        ? this.ctx.getWebSockets(`node:${targetNodeId}`)
        : this.ctx.getWebSockets("node");
    for (const ws of sockets) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (!att?.isNode) continue;
      const sec =
        intervalSec > 0
          ? intervalSec
          : activeDnsNodes?.has(att.id)
            ? 10
            : activeTrafficNodes?.has(att.id)
              ? 60
              : 0;
      try {
        this.sendRawToNode(ws, att.secret, this.buildReportIntervalPayload(sec));
      } catch {
        // 忽略发送失败
      }
    }
  }

  /** 将最新流量上报策略立即推送到所有在线节点 */
  private pushFlowPolicyToOnlineNodes(policy: FlowReportPolicy): number {
    return this.syncAllNodeReportIntervals(policy);
  }

  async sendMsg(nodeId: number, data: unknown, typ: string): Promise<AgentResult> {
    return this.sendMsgWithTimeout(nodeId, data, typ, 10_000);
  }

  private async sendMsgWithTimeout(
    nodeId: number,
    data: unknown,
    typ: string,
    timeoutMs: number,
  ): Promise<AgentResult> {
    const found = this.getNodeSocket(nodeId);
    if (!found) {
      return { msg: "节点不在线" };
    }
    const requestId = newUUID();
    const payload = JSON.stringify({ type: typ, data, requestId });

    return new Promise<AgentResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve({ msg: "等待响应超时" });
      }, timeoutMs);

      this.pending.set(requestId, { resolve, timer });
      try {
        this.sendRawToNode(found.ws, found.att.secret, payload);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        resolve({ msg: `发送消息失败: ${e instanceof Error ? e.message : String(e)}` });
      }
    });
  }

  /**
   * 零额外 CF 计费心跳看门狗：
   * 利用 CF DO 原生 `getWebSocketAutoResponseTimestamp(ws)`（读取 20s ping/pong 不唤醒 DO）与最近消息时间，
   * 超过 45 秒无任何心跳/数据的半开死连接立即主动踢下线并触发隧道自动跳过和策略 DNS 切换。
   */
  private async sweepStaleNodeSockets(nowMs = Date.now()): Promise<void> {
    const activeTraffic = this.getActiveTrafficPauseIds();
    const liveIds = new Set<number>();
    const stale: WebSocket[] = [];

    for (const ws of this.ctx.getWebSockets("node")) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (!att?.isNode) continue;
      if (ws.readyState !== WebSocket.OPEN) {
        stale.push(ws);
        continue;
      }
      liveIds.add(att.id);
      let autoRespMs = 0;
      try {
        const ts = this.ctx.getWebSocketAutoResponseTimestamp(ws);
        if (ts instanceof Date) autoRespMs = ts.getTime();
      } catch {
        // 测试环境或非休眠 socket 兜底忽略
      }
      const lastActive = Math.max(
        att.connectedAt ?? 0,
        this.lastNodeSeenMs.get(att.id) ?? 0,
        autoRespMs,
      );
      if (lastActive <= 0) continue;

      // 兼容旧版 (< 1.14) 开启 60s 周期流量暂停时未在间隔中发 ping 的节点，放宽至 75s 防误踢
      const isLegacy60s =
        activeTraffic.has(att.id) &&
        !isAgentVersionAtLeast(att.version, 1, 14) &&
        this.desiredReportIntervalForNode(att.id) >= 60;
      const limitMs = isLegacy60s ? LEGACY_60S_HEARTBEAT_TIMEOUT_MS : NODE_HEARTBEAT_TIMEOUT_MS;
      if (nowMs - lastActive > limitMs) {
        stale.push(ws);
      }
    }

    for (const ws of stale) {
      try {
        ws.close(1001, "heartbeat timeout");
      } catch {
        // 忽略
      }
      await this.handleSocketClosed(ws);
    }

    // 清理数据库状态仍为在线但已无活跃 socket 的孤儿记录
    for (const n of this.db.listNodes("WHERE status = 1")) {
      if (!liveIds.has(n.id)) {
        this.db.sql.exec("UPDATE node SET status = 0 WHERE id = ?", n.id);
        this.broadcastToAdmins({ id: String(n.id), type: "status", data: 0 });
        await syncNodeAvailabilityRouting(this.nodeDeps(), n.id, false);
        await this.dnsEngine.checkHealthAndFailover(this.dnsHost(), n.id);
      }
    }
  }

  /**
   * 收到入口/中转节点上报的 PeerHealthEvent（某对端探测连续失败）后，向目标节点发 1 次 3 秒轻量 HealthPing 核验：
   * - 若目标节点仍能回复（即使旧版回复“未知命令类型”也说明进程与网络存活），绝不误判离线（避免入口到出口单向被墙导致误杀）；
   * - 若 3 秒超时无任何回复，确认目标 VPS 已意外宕机/断电，立刻断开死连接、标离线并在隧道中自动跳过。
   */
  private async verifyNodeLivenessOnPeerReport(targetNodeId: number): Promise<void> {
    if (targetNodeId <= 0) return;
    const now = Date.now();
    const lastCheck = this.peerVerifyLastMs.get(targetNodeId) ?? 0;
    if (now - lastCheck < PEER_VERIFY_COOLDOWN_MS || this.peerVerifyInFlight.has(targetNodeId)) {
      return;
    }
    const found = this.getNodeSocket(targetNodeId);
    if (!found) return;

    this.peerVerifyInFlight.add(targetNodeId);
    this.peerVerifyLastMs.set(targetNodeId, now);
    try {
      const r = await this.sendMsgWithTimeout(
        targetNodeId,
        {},
        "HealthPing",
        PEER_VERIFY_TIMEOUT_MS,
      );
      const isDead =
        r.msg === "等待响应超时" || r.msg === "节点不在线" || r.msg.startsWith("发送消息失败");
      if (!isDead) {
        this.lastNodeSeenMs.set(targetNodeId, Date.now());
        return;
      }
      const cur = this.getNodeSocket(targetNodeId);
      if (cur && cur.ws === found.ws) {
        try {
          cur.ws.close(1001, "peer-verified offline");
        } catch {
          // 忽略
        }
        await this.handleSocketClosed(cur.ws);
      }
    } finally {
      this.peerVerifyInFlight.delete(targetNodeId);
    }
  }

  private async handleNodeCameOnline(nodeId: number): Promise<void> {
    await syncNodeAvailabilityRouting(this.nodeDeps(), nodeId, true);
    await this.dnsEngine.checkHealthAndFailover(this.dnsHost());
  }

  // ---------- 依赖组装 ----------

  private forwardDeps(): ForwardRouteDeps {
    return {
      db: this.db,
      messenger: this,
      withLock: (fn) => this.withLock(fn),
      onSpeedRulesChanged: () => this.scheduleNextAlarm(),
    };
  }

  private dnsHost(): StrategyDnsRuntimeHost {
    return {
      db: this.db,
      getTelemetryMap: () => this.getTelemetryMap(),
      onActiveNodeSwitched: () => {
        this.syncAllNodeReportIntervals();
      },
    };
  }

  private tunnelDeps(): TunnelRouteDeps {
    const fDeps = this.forwardDeps();
    return {
      db: this.db,
      messenger: this,
      withLock: (fn) => this.withLock(fn),
      deleteForwardInternal: (f) => deleteForwardInternal(fDeps, f),
      syncForward: (f, inPort) => syncForward(fDeps, f, inPort),
      getTelemetryMap: () => this.getTelemetryMap(),
      onDnsPolicyChanged: () => {
        this.dnsEngine.reload(this.db);
        this.syncAllNodeReportIntervals();
      },
    };
  }

  private getTelemetryMap(): Map<number, NodeTelemetrySnapshot> {
    if (!this.telemetryCache) {
      this.telemetryCache = loadNodeTelemetryMap(this.db);
    }
    return this.telemetryCache;
  }

  private recordTelemetryFrame(nodeId: number, payload: string): NodeTelemetrySnapshot | null {
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || parsed.memory_usage === undefined) return null;
      const map = this.getTelemetryMap();
      const prev = map.get(nodeId);
      const rawUpload = Math.max(0, parseInt(String(parsed.bytes_transmitted ?? "0"), 10) || 0);
      const rawDownload = Math.max(0, parseInt(String(parsed.bytes_received ?? "0"), 10) || 0);
      const currentUptime = Math.max(0, parseInt(String(parsed.uptime ?? "0"), 10) || 0);
      const cpuRaw = parseFloat(String(parsed.cpu_usage ?? "0"));
      const memRaw = parseFloat(String(parsed.memory_usage ?? "0"));

      // 跨 VPS 重启累计不归零：识别 uptime 回退或内核网卡计数归零时，把重启前总量固化到偏移量继续累加
      let offsetUp = prev?.trafficOffsetUp ?? 0;
      let offsetDown = prev?.trafficOffsetDown ?? 0;
      const prevRawUp = prev ? (prev.rawUploadTraffic ?? prev.uploadTraffic) : rawUpload;
      const prevRawDown = prev ? (prev.rawDownloadTraffic ?? prev.downloadTraffic) : rawDownload;
      const rebooted = Boolean(prev && prev.uptime > 0 && currentUptime > 0 && currentUptime < prev.uptime);
      let wrapped = false;
      if (prev) {
        if (rebooted || rawUpload < prevRawUp) {
          offsetUp = prev.uploadTraffic;
          wrapped = true;
        }
        if (rebooted || rawDownload < prevRawDown) {
          offsetDown = prev.downloadTraffic;
          wrapped = true;
        }
      }
      const totalUpload = offsetUp + rawUpload;
      const totalDownload = offsetDown + rawDownload;

      let uploadSpeed = 0;
      let downloadSpeed = 0;
      if (prev && prev.uptime > 0 && !rebooted) {
        const timeDiff = currentUptime - prev.uptime;
        if (timeDiff > 0 && timeDiff <= 120) {
          if (rawUpload >= prevRawUp) {
            uploadSpeed = (rawUpload - prevRawUp) / timeDiff;
          }
          if (rawDownload >= prevRawDown) {
            downloadSpeed = (rawDownload - prevRawDown) / timeDiff;
          }
        } else if (timeDiff === 0) {
          uploadSpeed = prev.uploadSpeed;
          downloadSpeed = prev.downloadSpeed;
        }
      }

      const snap: NodeTelemetrySnapshot = {
        cpuUsage: Number.isFinite(cpuRaw) ? cpuRaw : prev?.cpuUsage ?? 0,
        memoryUsage: Number.isFinite(memRaw) ? memRaw : prev?.memoryUsage ?? 0,
        uploadTraffic: totalUpload,
        downloadTraffic: totalDownload,
        uploadSpeed,
        downloadSpeed,
        uptime: currentUptime,
        rawUploadTraffic: rawUpload,
        rawDownloadTraffic: rawDownload,
        trafficOffsetUp: offsetUp,
        trafficOffsetDown: offsetDown,
      };
      map.set(nodeId, snap);
      this.telemetryDirty = true;
      const now = Date.now();
      const persistInterval = getActiveStrategyDnsNodeIds(this.db).has(nodeId) ? 20_000 : 60_000;
      if (!prev || wrapped || now - this.lastTelemetryPersistMs >= persistInterval) {
        saveNodeTelemetryMap(this.db, map);
        this.telemetryDirty = false;
        this.lastTelemetryPersistMs = now;
      }
      return snap;
    } catch {
      // 忽略畸形监控帧
      return null;
    }
  }

  private flushTelemetryCache(): void {
    if (!this.telemetryDirty || !this.telemetryCache) return;
    saveNodeTelemetryMap(this.db, this.telemetryCache);
    this.telemetryDirty = false;
    this.lastTelemetryPersistMs = Date.now();
  }

  private getTrafficPauseMap(): Record<number, NodeTrafficPausePolicy> {
    if (!this.trafficPauseCache) {
      this.trafficPauseCache = loadNodeTrafficPauseMap(this.db);
    }
    return this.trafficPauseCache;
  }

  private reloadTrafficPauseCache(): void {
    this.trafficPauseCache = loadNodeTrafficPauseMap(this.db);
    this.trafficPauseDirty = false;
    this.lastTrafficPausePersistMs = Date.now();
  }

  private flushTrafficPauseCache(): void {
    if (!this.trafficPauseDirty || !this.trafficPauseCache) return;
    saveNodeTrafficPauseMap(this.db, this.trafficPauseCache);
    this.trafficPauseDirty = false;
    this.lastTrafficPausePersistMs = Date.now();
  }

  private getActiveTrafficPauseIds(): Set<number> {
    const map = this.getTrafficPauseMap();
    const set = new Set<number>();
    for (const [k, p] of Object.entries(map)) {
      if (p.enabled) set.add(Number(k));
    }
    return set.size > 0 ? set : getActiveTrafficPauseNodeIds(this.db);
  }

  private async processTrafficPauseSample(
    nodeId: number,
    snap: NodeTelemetrySnapshot,
  ): Promise<void> {
    const map = this.getTrafficPauseMap();
    const policy = map[nodeId];
    if (!policy || !policy.enabled) return;
    const now = Date.now();
    const res = ingestNodeTrafficSample(policy, snap, now);
    if (res.shouldAutoPause) {
      saveNodeTrafficPauseMap(this.db, map);
      this.trafficPauseDirty = false;
      this.lastTrafficPausePersistMs = now;
      await autoPauseNodeByTraffic(this.nodeDeps(), nodeId, res.resumeAt);
      return;
    }
    if (res.rolledOver) {
      saveNodeTrafficPauseMap(this.db, map);
      this.trafficPauseDirty = false;
      this.lastTrafficPausePersistMs = now;
      return;
    }
    if (res.changed) {
      this.trafficPauseDirty = true;
      if (now - this.lastTrafficPausePersistMs >= 60_000) {
        saveNodeTrafficPauseMap(this.db, map);
        this.trafficPauseDirty = false;
        this.lastTrafficPausePersistMs = now;
      }
    }
  }

  private nodeDeps(): NodeRouteDeps {
    const tDeps = this.tunnelDeps();
    return {
      db: this.db,
      messenger: this,
      releaseRepo: this.releaseRepo,
      withLock: (fn) => this.withLock(fn),
      deleteTunnelInternal: (tid) => deleteTunnelInternal(tDeps, tid),
      onPauseChanged: async () => {
        await this.dnsEngine.checkHealthAndFailover(this.dnsHost());
        await this.scheduleNextAlarm();
      },
      onTrafficPauseChanged: () => {
        this.reloadTrafficPauseCache();
        this.syncAllNodeReportIntervals();
      },
      onNodeDeleted: (nodeId) => {
        const map = this.getTelemetryMap();
        if (map.delete(nodeId)) {
          saveNodeTelemetryMap(this.db, map);
          this.telemetryDirty = false;
        }
        this.reloadTrafficPauseCache();
      },
      onNodeIpChanged: async (nodeId, newIp) => {
        const res = await syncStrategyDnsOnNodeIpChange(this.db, nodeId, newIp);
        if (res.updated > 0) {
          this.dnsEngine.reload(this.db);
        }
        return res.errs;
      },
    };
  }

  private nodeUpgradeDeps(): NodeUpgradeDeps {
    return {
      db: this.db,
      messenger: this,
      releaseRepo: this.releaseRepo,
      releaseCache: this.releaseCache,
      upgradeStates: this.upgradeStates,
    };
  }

  private userDeps(): UserRouteDeps {
    const fDeps = this.forwardDeps();
    return {
      db: this.db,
      jwtSecret: this.getJwtSecret(),
      tzOffsetMin: this.tzOffsetMin,
      messenger: this,
      withLock: (fn) => this.withLock(fn),
      deleteForwardInternal: (f) => deleteForwardInternal(fDeps, f),
    };
  }

  private backupHost(): BackupHost {
    return {
      db: this.db,
      version: this.panelVersion,
      tzOffsetMin: this.tzOffsetMin,
      scheduleNextAlarm: () => this.scheduleNextBackupAlarm(),
    };
  }

  private lastLatencyProbeMs = 0;

  // ---------- Cron RPC & Backup/Sub-Minute Latency Alarm ----------

  async runHourlyStats(): Promise<void> {
    runStatisticsFlow(this.db, this.tzOffsetMin);
  }

  async runDailyReset(force = false): Promise<boolean> {
    return runResetFlowTask(this.db, this, this.tzOffsetMin, force);
  }

  async runScheduledNodeResume(): Promise<number> {
    this.flushTrafficPauseCache();
    await this.sweepStaleNodeSockets();
    const resumed = await resumeDuePausedNodes(this.nodeDeps());
    if (rolloverTrafficPauseCycles(this.db, this.getTelemetryMap()) > 0) {
      this.reloadTrafficPauseCache();
    }
    await cleanupExpiredSpeedRules(this.forwardDeps());
    await this.dnsEngine.checkHealthAndFailover(this.dnsHost());
    await retryDirtyNodesSync(this.db, this, (fn) => this.withLock(fn));
    return resumed;
  }

  private async executeLatencyProbeBatch(fastMode: boolean, persistLastMs: boolean): Promise<number> {
    const now = Date.now();
    this.lastLatencyProbeMs = now;
    if (persistLastMs) {
      this.db.setSetting(LATENCY_PROBE_LAST_KEY, String(now));
    }
    const pingCache = new Map<string, Promise<QuickPingResult>>();
    const [tSamples, fSamples] = await Promise.all([
      collectAllTunnelsLatencySamples(this.db, this, fastMode, pingCache),
      collectAllForwardsLatencySamples(this.db, this, fastMode, pingCache),
    ]);
    const all = [...tSamples, ...fSamples];
    if (all.length > 0) {
      recordLatencySamples(this.db, all, now);
    }
    return all.length;
  }

  async runTunnelLatencyProbe(): Promise<number> {
    const intervalSec = loadLatencyProbeIntervalSec(this.db);
    if (intervalSec <= 0) return 0;

    // 10s–59s 亚分钟模式由 DO alarm() 精准驱动，每分钟 Cron 仅充当防掉线守护
    if (intervalSec < 60) {
      const existingAlarm = await this.ctx.storage.getAlarm();
      let count = 0;
      const now = Date.now();
      if (!existingAlarm || now - this.lastLatencyProbeMs >= intervalSec * 1000 + 15_000) {
        count = await this.executeLatencyProbeBatch(true, false);
        await this.scheduleNextAlarm();
      }
      return count;
    }

    // ≥ 60s（1m / 3m / 10m / 30m / 60m）由单 Cron 直接驱动，零 Alarm 额外写开销
    const now = Date.now();
    const persisted = parseInt(this.db.getSetting(LATENCY_PROBE_LAST_KEY), 10) || 0;
    const lastMs = Math.max(this.lastLatencyProbeMs, persisted);
    if (lastMs > 0 && now - lastMs < intervalSec * 1000 - 15_000) {
      return 0;
    }
    return this.executeLatencyProbeBatch(false, true);
  }

  private nextBackupDueMs(): number {
    const cfg = loadBackupConfig(this.db);
    if (!cfg.enabled) return Number.POSITIVE_INFINITY;
    let anchor = parseInt(this.db.getSetting("backup_anchor"), 10) || 0;
    if (anchor <= 0) {
      anchor = Date.now();
      this.db.setSetting("backup_anchor", String(anchor));
    }
    return nextBackupRunMs(cfg, anchor, this.tzOffsetMin);
  }

  private async scheduleNextBackupAlarm(): Promise<void> {
    await this.scheduleNextAlarm();
  }

  private async scheduleNextAlarm(): Promise<void> {
    const now = Date.now();
    const backupNext = this.nextBackupDueMs();
    const intervalSec = loadLatencyProbeIntervalSec(this.db);
    const probeNext =
      intervalSec > 0 && intervalSec < 60 ? now + intervalSec * 1000 : Number.POSITIVE_INFINITY;
    const pauseResumeNext = nextNodePauseDueMs(loadNodePauseMap(this.db), now);
    const speedExpireNext = nextSpeedRuleExpireMs(this.db, now);
    const target = Math.min(backupNext, probeNext, pauseResumeNext, speedExpireNext);
    if (!Number.isFinite(target)) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(Math.max(now + 2_000, target));
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    await this.runScheduledNodeResume();
    await this.dnsEngine.checkHealthAndFailover(this.dnsHost());

    const backupDue = this.nextBackupDueMs();
    if (Number.isFinite(backupDue) && now >= backupDue - 2_000) {
      this.db.setSetting("backup_anchor", String(now));
      await runBackupNow(this.backupHost());
    }

    const intervalSec = loadLatencyProbeIntervalSec(this.db);
    if (intervalSec > 0 && intervalSec < 60) {
      if (now - this.lastLatencyProbeMs >= intervalSec * 1000 - 1_500) {
        await this.executeLatencyProbeBatch(true, false);
      }
    }

    await this.scheduleNextAlarm();
  }

  // ---------- WebSocket 入口与 Hibernation 事件 ----------

  private handleWebSocketUpgrade(request: Request, url: URL): Response {
    if ((request.headers.get("Upgrade") ?? "").toLowerCase() !== "websocket") {
      return textResp("Expected WebSocket upgrade", 426);
    }
    const q = url.searchParams;
    const secret = q.get("secret") ?? "";
    const isNode = q.get("type") === "1";

    let att: WsAttachment;
    let wasOffline = false;
    if (isNode) {
      const node = this.db.getNodeBySecret(secret);
      if (!node || !secret) {
        return textResp("forbidden", 403);
      }
      wasOffline = node.status !== 1;
      att = {
        isNode: true,
        id: node.id,
        secret,
        version: q.get("version") ?? "",
        connectedAt: Date.now(),
      };
    } else {
      const claims = parseToken(secret, this.getJwtSecret());
      if (!claims) {
        return textResp("forbidden", 403);
      }
      att = {
        isNode: false,
        id: claims.userId,
        secret: "",
        version: "",
      };
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    if (att.isNode) {
      // 关闭同节点旧连接
      for (const old of this.ctx.getWebSockets(`node:${att.id}`)) {
        try {
          old.close(1000, "replaced by new connection");
        } catch {
          // 忽略
        }
      }
      this.ctx.acceptWebSocket(server, ["node", `node:${att.id}`]);
      server.serializeAttachment(att);

      const sets = ["status = 1"];
      const args: unknown[] = [];
      if (att.version) {
        sets.push("version = ?");
        args.push(att.version);
      }
      for (const col of ["http", "tls", "socks"] as const) {
        const raw = q.get(col);
        if (raw !== null && /^\d+$/.test(raw)) {
          sets.push(`${col} = ?`);
          args.push(parseInt(raw, 10));
        }
      }
      args.push(att.id);
      this.db.sql.exec(`UPDATE node SET ${sets.join(", ")} WHERE id = ?`, ...args);
      this.lastNodeSeenMs.set(att.id, Date.now());
      this.broadcastToAdmins({ id: String(att.id), type: "status", data: 1 });

      // 意外离线的节点重新开机上线：自动恢复回关联隧道（若为手动/定时/流量暂停则保持暂停绝不误恢复）
      if (wasOffline) {
        this.ctx.waitUntil(this.handleNodeCameOnline(att.id));
      }

      // 若该节点处于远程升级中，重新连上线即标记为升级完成
      const prevUp = this.upgradeStates.get(att.id);
      if (
        prevUp &&
        (prevUp.status === "started" ||
          prevUp.status === "downloading" ||
          prevUp.status === "verifying" ||
          prevUp.status === "restarting")
      ) {
        const newVer = normalizeVersion(att.version) || prevUp.toVersion || "";
        this.upgradeStates.set(att.id, {
          status: "success",
          fromVersion: prevUp.fromVersion,
          toVersion: newVer,
          message: newVer ? `已升级至 ${newVer} 并重新上线` : "已重启并重新上线",
          updatedAt: Date.now(),
        });
      }

      // 若有管理员看页用 2s，若为策略 DNS 活跃入口用 10s，其余保持 0 节能保活并同步流量策略
      const initInterval = this.desiredReportIntervalForNode(att.id);
      try {
        this.sendRawToNode(server, att.secret, this.buildReportIntervalPayload(initInterval));
      } catch {
        // 忽略
      }
    } else {
      const prevAdmins = this.ctx.getWebSockets("admin").length;
      this.ctx.acceptWebSocket(server, ["admin", `user:${att.id}`]);
      server.serializeAttachment(att);
      if (prevAdmins === 0) {
        this.notifyTelemetryMode(2);
      }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const rawText =
      typeof message === "string"
        ? message
        : new TextDecoder().decode(new Uint8Array(message));
    if (!rawText.trim()) return;

    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (!att || !att.isNode) return;
    this.lastNodeSeenMs.set(att.id, Date.now());

    const payload = decryptIfNeeded(rawText, att.secret);

    // 1. 节点经 WebSocket 上报流量 / 配置 / 升级进度 / 对端探活跃迁事件
    if (
      payload.includes('"FlowReport"') ||
      payload.includes('"ConfigReport"') ||
      payload.includes('"UpgradeStatus"') ||
      payload.includes('"PeerHealthEvent"')
    ) {
      try {
        const envMsg = JSON.parse(payload) as {
          type?: string;
          data?: unknown;
          requestId?: string;
        };
        if (envMsg.type === "PeerHealthEvent" && envMsg.data && typeof envMsg.data === "object") {
          const d = envMsg.data as { nodeId?: number; healthy?: boolean };
          const targetId = Number(d.nodeId ?? 0);
          if (d.healthy === false && Number.isInteger(targetId) && targetId > 0) {
            this.ctx.waitUntil(this.verifyNodeLivenessOnPeerReport(targetId));
          }
          return;
        }
        if (envMsg.type === "UpgradeStatus" && envMsg.data && typeof envMsg.data === "object") {
          const d = envMsg.data as {
            status?: string;
            fromVersion?: string;
            toVersion?: string;
            message?: string;
          };
          const allowed: UpgradeStatusKind[] = [
            "started",
            "downloading",
            "verifying",
            "restarting",
            "success",
            "up_to_date",
            "failed",
          ];
          const status: UpgradeStatusKind = allowed.includes(d.status as UpgradeStatusKind)
            ? (d.status as UpgradeStatusKind)
            : "downloading";
          this.upgradeStates.set(att.id, {
            status,
            fromVersion: d.fromVersion ? normalizeVersion(d.fromVersion) : undefined,
            toVersion: d.toVersion ? normalizeVersion(d.toVersion) : undefined,
            message: d.message || status,
            updatedAt: Date.now(),
          });
          return;
        }
        if (envMsg.type === "FlowReport" && Array.isArray(envMsg.data)) {
          await processFlowItems(this.db, this, envMsg.data as FlowItem[]);
          if (envMsg.requestId) {
            this.sendRawToNode(
              ws,
              att.secret,
              JSON.stringify({ type: "FlowReportAck", requestId: envMsg.requestId, message: "OK" }),
            );
          }
          return;
        }
        if (envMsg.type === "ConfigReport" && envMsg.data !== undefined) {
          const cfgStr = typeof envMsg.data === "string" ? envMsg.data : JSON.stringify(envMsg.data);
          await handleFlowConfig(
            this.db,
            this,
            att.secret,
            cfgStr,
            (fn) => this.withLock(fn),
            (p) => this.ctx.waitUntil(p),
          );
          return;
        }
      } catch {
        // 回退下方通用处理
      }
    }

    // 2. 节点系统监控信息（兼容旧版与按需实时推送）：仅把真实系统监控帧转发给管理员页，避免 PingResponse/命令回包把前端监控刷成 0
    if (payload.includes("memory_usage")) {
      const snap = this.recordTelemetryFrame(att.id, payload);
      if (snap) {
        await this.processTrafficPauseSample(att.id, snap);
        await this.dnsEngine.onTelemetrySample(this.dnsHost(), att.id, snap);
        const admins = this.ctx.getWebSockets("admin");
        if (admins.length > 0) {
          // 推送给管理端的监控帧携带跨重启累计不归零的收发总流量，确保实时推送与刷新快照完全一致
          const adminData = JSON.stringify({
            uptime: snap.uptime,
            bytes_transmitted: snap.uploadTraffic,
            bytes_received: snap.downloadTraffic,
            cpu_usage: snap.cpuUsage,
            memory_usage: snap.memoryUsage,
          });
          const fwd = JSON.stringify({ id: String(att.id), type: "info", data: adminData });
          for (const a of admins) {
            try {
              a.send(fwd);
            } catch {
              // 忽略
            }
          }
        }
      }
      try {
        this.sendRawToNode(ws, att.secret, '{"type":"call"}');
      } catch {
        // 忽略
      }
    } else if (payload.includes("requestId")) {
      try {
        const resp = JSON.parse(payload) as {
          requestId?: string;
          message?: string | null;
          type?: string;
          data?: Record<string, unknown>;
        };
        if (resp.requestId) {
          const p = this.pending.get(resp.requestId);
          if (p) {
            this.pending.delete(resp.requestId);
            clearTimeout(p.timer);
            const msg =
              resp.message !== undefined && resp.message !== null
                ? resp.message
                : resp.type === "PingResponse"
                  ? "OK"
                  : "无响应消息";
            p.resolve({
              msg,
              data: resp.data && typeof resp.data === "object" ? resp.data : undefined,
            });
          }
        }
      } catch {
        // 忽略解析失败
      }
    }
  }

  private async handleSocketClosed(ws: WebSocket): Promise<void> {
    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (!att) return;
    if (!att.isNode) {
      // 若最后一个管理员已离开节点页，顺带落盘最近监控快照并恢复节点节能/策略 DNS 上报频率
      const remaining = this.ctx
        .getWebSockets("admin")
        .filter((s) => s !== ws && s.readyState === WebSocket.OPEN);
      if (remaining.length === 0) {
        this.flushTelemetryCache();
        this.flushTrafficPauseCache();
        this.dnsEngine.flush(this.db);
        this.notifyTelemetryMode(0);
      }
      return;
    }

    const others = this.ctx
      .getWebSockets(`node:${att.id}`)
      .filter((s) => s !== ws && s.readyState === WebSocket.OPEN);
    if (others.length > 0) return; // 已被新连接替换，不置离线

    // 幂等防重入：主动关闭僵尸连接后 CF 运行时可能再次回调 webSocketClose
    const curNode = this.db.getNode(att.id);
    if (!curNode || curNode.status === 0) return;

    this.lastNodeSeenMs.delete(att.id);
    this.flushTelemetryCache();
    this.flushTrafficPauseCache();
    this.dnsEngine.flush(this.db);
    this.db.sql.exec("UPDATE node SET status = 0 WHERE id = ?", att.id);
    this.broadcastToAdmins({ id: String(att.id), type: "status", data: 0 });
    await syncNodeAvailabilityRouting(this.nodeDeps(), att.id, false);
    await this.dnsEngine.checkHealthAndFailover(this.dnsHost(), att.id);
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    await this.handleSocketClosed(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.handleSocketClosed(ws);
    try {
      ws.close(1011, "error");
    } catch {
      // 忽略
    }
  }

  // ---------- HTTP 路由总分发 ----------

  override async fetch(request: Request): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 200, headers: corsHeaders() });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    // 1. WebSocket 入口
    if (pathname === "/system-info") {
      return this.handleWebSocketUpgrade(request, url);
    }

    // 2. 节点 HTTP 上报（保持 100% 向后兼容）
    if (pathname === "/flow/test") {
      return textResp("test");
    }
    if (pathname === "/flow/upload") {
      const secret = url.searchParams.get("secret") ?? "";
      const body = await request.text();
      const res = await handleFlowUpload(this.db, this, secret, body);
      return textResp(res);
    }
    if (pathname === "/flow/config" && method === "POST") {
      const secret = url.searchParams.get("secret") ?? "";
      const body = await request.text();
      const res = await handleFlowConfig(
        this.db,
        this,
        secret,
        body,
        (fn) => this.withLock(fn),
        (p) => this.ctx.waitUntil(p),
      );
      return textResp(res);
    }

    // 3. 受保护的一次性 SQLite 迁移接口（仅配置 MIGRATION_TOKEN 时生效）
    if (pathname.startsWith("/api/v1/migrate/")) {
      const authErr = verifyMigrationToken(request, this.env.MIGRATION_TOKEN);
      if (authErr) return jsonResp(authErr);
      try {
        const raw = await request.text();
        const body = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
        if (pathname === "/api/v1/migrate/status") {
          return jsonResp(handleMigrateStatus(this.db));
        }
        if (pathname === "/api/v1/migrate/reset" && method === "POST") {
          return jsonResp(handleMigrateReset(this.db));
        }
        if (pathname === "/api/v1/migrate/batch" && method === "POST") {
          return jsonResp(handleMigrateBatch(this.db, body as { table?: string; rows?: Record<string, unknown>[] }));
        }
        if (pathname === "/api/v1/migrate/finalize" && method === "POST") {
          return jsonResp(
            handleMigrateFinalize(this.db, body as { sequences?: Record<string, number>; panelAddr?: string }),
          );
        }
      } catch (e) {
        return jsonResp(failCode(-2, e instanceof Error ? e.message : String(e)));
      }
      return new Response(NOT_FOUND_HTML, {
        status: 404,
        headers: { "Content-Type": "text/html; charset=UTF-8", ...corsHeaders() },
      });
    }

    // 4. Sub-Store 订阅头接口
    if (pathname === "/api/v1/open_api/sub_store" && method === "GET") {
      const r = handleOpenSubStore(this.db, url);
      if (r.r) return jsonResp(r.r);
      return textResp(r.text ?? "", 200, r.header ? { "subscription-userinfo": r.header } : undefined);
    }

    // 5. 标准 /api/v1/* POST 接口
    if (method === "POST" && pathname.startsWith("/api/v1/")) {
      return this.dispatchApi(request, pathname);
    }

    return new Response(NOT_FOUND_HTML, {
      status: 404,
      headers: { "Content-Type": "text/html; charset=UTF-8", ...corsHeaders() },
    });
  }

  private async dispatchApi(request: Request, pathname: string): Promise<Response> {
    type Level = "public" | "user" | "admin";
    type Handler = (body: Record<string, unknown>, claims: Claims | null) => R | Promise<R>;

    const table: Record<string, { level: Level; fn: Handler }> = {
      // 首次初始化 & 验证码（私人站点默认关闭验证码）
      "/api/v1/setup/status": { level: "public", fn: () => handleSetupStatus(this.db) },
      "/api/v1/setup/init": { level: "public", fn: (b) => handleSetupInit(this.userDeps(), b) },
      "/api/v1/captcha/check": { level: "public", fn: () => ok(0) },

      // 用户
      "/api/v1/user/login": { level: "public", fn: (b) => handleUserLogin(this.userDeps(), b) },
      "/api/v1/user/create": { level: "admin", fn: (b) => handleUserCreate(this.db, b) },
      "/api/v1/user/list": { level: "admin", fn: () => handleUserList(this.db) },
      "/api/v1/user/update": { level: "admin", fn: (b) => handleUserUpdate(this.userDeps(), b) },
      "/api/v1/user/delete": { level: "admin", fn: (b) => handleUserDelete(this.userDeps(), b) },
      "/api/v1/user/package": { level: "user", fn: (_b, c) => handleUserPackage(this.userDeps(), c!) },
      "/api/v1/user/updatePassword": {
        level: "user",
        fn: (b, c) => handleUserUpdatePassword(this.db, c!, b),
      },
      "/api/v1/user/reset": { level: "admin", fn: (b) => handleUserReset(this.db, b) },

      // 节点
      "/api/v1/node/create": { level: "admin", fn: (b) => handleNodeCreate(this.db, b) },
      "/api/v1/node/list": {
        level: "admin",
        fn: async () => {
          await this.runScheduledNodeResume();
          return handleNodeList(this.db, this.getTelemetryMap(), this.getTrafficPauseMap());
        },
      },
      "/api/v1/node/update": { level: "admin", fn: (b) => handleNodeUpdate(this.nodeDeps(), b) },
      "/api/v1/node/delete": { level: "admin", fn: (b) => handleNodeDelete(this.nodeDeps(), b) },
      "/api/v1/node/pause": { level: "admin", fn: (b) => handleNodePause(this.nodeDeps(), b) },
      "/api/v1/node/resume": { level: "admin", fn: (b) => handleNodeResume(this.nodeDeps(), b) },
      "/api/v1/node/traffic-pause/save": {
        level: "admin",
        fn: async (b) => {
          this.flushTrafficPauseCache();
          return handleNodeTrafficPauseSave(this.nodeDeps(), b, this.getTelemetryMap());
        },
      },
      "/api/v1/node/install": {
        level: "admin",
        fn: (b) => handleNodeInstall(this.nodeDeps(), b, request.url),
      },
      "/api/v1/node/flow-policy/get": {
        level: "admin",
        fn: () =>
          handleFlowPolicyGet(
            this.db,
            this.ctx.getWebSockets("node").filter((s) => s.readyState === WebSocket.OPEN).length,
          ),
      },
      "/api/v1/node/flow-policy/save": {
        level: "admin",
        fn: (b) =>
          handleFlowPolicySave(this.db, b, (policy) => this.pushFlowPolicyToOnlineNodes(policy)),
      },
      "/api/v1/latency/policy/get": {
        level: "admin",
        fn: () => handleLatencyPolicyGet(this.db),
      },
      "/api/v1/latency/policy/save": {
        level: "admin",
        fn: async (b) => {
          const res = handleLatencyPolicySave(this.db, b);
          if (res.code === 0) {
            await this.scheduleNextAlarm();
          }
          return res;
        },
      },
      "/api/v1/node/upgrade-info": {
        level: "admin",
        fn: (b) => handleNodeUpgradeInfo(this.nodeUpgradeDeps(), b),
      },
      "/api/v1/node/upgrade-all": {
        level: "admin",
        fn: (b) => handleNodeUpgradeAll(this.nodeUpgradeDeps(), b),
      },
      "/api/v1/node/sync-config": {
        level: "admin",
        fn: (b) =>
          handleNodeSyncConfig(this.nodeDeps(), b, (policy) =>
            this.pushFlowPolicyToOnlineNodes(policy),
          ),
      },

      // 隧道 & 用户隧道权限
      "/api/v1/tunnel/create": { level: "admin", fn: (b) => handleTunnelCreate(this.tunnelDeps(), b) },
      "/api/v1/tunnel/list": {
        level: "admin",
        fn: () => handleTunnelList(this.db, this.dnsEngine.getPolicies(this.db)),
      },
      "/api/v1/tunnel/update": { level: "admin", fn: (b) => handleTunnelUpdate(this.tunnelDeps(), b) },
      "/api/v1/tunnel/delete": { level: "admin", fn: (b) => handleTunnelDelete(this.tunnelDeps(), b) },
      "/api/v1/tunnel/dns/switch": {
        level: "admin",
        fn: async (b) => {
          const tunnelId = paramInt(b, "tunnelId");
          const targetNodeId = b.targetNodeId ? paramInt(b, "targetNodeId") : undefined;
          const res = await this.dnsEngine.performSwitch(
            this.dnsHost(),
            tunnelId,
            "手动切换入口",
            targetNodeId,
            true,
            Date.now(),
            true,
          );
          return res.ok ? ok(res.policy) : failCode(-1, res.msg);
        },
      },
      "/api/v1/tunnel/user/assign": { level: "admin", fn: (b) => handleUserTunnelAssign(this.db, b) },
      "/api/v1/tunnel/user/list": { level: "admin", fn: (b) => handleUserTunnelList(this.db, b) },
      "/api/v1/tunnel/user/remove": {
        level: "admin",
        fn: (b) => handleUserTunnelRemove(this.tunnelDeps(), b),
      },
      "/api/v1/tunnel/user/update": {
        level: "admin",
        fn: (b) => handleUserTunnelUpdate(this.tunnelDeps(), b),
      },
      "/api/v1/tunnel/user/tunnel": { level: "user", fn: (_b, c) => handleTunnelForUser(this.db, c!) },
      "/api/v1/tunnel/diagnose": {
        level: "admin",
        fn: (b) => handleTunnelDiagnose(this.tunnelDeps(), b),
      },
      "/api/v1/tunnel/latency-history": {
        level: "user",
        fn: (b, c) => handleTunnelLatencyHistory(this.db, c!, b),
      },
      "/api/v1/tunnel/probe-now": {
        level: "user",
        fn: (b, c) => handleTunnelProbeNow(this.db, this, c!, b),
      },

      // 转发
      "/api/v1/forward/create": {
        level: "user",
        fn: (b, c) => handleForwardCreate(this.forwardDeps(), c!, b),
      },
      "/api/v1/forward/list": { level: "user", fn: (_b, c) => handleForwardList(this.db, c!) },
      "/api/v1/forward/update": {
        level: "user",
        fn: (b, c) => handleForwardUpdate(this.forwardDeps(), c!, b),
      },
      "/api/v1/forward/delete": {
        level: "user",
        fn: (b, c) => handleForwardDelete(this.forwardDeps(), c!, b),
      },
      "/api/v1/forward/force-delete": {
        level: "user",
        fn: (b, c) => handleForwardForceDelete(this.db, c!, b),
      },
      "/api/v1/forward/pause": {
        level: "user",
        fn: (b, c) => changeForwardStatus(this.forwardDeps(), c!, paramInt(b, "id"), 0, "PauseService"),
      },
      "/api/v1/forward/resume": {
        level: "user",
        fn: (b, c) =>
          changeForwardStatus(this.forwardDeps(), c!, paramInt(b, "id"), 1, "ResumeService"),
      },
      "/api/v1/forward/diagnose": {
        level: "user",
        fn: (b, c) => handleForwardDiagnose(this.forwardDeps(), c!, b),
      },
      "/api/v1/forward/latency-history": {
        level: "user",
        fn: (b, c) => handleForwardLatencyHistory(this.db, c!, b),
      },
      "/api/v1/forward/probe-now": {
        level: "user",
        fn: (b, c) => handleForwardProbeNow(this.db, this, c!, b),
      },
      "/api/v1/forward/update-order": {
        level: "user",
        fn: (b, c) => handleForwardUpdateOrder(this.db, c!, b),
      },

      // 限速（每条隧道默认 1 张卡片，按用户配置限速与北京时间定时到期自动取消）
      "/api/v1/speed-limit/list": {
        level: "admin",
        fn: () => handleSpeedList(this.forwardDeps()),
      },
      "/api/v1/speed-limit/users": {
        level: "admin",
        fn: () => handleSpeedUsers(this.db),
      },
      "/api/v1/speed-limit/tunnel/save": {
        level: "admin",
        fn: (b) => handleTunnelSpeedSave(this.forwardDeps(), b),
      },
      "/api/v1/speed-limit/tunnels": { level: "admin", fn: () => handleTunnelList(this.db) },

      // 数据总览
      "/api/v1/dashboard/overview": {
        level: "admin",
        fn: () => handleDashboardOverview(this.db, this.tzOffsetMin),
      },

      // 云存储备份 & 指纹
      "/api/v1/backup/get": { level: "admin", fn: () => handleBackupGet(this.backupHost()) },
      "/api/v1/backup/save": { level: "admin", fn: (b) => handleBackupSave(this.backupHost(), b) },
      "/api/v1/backup/test": { level: "admin", fn: (b) => handleBackupTest(this.backupHost(), b) },
      "/api/v1/backup/run": { level: "admin", fn: () => handleBackupRun(this.backupHost()) },
      "/api/v1/backup/list": { level: "admin", fn: () => handleBackupList(this.backupHost()) },
      "/api/v1/fingerprint/get": { level: "admin", fn: () => handleFingerprintGet(this.db) },
      "/api/v1/fingerprint/save": { level: "admin", fn: (b) => handleFingerprintSave(this.db, b) },

      // 策略 DNS (Cloudflare)
      "/api/v1/dns/config/get": { level: "admin", fn: () => handleDnsConfigGet(this.db) },
      "/api/v1/dns/config/save": { level: "admin", fn: (b) => handleDnsConfigSave(this.db, b) },
      "/api/v1/dns/zones/sync": { level: "admin", fn: (b) => handleDnsZonesSync(this.db, b) },

      // 系统配置
      "/api/v1/config/list": { level: "user", fn: () => handleConfigList(this.db) },
      "/api/v1/config/get": { level: "public", fn: (b) => handleConfigGet(this.db, b) },
      "/api/v1/config/update": { level: "admin", fn: (b) => handleConfigUpdate(this.db, b) },
      "/api/v1/config/update-single": {
        level: "admin",
        fn: (b) => handleConfigUpdateSingle(this.db, b),
      },
    };

    const route = table[pathname];
    if (!route) {
      return new Response(NOT_FOUND_HTML, {
        status: 404,
        headers: { "Content-Type": "text/html; charset=UTF-8", ...corsHeaders() },
      });
    }

    let claims: Claims | null = null;
    const token = (request.headers.get("Authorization") ?? "").trim();
    if (route.level !== "public") {
      if (!token) return jsonResp(failCode(401, "未登录或token已过期"));
      claims = parseToken(token, this.getJwtSecret());
      if (!claims) return jsonResp(failCode(401, "无效的token或token已过期"));
      if (route.level === "admin" && claims.roleId !== 0) {
        return jsonResp(failCode(403, "权限不足，仅管理员可操作"));
      }
    } else if (token) {
      claims = parseToken(token, this.getJwtSecret());
    }

    let body: Record<string, unknown> = {};
    try {
      const raw = await request.text();
      if (raw.trim() !== "") {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        } else {
          return jsonResp(failCode(-2, "请求参数格式错误"));
        }
      }
    } catch (e) {
      return jsonResp(
        failCode(-2, `请求参数格式错误: ${e instanceof Error ? e.message : String(e)}`),
      );
    }

    try {
      const result = await route.fn(body, claims);
      return jsonResp(result);
    } catch (e) {
      if (e instanceof BizError) {
        return jsonResp(failCode(-2, e.message));
      }
      if (e instanceof ValidError) {
        return jsonResp(failCode(500, e.message));
      }
      console.error(
        JSON.stringify({
          event: "api_error",
          path: pathname,
          error: e instanceof Error ? e.message : String(e),
        }),
      );
      return jsonResp(failCode(-2, e instanceof Error ? e.message : String(e)));
    }
  }
}

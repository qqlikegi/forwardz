import {
  agentAddChains,
  agentDeleteChains,
  agentDeleteService,
  type AgentMessenger,
  chainRetries,
  chainServiceData,
  okIf,
  resultOk,
} from "../agent/commands";
import { isNodePaused, loadNodePauseMap } from "../agent/node-pause";
import {
  clearNodesSyncDirty,
  desiredStates,
  ensureTunnelSynced,
  loadDirtySyncNodes,
  markNodesSyncDirty,
  newPushTouched,
  pushChanges,
} from "../agent/reconcile";
import type { Claims } from "../crypto";
import {
  type ChainTunnelRow,
  type ForwardRow,
  groupChains,
  type NodeRow,
  type PanelDB,
  resolveEffectiveSpeedLimit,
  type TunnelRow,
} from "../db/queries";
import {
  applyTunnelDnsPolicyOnSave,
  cleanupTunnelDnsPolicyOnDelete,
  type FetchLike,
  loadTunnelDnsPolicies,
  normalizeDomain,
  parseTunnelDnsPolicyInput,
  type TunnelDnsPolicy,
} from "./dns";
import type { NodeTelemetrySnapshot } from "./node";
import {
  buildBucketLatencyHistory,
  clampLoss,
  type LatencySampleInput,
  type LatencySummary,
  purgeLatencyKey,
  recordLatencySamples,
} from "./latency";
import {
  allocateTunnelChainPort,
  canUsePort443OnNode,
  chainServiceName,
  isBindConflictError,
  normalizeProtocol,
  pickRandomReliablePort,
  type Port443Reservation,
  shouldKeepExistingTunnelPort,
  usedPortsExcludingTunnel,
} from "../utils/tunnel-port";
import {
  fail,
  failCode,
  minVal,
  notBlank,
  notNull,
  numInt,
  numPtr,
  ok,
  paramInt,
  parseNum,
  parsePorts,
  parseStr,
  type R,
  strPtr,
  throwBiz,
  throwValid,
  validRatio,
} from "../utils/validation";

export interface TunnelRouteDeps {
  db: PanelDB;
  messenger: AgentMessenger;
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  deleteForwardInternal(f: ForwardRow): Promise<void>;
  syncForward(f: ForwardRow, inPort: number | null): Promise<string>;
  getTelemetryMap?: () => Map<number, NodeTelemetrySnapshot>;
  onDnsPolicyChanged?: () => void;
  fetchImpl?: FetchLike;
}

function parseChainForm(raw: unknown, defaultType: number): ChainTunnelRow {
  const m = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const nodeId = parseNum(m.nodeId);
  const chainType = parseNum(m.chainType);
  const port = parseNum(m.port);
  const strategy = parseStr(m.strategy);
  const inx = parseNum(m.inx);
  const protocol = parseStr(m.protocol);
  return {
    id: null,
    tunnelId: 0,
    chainType: chainType.valid ? numInt(chainType) : defaultType,
    nodeId: numInt(nodeId),
    port: numPtr(port),
    strategy: strPtr(strategy),
    inx: numPtr(inx),
    protocol: strPtr(protocol),
  };
}

function nodePortForChain(
  db: PanelDB,
  nodeId: number,
  chainType: number,
  protocol: string | null | undefined,
  reserved: Map<number, Set<number>>,
  reserved443: Map<number, Port443Reservation[]>,
): number {
  const node = db.getNode(nodeId);
  if (!node) throwBiz("节点不存在");
  const used = db.usedPorts(nodeId, 0);
  const res = reserved.get(nodeId);
  if (res) {
    for (const p of res) used.add(p);
  }
  const picked = allocateTunnelChainPort({
    db,
    nodeId,
    nodePortRange: node.port,
    chainType,
    protocol,
    usedPorts: used,
    reserved443,
  });
  if (picked !== null) return picked;
  throwBiz("节点端口已满，无可用端口");
}

async function addChainServiceWithFallback(
  db: PanelDB,
  messenger: AgentMessenger,
  ct: ChainTunnelRow,
  nodes: Map<number, NodeRow>,
  retries = 0,
): Promise<{ ok: boolean; msg: string; created: boolean; svcName: string }> {
  const node = nodes.get(ct.nodeId)!;
  const tried = new Set<number>();
  const maxAttempts = ct.port === 443 ? 4 : 1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const svcName = chainServiceName(ct);
    const raw = await messenger.sendMsg(
      ct.nodeId,
      [chainServiceData(ct.nodeId, ct, nodes, retries)],
      "AddService",
    );
    const created = resultOk(raw);
    const r = okIf(raw, "exists");
    if (resultOk(r)) {
      return { ok: true, msg: "OK", created, svcName };
    }

    // 443 被出口机系统层进程（如 nginx/caddy）占用或无权限绑定时，自动无感降级到高可靠随机端口
    if (ct.port === 443 && isBindConflictError(r.msg)) {
      tried.add(443);
      const used = usedPortsExcludingTunnel(db, ct.nodeId, ct.tunnelId);
      const fallback = pickRandomReliablePort(parsePorts(node.port), used, tried);
      if (fallback === null) {
        return { ok: false, msg: r.msg, created: false, svcName };
      }
      tried.add(fallback);
      ct.port = fallback;
      if (ct.id !== null) {
        db.sql.exec("UPDATE chain_tunnel SET port = ? WHERE id = ?", fallback, ct.id);
      }
      continue;
    }

    return { ok: false, msg: r.msg, created: false, svcName };
  }
  return {
    ok: false,
    msg: "节点端口分配冲突，请检查可用端口范围",
    created: false,
    svcName: chainServiceName(ct),
  };
}

function hasOtherTunnelUsingService(
  db: PanelDB,
  nodeId: number,
  excludeTunnelId: number,
  svcName: string,
): boolean {
  for (const other of db.listChains("WHERE node_id = ? AND tunnel_id != ?", nodeId, excludeTunnelId)) {
    if (other.chainType !== 1 && chainServiceName(other) === svcName) {
      return true;
    }
  }
  return false;
}

export async function handleTunnelCreate(
  deps: TunnelRouteDeps,
  body: Record<string, unknown>,
): Promise<R> {
  const name = parseStr(body.name);
  const type = parseNum(body.type);
  const flow = parseNum(body.flow);
  const inIpParam = parseStr(body.inIp);
  const trafficRatio = parseNum(body.trafficRatio);

  return deps.withLock(async () => {
    notBlank(name, "隧道名称不能为空");
    if (!Array.isArray(body.inNodeId)) {
      throwValid("入口节点不能为空");
    }
    notNull(type, "隧道类型不能为空");
    notNull(flow, "流量计算类型不能为空");
    validRatio(trafficRatio);

    if (deps.db.countOf("SELECT COUNT(*) FROM tunnel WHERE name = ?", name.v) > 0) {
      return fail("隧道名称重复");
    }
    const rawIn = body.inNodeId as unknown[];
    if (rawIn.length === 0) return fail("入口不能为空");
    const tunnelType = numInt(type);
    const rawOut = Array.isArray(body.outNodeId) ? (body.outNodeId as unknown[]) : [];
    const rawChainNodes = Array.isArray(body.chainNodes) ? (body.chainNodes as unknown[][]) : [];
    if (tunnelType === 2 && rawOut.length === 0) {
      return fail("出口不能为空");
    }

    const nodes = new Map<number, NodeRow>();
    const nodeIds: number[] = [];
    const loadNode = (id: number): boolean => {
      const n = deps.db.getNode(id);
      if (!n) return false;
      nodes.set(n.id, n);
      nodeIds.push(id);
      return true;
    };

    const inNodes: ChainTunnelRow[] = [];
    const hops: ChainTunnelRow[][] = [];
    const outNodes: ChainTunnelRow[] = [];

    for (const f of rawIn) {
      const ct = parseChainForm(f, 1);
      if (!loadNode(ct.nodeId)) return fail("节点不存在");
      inNodes.push(ct);
    }

    const reserved = new Map<number, Set<number>>();
    const reserved443 = new Map<number, Port443Reservation[]>();
    const assignPort = (ct: ChainTunnelRow) => {
      const p = nodePortForChain(deps.db, ct.nodeId, ct.chainType, ct.protocol, reserved, reserved443);
      if (p === 443) {
        let list = reserved443.get(ct.nodeId);
        if (!list) {
          list = [];
          reserved443.set(ct.nodeId, list);
        }
        list.push({ chainType: ct.chainType, protocol: normalizeProtocol(ct.protocol) });
      } else {
        let s = reserved.get(ct.nodeId);
        if (!s) {
          s = new Set();
          reserved.set(ct.nodeId, s);
        }
        s.add(p);
      }
      ct.port = p;
    };

    if (tunnelType === 2) {
      for (let i = 0; i < rawChainNodes.length; i++) {
        const hop = Array.isArray(rawChainNodes[i]) ? rawChainNodes[i] : [];
        const list: ChainTunnelRow[] = [];
        for (const f of hop) {
          const ct = parseChainForm(f, 2);
          if (!loadNode(ct.nodeId)) return fail("节点不存在");
          ct.inx = i + 1;
          assignPort(ct);
          list.push(ct);
        }
        hops.push(list);
      }
      for (const f of rawOut) {
        const ct = parseChainForm(f, 3);
        if (!loadNode(ct.nodeId)) return fail("节点不存在");
        assignPort(ct);
        outNodes.push(ct);
      }
    }

    const seen = new Set<number>();
    for (const id of nodeIds) {
      if (seen.has(id)) return fail("节点重复");
      seen.add(id);
    }
    for (const id of nodeIds) {
      if (nodes.get(id)!.status !== 1) return fail("部分节点不在线");
    }

    const dnsInput = parseTunnelDnsPolicyInput(body.dnsPolicy);

    let inIP = inIpParam.v.trim();
    if (dnsInput?.enabled && dnsInput.syncInIp !== false && dnsInput.domain?.trim()) {
      inIP = normalizeDomain(dnsInput.domain);
    } else if (!inIpParam.valid || inIpParam.v === "") {
      inIP = inNodes.map((ct) => nodes.get(ct.nodeId)!.serverIp).join(",");
    } else {
      inIP = inIpParam.v;
    }
    const ratio = trafficRatio.valid ? trafficRatio.v : 1.0;
    const now = Date.now();
    deps.db.sql.exec(
      "INSERT INTO tunnel (name, traffic_ratio, type, flow, created_time, updated_time, status, in_ip) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
      name.v,
      ratio,
      tunnelType,
      numInt(flow),
      now,
      now,
      inIP,
    );
    const tunnelId = deps.db.lastInsertId();

    const all = [...inNodes, ...hops.flat(), ...outNodes];
    for (const ct of all) {
      ct.tunnelId = tunnelId;
      deps.db.sql.exec(
        "INSERT INTO chain_tunnel (tunnel_id, chain_type, node_id, port, strategy, inx, protocol) VALUES (?, ?, ?, ?, ?, ?, ?)",
        tunnelId,
        String(ct.chainType),
        ct.nodeId,
        ct.port,
        ct.strategy,
        ct.inx,
        ct.protocol,
      );
      ct.id = deps.db.lastInsertId();
    }

    if (tunnelType !== 2) {
      if (dnsInput?.enabled) {
        const dnsRes = await applyTunnelDnsPolicyOnSave(
          deps.db,
          tunnelId,
          inNodes.map((c) => c.nodeId),
          dnsInput,
          deps.getTelemetryMap?.(),
          deps.fetchImpl,
        );
        if (!dnsRes.ok) {
          deps.db.sql.exec("DELETE FROM chain_tunnel WHERE tunnel_id = ?", tunnelId);
          deps.db.sql.exec("DELETE FROM tunnel WHERE id = ?", tunnelId);
          return fail(dnsRes.msg);
        }
        deps.onDnsPolicyChanged?.();
      }
      return ok();
    }

    const chainOK: number[] = [];
    const serviceOK: Array<{ nodeId: number; svcName: string; created: boolean }> = [];
    const rollback = async (msg: string): Promise<R> => {
      for (const n of chainOK) {
        await agentDeleteChains(deps.messenger, n, `chains_${tunnelId}`);
      }
      for (const s of serviceOK) {
        if (s.created && !hasOtherTunnelUsingService(deps.db, s.nodeId, tunnelId, s.svcName)) {
          await agentDeleteService(deps.messenger, s.nodeId, [s.svcName]);
        }
      }
      deps.db.sql.exec("DELETE FROM chain_tunnel WHERE tunnel_id = ?", tunnelId);
      deps.db.sql.exec("DELETE FROM tunnel WHERE id = ?", tunnelId);
      return fail(msg);
    };

    // 先在下游（出口 → 中间跳逆序）开好隧道监听端口（若 443 被系统外部占用自动无感降级到随机高可靠端口），
    // 最后再向入口下发转发链；若下游存在已暂停节点，上游链会自动排除该节点，但被暂停节点自身监听保持正常状态。
    const pausedMap = loadNodePauseMap(deps.db);
    const pauseNow = Date.now();
    const activeNext = (list: ChainTunnelRow[]): ChainTunnelRow[] => {
      const active = list.filter((ct) => !isNodePaused(pausedMap, ct.nodeId, pauseNow));
      return active.length > 0 ? active : list;
    };

    for (const out of outNodes) {
      const r = await addChainServiceWithFallback(deps.db, deps.messenger, out, nodes, 0);
      if (!r.ok) return rollback(r.msg);
      serviceOK.push({ nodeId: out.nodeId, svcName: r.svcName, created: r.created });
    }
    for (let i = hops.length - 1; i >= 0; i--) {
      const rawNext = i + 1 < hops.length ? hops[i + 1] : outNodes;
      const next = activeNext(rawNext);
      const retries = chainRetries(rawNext.length);
      for (const ct of hops[i]) {
        const r1 = await agentAddChains(deps.messenger, ct.nodeId, next, nodes);
        if (!resultOk(r1)) return rollback(r1.msg);
        chainOK.push(ct.nodeId);
        const r2 = await addChainServiceWithFallback(deps.db, deps.messenger, ct, nodes, retries);
        if (!r2.ok) return rollback(r2.msg);
        serviceOK.push({ nodeId: ct.nodeId, svcName: r2.svcName, created: r2.created });
      }
    }
    for (const inn of inNodes) {
      const next = activeNext(hops.length > 0 ? hops[0] : outNodes);
      const r = await agentAddChains(deps.messenger, inn.nodeId, next, nodes);
      if (!resultOk(r)) return rollback(r.msg);
      chainOK.push(inn.nodeId);
    }
    if (dnsInput?.enabled) {
      const dnsRes = await applyTunnelDnsPolicyOnSave(
        deps.db,
        tunnelId,
        inNodes.map((c) => c.nodeId),
        dnsInput,
        deps.getTelemetryMap?.(),
        deps.fetchImpl,
      );
      if (!dnsRes.ok) {
        return rollback(dnsRes.msg);
      }
      deps.onDnsPolicyChanged?.();
    }
    return ok();
  });
}

export function handleTunnelList(
  db: PanelDB,
  dnsPolicies?: Map<number, TunnelDnsPolicy>,
): R {
  const tunnels = db.listTunnels();
  const byTunnel = new Map<number, ChainTunnelRow[]>();
  for (const ct of db.listChains("ORDER BY id")) {
    const arr = byTunnel.get(ct.tunnelId) ?? [];
    arr.push(ct);
    byTunnel.set(ct.tunnelId, arr);
  }
  const policyMap = dnsPolicies ?? loadTunnelDnsPolicies(db);
  const out = tunnels.map((t) => {
    const { inNodes, hops, outNodes } = groupChains(byTunnel.get(t.id) ?? []);
    return {
      id: t.id,
      name: t.name,
      type: t.type,
      flow: t.flow,
      trafficRatio: t.trafficRatio,
      status: t.status,
      createdTime: t.createdTime,
      updatedTime: t.updatedTime,
      inIp: t.inIp,
      inNodeId: inNodes,
      chainNodes: hops,
      outNodeId: outNodes,
      dnsPolicy: policyMap.get(t.id) ?? null,
    };
  });
  return ok(out);
}

export async function handleTunnelUpdate(
  deps: TunnelRouteDeps,
  body: Record<string, unknown>,
): Promise<R> {
  const idNum = parseNum(body.id);
  const name = parseStr(body.name);
  const typeNum = parseNum(body.type);
  const flowNum = parseNum(body.flow);
  const inIpParam = parseStr(body.inIp);
  const trafficRatio = parseNum(body.trafficRatio);

  notNull(idNum, "隧道ID不能为空");
  notBlank(name, "隧道名称不能为空");
  notNull(flowNum, "流量计算类型不能为空");
  validRatio(trafficRatio);

  return deps.withLock(async () => {
    const id = numInt(idNum);
    const t = deps.db.getTunnel(id);
    if (!t) return fail("隧道不存在");
    if (deps.db.countOf("SELECT COUNT(*) FROM tunnel WHERE name = ? AND id != ?", name.v, id) > 0) {
      return fail("隧道名称重复");
    }
    const oldChains = deps.db.listChains("WHERE tunnel_id = ? ORDER BY id", id);

    let tunnelType = t.type;
    let inNodes: ChainTunnelRow[] = [];
    let hops: ChainTunnelRow[][] = [];
    let outNodes: ChainTunnelRow[] = [];

    if (!Array.isArray(body.inNodeId)) {
      const g = groupChains(oldChains);
      inNodes = g.inNodes.map((c) => ({ ...c, id: null }));
      hops = g.hops.map((grp) => grp.map((c) => ({ ...c, id: null })));
      outNodes = g.outNodes.map((c) => ({ ...c, id: null }));
    } else {
      if (typeNum.valid) tunnelType = numInt(typeNum);
      if (tunnelType !== 1 && tunnelType !== 2) return fail("隧道类型错误");
      for (const f of body.inNodeId as unknown[]) {
        const ct = parseChainForm(f, 1);
        ct.chainType = 1;
        ct.port = null;
        ct.inx = null;
        inNodes.push(ct);
      }
      if (tunnelType === 2) {
        const rawHops = Array.isArray(body.chainNodes) ? (body.chainNodes as unknown[][]) : [];
        for (const group of rawHops) {
          if (!Array.isArray(group)) continue;
          const list: ChainTunnelRow[] = [];
          for (const f of group) {
            const ct = parseChainForm(f, 2);
            ct.chainType = 2;
            ct.port = null;
            ct.inx = hops.length + 1;
            list.push(ct);
          }
          if (list.length > 0) hops.push(list);
        }
        const rawOuts = Array.isArray(body.outNodeId) ? (body.outNodeId as unknown[]) : [];
        for (const f of rawOuts) {
          const ct = parseChainForm(f, 3);
          ct.chainType = 3;
          ct.port = null;
          ct.inx = null;
          outNodes.push(ct);
        }
      }
    }

    if (inNodes.length === 0) return fail("入口不能为空");
    if (tunnelType === 2 && outNodes.length === 0) return fail("出口不能为空");
    const newChains = [...inNodes, ...hops.flat(), ...outNodes];

    const nodes = new Map<number, NodeRow>();
    const seen = new Set<number>();
    for (const ct of newChains) {
      if (seen.has(ct.nodeId)) return fail("节点重复：同一个节点在隧道中只能出现一次");
      seen.add(ct.nodeId);
      const n = deps.db.getNode(ct.nodeId);
      if (!n) return fail("节点不存在");
      nodes.set(n.id, n);
    }

    // 端口规划：
    // - 隧道通信端口（chainType=2/3）：TLS 族协议默认 443 并支持同协议出口复用，否则从高可靠端口段随机分配；
    // - 入口转发端口（forward_port）：完全保持原有逻辑，已有转发端口原封不动，绝不影响存量转发规则。
    const oldHeld = new Map<number, Set<number>>();
    const oldPort = new Map<number, number>();
    const oldProto = new Map<number, string | null>();
    for (const ct of oldChains) {
      if (ct.port !== null && ct.chainType !== 1) {
        let s = oldHeld.get(ct.nodeId);
        if (!s) {
          s = new Set();
          oldHeld.set(ct.nodeId, s);
        }
        s.add(ct.port);
        oldPort.set(ct.nodeId, ct.port);
        oldProto.set(ct.nodeId, ct.protocol);
      }
    }

    const usedCache = new Map<number, Set<number>>();
    const rangeCache = new Map<number, number[]>();
    const inRange = new Map<number, Set<number>>();
    const reserved443 = new Map<number, Port443Reservation[]>();
    const prepare = (nid: number) => {
      if (usedCache.has(nid)) return;
      const u = usedPortsExcludingTunnel(deps.db, nid, id);
      usedCache.set(nid, u);
      const r = parsePorts(nodes.get(nid)!.port);
      rangeCache.set(nid, r);
      inRange.set(nid, new Set(r));
    };
    const takeForwardPort = (nid: number, prefer: number): number | null => {
      prepare(nid);
      const u = usedCache.get(nid)!;
      if (prefer > 0 && inRange.get(nid)!.has(prefer) && !u.has(prefer)) {
        u.add(prefer);
        return prefer;
      }
      for (const p of rangeCache.get(nid)!) {
        if (!u.has(p)) {
          u.add(p);
          return p;
        }
      }
      return null;
    };

    for (const ct of newChains) {
      if (ct.chainType === 1) continue;
      prepare(ct.nodeId);
      const node = nodes.get(ct.nodeId)!;
      const u = usedCache.get(ct.nodeId)!;
      const parsed = rangeCache.get(ct.nodeId)!;
      const allowedSet = inRange.get(ct.nodeId)!;
      const can443 = canUsePort443OnNode(
        deps.db,
        ct.nodeId,
        ct.chainType,
        ct.protocol,
        id,
        reserved443,
      );
      const prevP = oldPort.get(ct.nodeId) ?? 0;
      const keepOld = shouldKeepExistingTunnelPort({
        oldPort: prevP,
        oldProtocol: oldProto.get(ct.nodeId) ?? null,
        newProtocol: ct.protocol,
        chainType: ct.chainType,
        nodePortRange: node.port,
        parsedPorts: parsed,
        inRange: allowedSet,
        usedWithoutSelf: u,
        canUse443: can443,
      });

      const p = keepOld
        ? prevP
        : allocateTunnelChainPort({
            db: deps.db,
            nodeId: ct.nodeId,
            nodePortRange: node.port,
            parsedPorts: parsed,
            chainType: ct.chainType,
            protocol: ct.protocol,
            usedPorts: u,
            excludeTunnelId: id,
            reserved443,
          });
      if (p === null) return fail(`节点 ${node.name} 端口已满，无可用端口`);
      ct.port = p;
      if (p === 443) {
        let list = reserved443.get(ct.nodeId);
        if (!list) {
          list = [];
          reserved443.set(ct.nodeId, list);
        }
        list.push({ chainType: ct.chainType, protocol: normalizeProtocol(ct.protocol) });
      } else {
        u.add(p);
      }
    }

    const entrySet = new Set(inNodes.map((ct) => ct.nodeId));
    const adds: { forwardId: number; nodeId: number; port: number }[] = [];
    const dels: number[] = [];
    const forwards = deps.db.listForwards("WHERE tunnel_id = ?", id);
    for (const f of forwards) {
      const fps = deps.db.listForwardPorts("WHERE forward_id = ? ORDER BY id", f.id);
      const have = new Set<number>();
      let prefer = 0;
      for (const fp of fps) {
        if (entrySet.has(fp.nodeId)) {
          have.add(fp.nodeId);
          if (prefer === 0) prefer = fp.port;
        } else {
          dels.push(fp.id);
        }
      }
      if (prefer === 0 && fps.length > 0) prefer = fps[0].port;
      for (const ct of inNodes) {
        if (have.has(ct.nodeId)) continue;
        const p = takeForwardPort(ct.nodeId, prefer);
        if (p === null) {
          return fail(
            `入口节点 ${nodes.get(ct.nodeId)!.name} 的空闲端口不够分配给隧道下已有的 ${forwards.length} 个转发`,
          );
        }
        adds.push({ forwardId: f.id, nodeId: ct.nodeId, port: p });
      }
    }

    const dnsInput = body.dnsPolicy !== undefined ? parseTunnelDnsPolicyInput(body.dnsPolicy) : null;
    const prevDns = loadTunnelDnsPolicies(deps.db).get(id);
    const prevDnsDomain = prevDns?.enabled && prevDns.domain ? normalizeDomain(prevDns.domain) : "";
    const normalizeIpList = (raw: string | null | undefined): string =>
      (raw ?? "")
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .join(",");
    const autoIP = inNodes.map((ct) => nodes.get(ct.nodeId)!.serverIp).join(",");
    const curInIp = (t.inIp ?? "").trim();
    const oldAuto =
      normalizeIpList(curInIp) === "" ||
      normalizeIpList(curInIp) === normalizeIpList(deps.db.entryIPs(id));
    const wasDnsSynced = Boolean(prevDnsDomain && normalizeDomain(curInIp) === prevDnsDomain);
    const disablingDnsSync = Boolean(dnsInput && (!dnsInput.enabled || dnsInput.syncInIp === false));
    let inIP = inIpParam.v.trim();
    if (dnsInput?.enabled && dnsInput.syncInIp !== false && dnsInput.domain?.trim()) {
      inIP = normalizeDomain(dnsInput.domain);
    } else if (!dnsInput && prevDns?.enabled && prevDns.syncInIp !== false && prevDnsDomain && inIP === "") {
      inIP = prevDnsDomain;
    } else if (
      inIP === "" ||
      (oldAuto && inIP === curInIp) ||
      (disablingDnsSync && wasDnsSynced && (inIP === curInIp || normalizeDomain(inIP) === prevDnsDomain))
    ) {
      inIP = autoIP;
    }

    const affectedSet = new Set<number>();
    for (const ct of oldChains) affectedSet.add(ct.nodeId);
    for (const ct of newChains) affectedSet.add(ct.nodeId);
    const affected = Array.from(affectedSet);
    const before = desiredStates(deps.db, affected);

    const sets = ["name = ?", "type = ?", "flow = ?", "in_ip = ?", "updated_time = ?"];
    const args: unknown[] = [name.v, tunnelType, numInt(flowNum), inIP, Date.now()];
    if (trafficRatio.valid) {
      sets.push("traffic_ratio = ?");
      args.push(trafficRatio.v);
    }
    args.push(id);

    deps.db.sql.exec(`UPDATE tunnel SET ${sets.join(", ")} WHERE id = ?`, ...args);
    deps.db.sql.exec("DELETE FROM chain_tunnel WHERE tunnel_id = ?", id);
    for (const ct of newChains) {
      ct.tunnelId = id;
      deps.db.sql.exec(
        "INSERT INTO chain_tunnel (tunnel_id, chain_type, node_id, port, strategy, inx, protocol) VALUES (?, ?, ?, ?, ?, ?, ?)",
        id,
        String(ct.chainType),
        ct.nodeId,
        ct.port,
        ct.strategy,
        ct.inx,
        ct.protocol,
      );
      ct.id = deps.db.lastInsertId();
    }
    for (const fpId of dels) {
      deps.db.sql.exec("DELETE FROM forward_port WHERE id = ?", fpId);
    }
    for (const a of adds) {
      deps.db.sql.exec(
        "INSERT INTO forward_port (forward_id, node_id, port) VALUES (?, ?, ?)",
        a.forwardId,
        a.nodeId,
        a.port,
      );
    }

    let after = desiredStates(deps.db, affected);
    const dirtyBefore = loadDirtySyncNodes(deps.db);
    const pausedMap = loadNodePauseMap(deps.db);
    const pauseNow = Date.now();
    // 跳过已暂停节点（避免已暂停/断网节点产生 10s×N 超时拖垮正常保存），并记脏等其恢复或重连时自动补齐
    const pausedSkipIds = new Set<number>(
      affected.filter((nid) => isNodePaused(pausedMap, nid, pauseNow)),
    );
    const tlsSvcByNode = new Map<number, string>();
    for (const ct of newChains) {
      if (ct.chainType !== 1) tlsSvcByNode.set(ct.nodeId, chainServiceName(ct));
    }
    const failedIds = new Set<number>();
    const touched = newPushTouched();
    let errs = await pushChanges(
      deps.messenger,
      before,
      after,
      touched,
      failedIds,
      pausedSkipIds,
    );
    const tunnelNodeIds = Array.from(new Set(newChains.map((ct) => ct.nodeId)));
    const tunnelForwardIds = new Set(forwards.map((f) => f.id));
    errs.push(
      ...(await ensureTunnelSynced(
        deps.messenger,
        id,
        tunnelNodeIds,
        tunnelForwardIds,
        after,
        touched,
        dirtyBefore,
        failedIds,
        pausedSkipIds,
        tlsSvcByNode,
      )),
    );

    // 若出口/中转节点尝试绑定 443 时被系统外部进程（如 nginx/caddy）占用，自动无感降级到高可靠随机端口并重推
    if (errs.length > 0) {
      const conflictChains = newChains.filter((ct) => {
        if (ct.chainType === 1 || ct.port !== 443) return false;
        const svcName = chainServiceName(ct);
        const prefix = `节点${ct.nodeId} `;
        return errs.some((e) => e.startsWith(prefix) && e.includes(svcName) && isBindConflictError(e));
      });
      if (conflictChains.length > 0) {
        const beforeFallback = after;
        let downgraded = false;
        const conflictNodeSet = new Set<number>();
        for (const ct of conflictChains) {
          const node = nodes.get(ct.nodeId)!;
          const used = usedPortsExcludingTunnel(deps.db, ct.nodeId, id);
          const fallback = pickRandomReliablePort(parsePorts(node.port), used, new Set([443]));
          if (fallback !== null && ct.id !== null) {
            ct.port = fallback;
            deps.db.sql.exec("UPDATE chain_tunnel SET port = ? WHERE id = ?", fallback, ct.id);
            tlsSvcByNode.set(ct.nodeId, chainServiceName(ct));
            conflictNodeSet.add(ct.nodeId);
            downgraded = true;
          }
        }
        if (downgraded) {
          errs = errs.filter((e) => {
            for (const nid of conflictNodeSet) {
              if (e.startsWith(`节点${nid} `) && isBindConflictError(e)) return false;
            }
            return true;
          });
          for (const nid of conflictNodeSet) failedIds.delete(nid);
          after = desiredStates(deps.db, affected);
          const fbTouched = newPushTouched();
          errs.push(
            ...(await pushChanges(
              deps.messenger,
              beforeFallback,
              after,
              fbTouched,
              failedIds,
              pausedSkipIds,
            )),
          );
          errs.push(
            ...(await ensureTunnelSynced(
              deps.messenger,
              id,
              tunnelNodeIds,
              tunnelForwardIds,
              after,
              fbTouched,
              conflictNodeSet,
              failedIds,
              pausedSkipIds,
              tlsSvcByNode,
            )),
          );
        }
      }
    }
    const dirtyToMark = new Set<number>([...failedIds, ...pausedSkipIds]);
    const okIds = affected.filter(
      (nid) => !pausedSkipIds.has(nid) && deps.messenger.nodeOnline(nid) && !failedIds.has(nid),
    );
    if (dirtyToMark.size > 0) markNodesSyncDirty(deps.db, dirtyToMark);
    if (okIds.length > 0) clearNodesSyncDirty(deps.db, okIds);

    const entryIdList = inNodes.map((c) => c.nodeId);
    if (dnsInput) {
      const dnsRes = await applyTunnelDnsPolicyOnSave(
        deps.db,
        id,
        entryIdList,
        dnsInput,
        deps.getTelemetryMap?.(),
        deps.fetchImpl,
      );
      if (!dnsRes.ok) {
        return fail(`隧道配置已保存，但策略 DNS 应用失败：${dnsRes.msg}`);
      }
      deps.onDnsPolicyChanged?.();
    } else if (prevDns?.enabled) {
      const activeStillIn = entryIdList.includes(prevDns.activeNodeId);
      const activeNode = activeStillIn ? nodes.get(prevDns.activeNodeId) : undefined;
      const ipDrifted = Boolean(
        activeNode && activeNode.serverIp.trim() !== prevDns.activeIp.trim(),
      );
      if (!activeStillIn || ipDrifted) {
        const dnsRes = await applyTunnelDnsPolicyOnSave(
          deps.db,
          id,
          entryIdList,
          {
            enabled: true,
            domain: prevDns.domain,
            ttl: prevDns.ttl,
            syncInIp: prevDns.syncInIp,
            peakBandwidthMbps: prevDns.peakBandwidthMbps,
            peakDurationSec: prevDns.peakDurationSec,
            trafficLimitMb: prevDns.trafficLimitMb,
            cooldownSec: prevDns.cooldownSec,
            deferOnLargeDownload: prevDns.deferOnLargeDownload,
          },
          deps.getTelemetryMap?.(),
          deps.fetchImpl,
        );
        if (!dnsRes.ok) {
          errs.push(`策略 DNS 同步失败: ${dnsRes.msg}`);
        } else {
          deps.onDnsPolicyChanged?.();
        }
      }
    }

    if (errs.length > 0) {
      return fail(
        `隧道已保存，但以下配置同步失败（后台将自动重试，节点重连也会自动对账）：${errs.join("；")}`,
      );
    }
    return ok();
  });
}

export async function deleteTunnelInternal(deps: TunnelRouteDeps, id: number): Promise<void> {
  if (!deps.db.getTunnel(id)) return;
  for (const f of deps.db.listForwards("WHERE tunnel_id = ?", id)) {
    await deps.deleteForwardInternal(f);
  }
  deps.db.sql.exec("DELETE FROM forward WHERE tunnel_id = ?", id);
  deps.db.sql.exec("DELETE FROM user_tunnel WHERE tunnel_id = ?", id);
  deps.db.sql.exec("DELETE FROM tunnel_speed_rule WHERE tunnel_id = ?", id);
  deps.db.sql.exec("DELETE FROM tunnel_latency WHERE tunnel_id = ?", id);
  purgeLatencyKey(deps.db, `t:${id}`);
  await cleanupTunnelDnsPolicyOnDelete(deps.db, id, deps.fetchImpl);
  deps.onDnsPolicyChanged?.();
  deps.db.sql.exec("DELETE FROM tunnel WHERE id = ?", id);

  const chainName = `chains_${id}`;
  const chains = deps.db.listChains("WHERE tunnel_id = ?", id);
  deps.db.sql.exec("DELETE FROM chain_tunnel WHERE tunnel_id = ?", id);
  for (const ct of chains) {
    const svcName = chainServiceName(ct);
    if (ct.chainType === 1) {
      await agentDeleteChains(deps.messenger, ct.nodeId, chainName);
    } else if (ct.chainType === 2) {
      await agentDeleteChains(deps.messenger, ct.nodeId, chainName);
      if (!hasOtherTunnelUsingService(deps.db, ct.nodeId, id, svcName)) {
        await agentDeleteService(deps.messenger, ct.nodeId, [svcName]);
      }
    } else {
      if (!hasOtherTunnelUsingService(deps.db, ct.nodeId, id, svcName)) {
        await agentDeleteService(deps.messenger, ct.nodeId, [svcName]);
      }
    }
  }
}

export async function handleTunnelDelete(
  deps: TunnelRouteDeps,
  body: Record<string, unknown>,
): Promise<R> {
  const id = paramInt(body, "id");
  return deps.withLock(async () => {
    if (!deps.db.getTunnel(id)) return fail("隧道不存在");
    await deleteTunnelInternal(deps, id);
    return ok();
  });
}

export function handleTunnelForUser(db: PanelDB, claims: Claims): R {
  if (claims.roleId === 0) {
    return ok(db.listTunnels("WHERE status = 1"));
  }
  return ok(
    db.listTunnels(
      "WHERE status = 1 AND id IN (SELECT tunnel_id FROM user_tunnel WHERE user_id = ?)",
      claims.userId,
    ),
  );
}

// ---------- 并发诊断（比原 Go 串行探测更快） ----------

export interface DiagResult {
  nodeId: number;
  nodeName: string;
  sourceIp: string;
  targetIp: string;
  targetPort: number;
  description: string;
  success: boolean;
  paused?: boolean;
  message: string;
  averageTime: number;
  packetLoss: number;
  timestamp: number;
  fromChainType: number | null;
  fromInx: number | null;
  toChainType: number | null;
  toInx: number | null;
}

export function tunnelTypeName(t: number): string {
  return t === 1 ? "端口转发" : "隧道转发";
}

export async function tcpPing(
  messenger: AgentMessenger,
  node: NodeRow,
  ip: string,
  port: number,
  desc: string,
): Promise<DiagResult> {
  const res: DiagResult = {
    nodeId: node.id,
    nodeName: node.name,
    sourceIp: node.serverIp,
    targetIp: ip,
    targetPort: port,
    description: desc,
    success: false,
    message: "",
    averageTime: 0,
    packetLoss: 0,
    timestamp: Date.now(),
    fromChainType: null,
    fromInx: null,
    toChainType: null,
    toInx: null,
  };
  // 单次探测 1.5s × 3 次 ≈ 4.7s：兼容尚未升级的旧版串行 Agent（2 个目标总耗时仍 < 10s WS 超时），
  // 避免单个被墙/静默丢包目标把同节点健康目标一起拖成“等待响应超时”
  const r = await messenger.sendMsg(node.id, { ip, port, count: 3, timeout: 1500 }, "TcpPing");
  if (resultOk(r)) {
    if (r.data) {
      const success = r.data.success === true;
      res.success = success;
      if (success) {
        res.message = "TCP连接成功";
        res.averageTime = Number(r.data.averageTime ?? 0) || 0;
        res.packetLoss = Number(r.data.packetLoss ?? 0) || 0;
      } else {
        res.message = typeof r.data.errorMessage === "string" ? r.data.errorMessage : "连接失败";
        res.averageTime = -1;
        res.packetLoss = 100;
      }
    } else {
      res.success = true;
      res.message = "TCP连接成功";
    }
  } else {
    res.message = r.msg;
    res.averageTime = -1;
    res.packetLoss = 100;
  }
  return res;
}

export async function diagnoseChain(
  db: PanelDB,
  messenger: AgentMessenger,
  tunnel: TunnelRow,
  chains: ChainTunnelRow[],
  endpoints: (n: NodeRow, from: number) => Promise<DiagResult[]>,
): Promise<DiagResult[]> {
  const { inNodes, hops, outNodes } = groupChains(chains);
  const pausedMap = loadNodePauseMap(db);
  const nowMs = Date.now();
  const isPaused = (nid: number) => isNodePaused(pausedMap, nid, nowMs);
  const pausedDiag = (
    node: NodeRow,
    targetIp: string,
    targetPort: number,
    fromType: number,
    fromInx: number | null,
    toType: number | null,
    toInx: number | null,
    desc: string,
    reason = "节点已暂停",
  ): DiagResult => ({
    nodeId: node.id,
    nodeName: node.name,
    sourceIp: node.serverIp,
    targetIp,
    targetPort,
    description: desc,
    success: false,
    paused: true,
    message: reason,
    averageTime: -1,
    packetLoss: 0,
    timestamp: nowMs,
    fromChainType: fromType,
    fromInx,
    toChainType: toType,
    toInx,
  });

  if (tunnel.type === 1) {
    const groups = await Promise.all(
      inNodes.map(async (ct) => {
        const n = db.getNode(ct.nodeId);
        if (!n) return [];
        if (isPaused(n.id)) {
          return [pausedDiag(n, n.serverIp, 0, 1, null, null, null, `入口(${n.name})->目标`)];
        }
        if (n.status !== 1) {
          return [
            pausedDiag(
              n,
              n.serverIp,
              0,
              1,
              null,
              null,
              null,
              `入口(${n.name})->目标`,
              "节点已离线（隧道已自动跳过）",
            ),
          ];
        }
        return endpoints(n, 1);
      }),
    );
    return groups.flat();
  }

  const tasks: Promise<DiagResult[]>[] = [];
  const link = (
    from: NodeRow,
    fromType: number,
    fromInx: number | null,
    to: ChainTunnelRow,
    toType: number,
    descPrefix: string,
  ) => {
    const toNode = db.getNode(to.nodeId);
    if (!toNode) return;
    const desc = `${descPrefix}(${toNode.name})`;
    const toInxVal = toType === 2 ? to.inx : null;
    if (isPaused(from.id) || isPaused(toNode.id)) {
      tasks.push(
        Promise.resolve([
          pausedDiag(from, toNode.serverIp, to.port ?? 0, fromType, fromInx, toType, toInxVal, desc),
        ]),
      );
      return;
    }
    if (from.status !== 1 || toNode.status !== 1) {
      tasks.push(
        Promise.resolve([
          pausedDiag(
            from,
            toNode.serverIp,
            to.port ?? 0,
            fromType,
            fromInx,
            toType,
            toInxVal,
            desc,
            "节点已离线（隧道已自动跳过）",
          ),
        ]),
      );
      return;
    }
    tasks.push(
      tcpPing(messenger, from, toNode.serverIp, to.port ?? 0, desc).then((r) => [
        {
          ...r,
          fromChainType: fromType,
          fromInx,
          toChainType: toType,
          toInx: toInxVal,
        },
      ]),
    );
  };

  for (const ct of inNodes) {
    const from = db.getNode(ct.nodeId);
    if (!from) continue;
    if (hops.length > 0) {
      for (const to of hops[0]) link(from, 1, null, to, 2, `入口(${from.name})->第1跳`);
    } else {
      for (const to of outNodes) link(from, 1, null, to, 3, `入口(${from.name})->出口`);
    }
  }
  for (let i = 0; i < hops.length; i++) {
    for (const cur of hops[i]) {
      const from = db.getNode(cur.nodeId);
      if (!from) continue;
      if (i + 1 < hops.length) {
        for (const to of hops[i + 1]) {
          link(from, 2, cur.inx, to, 2, `第${i + 1}跳(${from.name})->第${i + 2}跳`);
        }
      } else {
        for (const to of outNodes) {
          link(from, 2, cur.inx, to, 3, `第${i + 1}跳(${from.name})->出口`);
        }
      }
    }
  }
  for (const ct of outNodes) {
    const n = db.getNode(ct.nodeId);
    if (!n) continue;
    if (isPaused(n.id)) {
      tasks.push(
        Promise.resolve([pausedDiag(n, n.serverIp, ct.port ?? 0, 3, null, null, null, `出口(${n.name})->外网/目标`)]),
      );
    } else if (n.status !== 1) {
      tasks.push(
        Promise.resolve([
          pausedDiag(
            n,
            n.serverIp,
            ct.port ?? 0,
            3,
            null,
            null,
            null,
            `出口(${n.name})->外网/目标`,
            "节点已离线（隧道已自动跳过）",
          ),
        ]),
      );
    } else {
      tasks.push(endpoints(n, 3));
    }
  }
  return (await Promise.all(tasks)).flat();
}

export async function handleTunnelDiagnose(
  deps: TunnelRouteDeps,
  body: Record<string, unknown>,
): Promise<R> {
  const id = paramInt(body, "tunnelId");
  const tunnel = deps.db.getTunnel(id);
  if (!tunnel) return fail("隧道不存在");
  const chains = deps.db.listChains("WHERE tunnel_id = ? ORDER BY id", id);
  if (chains.length === 0) return fail("隧道配置不完整");

  const results = await diagnoseChain(deps.db, deps.messenger, tunnel, chains, async (n, from) => {
    const label = from === 3 ? "出口" : "入口";
    const r = await tcpPing(deps.messenger, n, "www.google.com", 443, `${label}(${n.name})->外网`);
    r.fromChainType = from;
    return [r];
  });
  // 手动诊断时也顺手记录一条延迟样本（隧道转发只汇总内部链路跳点，不含外网 Google 检测）
  recordDiagnoseLatencySample(deps.db, tunnel, results);
  return ok({
    tunnelId: id,
    tunnelName: tunnel.name,
    tunnelType: tunnelTypeName(tunnel.type),
    results,
    timestamp: Date.now(),
  });
}

// ---------- 隧道 24h 延迟与丢包监控（5 分钟分桶聚合，支持 10s–60m 自动探测与手动测速） ----------

function parseFirstRemoteTarget(remoteAddr: string): { host: string; port: number } | null {
  const first = (remoteAddr ?? "").split(",")[0]?.trim() ?? "";
  if (!first) return null;
  if (first.startsWith("[")) {
    const end = first.indexOf("]:");
    if (end <= 1) return null;
    const host = first.slice(1, end);
    const port = parseInt(first.slice(end + 2), 10);
    return host && port > 0 && port <= 65535 ? { host, port } : null;
  }
  const idx = first.lastIndexOf(":");
  if (idx <= 0) return null;
  const host = first.slice(0, idx).trim();
  const port = parseInt(first.slice(idx + 1).trim(), 10);
  return host && port > 0 && port <= 65535 ? { host, port } : null;
}

function recordDiagnoseLatencySample(db: PanelDB, tunnel: TunnelRow, results: DiagResult[]): void {
  const linkResults =
    tunnel.type === 2 ? results.filter((r) => r.toChainType !== null) : results;
  if (linkResults.length === 0) return;

  if (tunnel.type === 2) {
    // 按 (fromChainType, fromInx) 分阶段汇总，多跳延迟累加、丢包组合
    const stageMap = new Map<string, DiagResult[]>();
    for (const r of linkResults) {
      const k = `${r.fromChainType ?? 0}:${r.fromInx ?? 0}`;
      const arr = stageMap.get(k);
      if (arr) arr.push(r);
      else stageMap.set(k, [r]);
    }
    let totalMs = 0;
    let survival = 1;
    for (const stage of stageMap.values()) {
      const activeStage = stage.filter((r) => !r.paused);
      if (activeStage.length === 0) {
        recordLatencySamples(db, [{ key: `t:${tunnel.id}`, ms: -1, loss: 100, ok: false }]);
        return;
      }
      const okLinks = activeStage.filter((r) => r.success && r.averageTime >= 0);
      if (okLinks.length === 0) {
        recordLatencySamples(db, [{ key: `t:${tunnel.id}`, ms: -1, loss: 100, ok: false }]);
        return;
      }
      totalMs += okLinks.reduce((s, r) => s + r.averageTime, 0) / okLinks.length;
      const stageLoss =
        activeStage.reduce((s, r) => s + (r.success ? clampLoss(r.packetLoss) : 100), 0) /
        activeStage.length;
      survival *= 1 - clampLoss(stageLoss) / 100;
    }
    recordLatencySamples(db, [
      { key: `t:${tunnel.id}`, ms: totalMs, loss: (1 - survival) * 100, ok: true },
    ]);
    return;
  }

  const activeLinks = linkResults.filter((r) => !r.paused);
  if (activeLinks.length === 0) {
    recordLatencySamples(db, [{ key: `t:${tunnel.id}`, ms: -1, loss: 100, ok: false }]);
    return;
  }
  const okLinks = activeLinks.filter((r) => r.success && r.averageTime >= 0);
  if (okLinks.length === 0) {
    recordLatencySamples(db, [{ key: `t:${tunnel.id}`, ms: -1, loss: 100, ok: false }]);
    return;
  }
  const avgMs = okLinks.reduce((s, r) => s + r.averageTime, 0) / okLinks.length;
  const avgLoss =
    activeLinks.reduce((s, r) => s + (r.success ? clampLoss(r.packetLoss) : 100), 0) /
    activeLinks.length;
  recordLatencySamples(db, [{ key: `t:${tunnel.id}`, ms: avgMs, loss: avgLoss, ok: true }]);
}

export interface QuickPingResult {
  ok: boolean;
  ms: number;
  loss: number;
}

export async function quickTcpPing(
  messenger: AgentMessenger,
  nodeId: number,
  ip: string,
  port: number,
  fastMode = false,
): Promise<QuickPingResult> {
  if (!messenger.nodeOnline(nodeId)) {
    return { ok: false, ms: -1, loss: 100 };
  }
  const r = await messenger.sendMsg(
    nodeId,
    { ip, port, count: fastMode ? 1 : 3, timeout: 1500 },
    "TcpPing",
  );
  if (!resultOk(r) || !r.data) {
    return { ok: false, ms: -1, loss: 100 };
  }
  if (r.data.success !== true) {
    return { ok: false, ms: -1, loss: 100 };
  }
  const ms = Number(r.data.averageTime ?? 0);
  const loss = clampLoss(Number(r.data.packetLoss ?? 0));
  return { ok: Number.isFinite(ms) && ms >= 0, ms: Number.isFinite(ms) ? ms : 0, loss };
}

function cachedPing(
  messenger: AgentMessenger,
  nodeId: number,
  ip: string,
  port: number,
  fastMode: boolean,
  pingCache?: Map<string, Promise<QuickPingResult>>,
): Promise<QuickPingResult> {
  if (!pingCache) return quickTcpPing(messenger, nodeId, ip, port, fastMode);
  const key = `${nodeId}|${ip}|${port}`;
  let p = pingCache.get(key);
  if (!p) {
    p = quickTcpPing(messenger, nodeId, ip, port, fastMode);
    pingCache.set(key, p);
  }
  return p;
}

export async function probeTunnelLatencySample(
  db: PanelDB,
  messenger: AgentMessenger,
  tunnel: TunnelRow,
  fastMode = false,
  pingCache?: Map<string, Promise<QuickPingResult>>,
): Promise<LatencySampleInput | null> {
  const chains = db.listChains("WHERE tunnel_id = ? ORDER BY id", tunnel.id);
  if (chains.length === 0) return null;
  const { inNodes, hops, outNodes } = groupChains(chains);
  if (inNodes.length === 0) return null;

  const pausedMap = loadNodePauseMap(db);
  const nowMs = Date.now();

  if (tunnel.type === 2) {
    const rawStages: ChainTunnelRow[][] = [inNodes, ...hops, outNodes].filter((s) => s.length > 0);
    if (rawStages.length < 2) return null;
    const stages: ChainTunnelRow[][] = [];
    for (const s of rawStages) {
      const nonPaused = s.filter((ct) => !isNodePaused(pausedMap, ct.nodeId, nowMs));
      if (nonPaused.length === 0) {
        return { key: `t:${tunnel.id}`, ms: -1, loss: 100, ok: false };
      }
      // 仅对在线节点测速（离线节点已自动跳过，避免拖红健康隧道曲线）；若全离线则回退报错
      const online = nonPaused.filter((ct) => db.getNode(ct.nodeId)?.status === 1);
      stages.push(online.length > 0 ? online : nonPaused);
    }

    const stagePairs: Array<Array<{ fromNodeId: number; targetIp: string; targetPort: number }>> = [];
    for (let i = 0; i < stages.length - 1; i++) {
      const pairs: Array<{ fromNodeId: number; targetIp: string; targetPort: number }> = [];
      for (const fromCt of stages[i]) {
        for (const toCt of stages[i + 1]) {
          const toNode = db.getNode(toCt.nodeId);
          if (!toNode || !toCt.port) continue;
          pairs.push({ fromNodeId: fromCt.nodeId, targetIp: toNode.serverIp, targetPort: toCt.port });
        }
      }
      if (pairs.length === 0) {
        return { key: `t:${tunnel.id}`, ms: -1, loss: 100, ok: false };
      }
      stagePairs.push(pairs);
    }

    const stageResults = await Promise.all(
      stagePairs.map((pairs) =>
        Promise.all(
          pairs.map((p) => cachedPing(messenger, p.fromNodeId, p.targetIp, p.targetPort, fastMode, pingCache)),
        ),
      ),
    );

    let totalMs = 0;
    let survival = 1;
    for (const resList of stageResults) {
      const okList = resList.filter((r) => r.ok);
      if (okList.length === 0) {
        return { key: `t:${tunnel.id}`, ms: -1, loss: 100, ok: false };
      }
      totalMs += okList.reduce((s, r) => s + r.ms, 0) / okList.length;
      const stageLoss = resList.reduce((s, r) => s + r.loss, 0) / resList.length;
      survival *= 1 - clampLoss(stageLoss) / 100;
    }
    return { key: `t:${tunnel.id}`, ms: totalMs, loss: (1 - survival) * 100, ok: true };
  }

  // 端口转发（type=1）：优先探测该隧道下首个启用转发的真实目标地址，无转发时使用 223.5.5.5:443 基线
  const nonPausedInNodes = inNodes.filter((ct) => !isNodePaused(pausedMap, ct.nodeId, nowMs));
  if (nonPausedInNodes.length === 0) {
    return { key: `t:${tunnel.id}`, ms: -1, loss: 100, ok: false };
  }
  const onlineInNodes = nonPausedInNodes.filter((ct) => db.getNode(ct.nodeId)?.status === 1);
  const activeInNodes = onlineInNodes.length > 0 ? onlineInNodes : nonPausedInNodes;
  const fwds = db.listForwards("WHERE tunnel_id = ? ORDER BY status DESC, id ASC LIMIT 5", tunnel.id);
  let target: { host: string; port: number } | null = null;
  for (const f of fwds) {
    target = parseFirstRemoteTarget(f.remoteAddr);
    if (target) break;
  }
  if (!target) {
    target = { host: "223.5.5.5", port: 443 };
  }
  const results = await Promise.all(
    activeInNodes.map((ct) => cachedPing(messenger, ct.nodeId, target!.host, target!.port, fastMode, pingCache)),
  );
  const okList = results.filter((r) => r.ok);
  if (okList.length === 0) {
    return { key: `t:${tunnel.id}`, ms: -1, loss: 100, ok: false };
  }
  const avgMs = okList.reduce((s, r) => s + r.ms, 0) / okList.length;
  const avgLoss = results.reduce((s, r) => s + r.loss, 0) / results.length;
  return { key: `t:${tunnel.id}`, ms: avgMs, loss: avgLoss, ok: true };
}

export async function collectAllTunnelsLatencySamples(
  db: PanelDB,
  messenger: AgentMessenger,
  fastMode = false,
  pingCache?: Map<string, Promise<QuickPingResult>>,
): Promise<LatencySampleInput[]> {
  const tunnels = db.listTunnels("WHERE status = 1 ORDER BY id ASC");
  if (tunnels.length === 0) return [];
  const res = await Promise.all(
    tunnels.map((t) => probeTunnelLatencySample(db, messenger, t, fastMode, pingCache)),
  );
  return res.filter((x): x is LatencySampleInput => x !== null);
}

export function buildLatencyHistoryMap(
  db: PanelDB,
  hours = 24,
  tunnelId?: number,
  claims?: Claims,
): Record<string, LatencySummary> {
  let allowedIds: Set<number> | null = null;
  if (tunnelId === undefined && claims && claims.roleId !== 0) {
    const rows = db.sql
      .exec<{ tunnel_id: number }>("SELECT tunnel_id FROM user_tunnel WHERE user_id = ?", claims.userId)
      .toArray();
    allowedIds = new Set(rows.map((r) => Number(r.tunnel_id)));
  }
  return buildBucketLatencyHistory(db, "t", hours, allowedIds, tunnelId);
}

export function handleTunnelLatencyHistory(
  db: PanelDB,
  claims: Claims,
  body: Record<string, unknown>,
): R {
  const h = parseNum(body.hours);
  const hours = h.valid ? numInt(h) : 24;
  return ok(buildLatencyHistoryMap(db, hours, undefined, claims));
}

export async function handleTunnelProbeNow(
  db: PanelDB,
  messenger: AgentMessenger,
  claims: Claims,
  body: Record<string, unknown>,
): Promise<R> {
  const tidNum = parseNum(body.tunnelId);
  if (tidNum.valid && numInt(tidNum) > 0) {
    const tid = numInt(tidNum);
    if (claims.roleId !== 0 && !db.getUserTunnel(claims.userId, tid)) {
      return fail("隧道不存在");
    }
    const t = db.getTunnel(tid);
    if (!t) return fail("隧道不存在");
    const sample = await probeTunnelLatencySample(db, messenger, t, false);
    if (sample) recordLatencySamples(db, [sample]);
    return ok(buildLatencyHistoryMap(db, 24, tid, claims));
  }
  if (claims.roleId !== 0) {
    return failCode(403, "权限不足，仅管理员可操作");
  }
  const samples = await collectAllTunnelsLatencySamples(db, messenger, false);
  if (samples.length > 0) recordLatencySamples(db, samples);
  return ok(buildLatencyHistoryMap(db, 24, undefined, claims));
}

// ---------- 用户隧道权限 ----------

export function handleUserTunnelAssign(db: PanelDB, body: Record<string, unknown>): R {
  const userId = parseNum(body.userId);
  const tunnelId = parseNum(body.tunnelId);
  const flow = parseNum(body.flow);
  const num = parseNum(body.num);
  const flowResetTime = parseNum(body.flowResetTime);
  const expTime = parseNum(body.expTime);
  const speedId = parseNum(body.speedId);

  notNull(userId, "用户ID不能为空");
  notNull(tunnelId, "隧道ID不能为空");
  notNull(flow, "流量限制不能为空");
  minVal(flow, 0, "流量限制不能小于0");
  notNull(num, "转发数量不能为空");
  minVal(num, 0, "转发数量不能小于0");
  notNull(flowResetTime, "流量重置时间不能为空");
  notNull(expTime, "到期时间不能为空");

  if (
    db.countOf(
      "SELECT COUNT(*) FROM user_tunnel WHERE user_id = ? AND tunnel_id = ?",
      numInt(userId),
      numInt(tunnelId),
    ) > 0
  ) {
    return fail("该用户已拥有此隧道权限");
  }
  db.sql.exec(
    `INSERT INTO user_tunnel (user_id, tunnel_id, speed_id, num, flow, in_flow, out_flow, flow_reset_time, exp_time, status)
     VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, 1)`,
    numInt(userId),
    numInt(tunnelId),
    numPtr(speedId),
    numInt(num),
    numInt(flow),
    numInt(flowResetTime),
    numInt(expTime),
  );
  return ok();
}

export function handleUserTunnelList(db: PanelDB, body: Record<string, unknown>): R {
  const userId = parseNum(body.userId);
  if (!userId.valid) throwValid("不能为null");
  const uid = numInt(userId);
  const userObj = db.getUser(uid);
  const speedRules = db.listTunnelSpeedRules("WHERE user_id = ?", uid);
  const nowMs = Date.now();
  const rows = db.sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT ut.id, ut.user_id, ut.tunnel_id, ut.flow, ut.in_flow, ut.out_flow, ut.num,
              ut.flow_reset_time, ut.exp_time, ut.speed_id, ut.status,
              t.name AS tunnel_name, t.flow AS tunnel_flow
       FROM user_tunnel ut
       LEFT JOIN tunnel t ON ut.tunnel_id = t.id
       WHERE ut.user_id = ? ORDER BY ut.id`,
      uid,
    )
    .toArray();
  const list = rows.map((r) => {
    const tid = Number(r.tunnel_id);
    const eff = resolveEffectiveSpeedLimit(uid, userObj, tid, speedRules, nowMs);
    return {
      id: r.id,
      userId: r.user_id,
      tunnelId: tid,
      flow: r.flow,
      num: r.num,
      flowResetTime: r.flow_reset_time,
      expTime: r.exp_time,
      speedId: r.speed_id ?? null,
      speedLimitName: eff
        ? `${eff.speedMbps} Mbps (${eff.source === "user" ? "全局上限" : "隧道限速"})`
        : null,
      speed: eff ? eff.speedMbps : null,
      tunnelName: r.tunnel_name ?? null,
      tunnelFlow: r.tunnel_flow ?? null,
      inFlow: r.in_flow,
      outFlow: r.out_flow,
      status: r.status,
    };
  });
  return ok(list);
}

export async function handleUserTunnelRemove(
  deps: TunnelRouteDeps,
  body: Record<string, unknown>,
): Promise<R> {
  const id = paramInt(body, "id");
  return deps.withLock(async () => {
    const ut = deps.db.getUserTunnelById(id);
    if (!ut) return fail("未找到对应的用户隧道权限记录");
    for (const f of deps.db.listForwards(
      "WHERE user_id = ? AND tunnel_id = ?",
      ut.userId,
      ut.tunnelId,
    )) {
      await deps.deleteForwardInternal(f);
    }
    deps.db.sql.exec("DELETE FROM user_tunnel WHERE id = ?", id);
    return ok();
  });
}

export async function handleUserTunnelUpdate(
  deps: TunnelRouteDeps,
  body: Record<string, unknown>,
): Promise<R> {
  const id = parseNum(body.id);
  const flow = parseNum(body.flow);
  const num = parseNum(body.num);
  const flowResetTime = parseNum(body.flowResetTime);
  const expTime = parseNum(body.expTime);
  const status = parseNum(body.status);
  const speedId = parseNum(body.speedId);

  notNull(id, "用户隧道权限ID不能为空");
  notNull(flow, "流量限制不能为空");
  minVal(flow, 0, "流量限制不能小于0");
  notNull(num, "转发数量不能为空");
  minVal(num, 0, "转发数量不能小于0");
  notNull(flowResetTime, "流量重置时间不能为空");
  notNull(expTime, "到期时间不能为空");
  notNull(status, "状态必选");

  const ut = deps.db.getUserTunnelById(numInt(id));
  if (!ut) return fail("隧道不存在");
  const newSpeed = numPtr(speedId);

  deps.db.sql.exec(
    "UPDATE user_tunnel SET flow = ?, num = ?, flow_reset_time = ?, exp_time = ?, status = ?, speed_id = ? WHERE id = ?",
    numInt(flow),
    numInt(num),
    numInt(flowResetTime),
    numInt(expTime),
    numInt(status),
    newSpeed,
    ut.id,
  );
  return ok();
}

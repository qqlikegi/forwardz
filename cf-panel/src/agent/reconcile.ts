import {
  type ChainTunnelRow,
  groupChains,
  type NodeRow,
  type PanelDB,
  resolveEffectiveSpeedLimit,
  serviceName,
  type TunnelRow,
  type UserRow,
  type UserTunnelRow,
} from "../db/queries";
import {
  type AgentMessenger,
  type AgentResult,
  chainData,
  chainRetries,
  chainServiceData,
  forwardServicesData,
  limiterData,
  okIf,
  resultOk,
  speedToLimitRate,
} from "./commands";
import { isNodePaused, loadNodePauseMap } from "./node-pause";

export interface NodeState {
  limiters: Map<string, Record<string, unknown>>;
  chains: Map<string, Record<string, unknown>>;
  services: Map<string, Record<string, unknown>>;
  paused: Map<string, boolean>;
}

export function newNodeState(): NodeState {
  return {
    limiters: new Map(),
    chains: new Map(),
    services: new Map(),
    paused: new Map(),
  };
}

export interface DesiredStateOverrides {
  forceOnlineIds?: ReadonlySet<number>;
  forceOfflineIds?: ReadonlySet<number>;
}

export function desiredStates(
  db: PanelDB,
  nodeIds: number[] | null,
  forcePausedIds?: ReadonlySet<number>,
  speedNowMs = Date.now(),
  availabilityOverrides?: DesiredStateOverrides,
): Map<number, NodeState> {
  const nodes = new Map<number, NodeRow>();
  for (const n of db.listNodes()) {
    nodes.set(n.id, n);
  }
  const states = new Map<number, NodeState>();
  if (nodeIds === null) {
    for (const id of nodes.keys()) {
      states.set(id, newNodeState());
    }
  } else {
    for (const id of nodeIds) {
      states.set(id, newNodeState());
    }
  }

  const tunnels = new Map<number, TunnelRow>();
  for (const t of db.listTunnels()) {
    tunnels.set(t.id, t);
  }

  const chainsByTunnel = new Map<number, ChainTunnelRow[]>();
  for (const ct of db.listChains("ORDER BY id")) {
    const arr = chainsByTunnel.get(ct.tunnelId) ?? [];
    arr.push(ct);
    chainsByTunnel.set(ct.tunnelId, arr);
  }

  const allExist = (list: ChainTunnelRow[]): boolean =>
    list.length > 0 && list.every((ct) => nodes.has(ct.nodeId));

  const pausedMap = loadNodePauseMap(db);
  const nowMs = Date.now();
  const nodeIsPaused = (nid: number): boolean =>
    (forcePausedIds?.has(nid) ?? false) || isNodePaused(pausedMap, nid, nowMs);
  const nodeIsOffline = (nid: number): boolean => {
    if (availabilityOverrides?.forceOfflineIds?.has(nid)) return true;
    if (availabilityOverrides?.forceOnlineIds?.has(nid)) return false;
    return (nodes.get(nid)?.status ?? 0) !== 1;
  };
  // 路由优选顺序：
  // 1. 既未被手动/流量暂停又在线的节点（意外离线节点自动在隧道中跳过）；
  // 2. 若本阶段非暂停节点全部暂时离线，仍排除手动/流量暂停节点（绝不把流量误导到配额暂停节点，也不锁死入口转发）；
  // 3. 若本阶段全部被手动/流量暂停，由 tunnelBlockedByPause 级联暂停入口转发。
  const activeNext = (list: ChainTunnelRow[]): ChainTunnelRow[] => {
    const onlineActive = list.filter((ct) => !nodeIsPaused(ct.nodeId) && !nodeIsOffline(ct.nodeId));
    if (onlineActive.length > 0) return onlineActive;
    const nonPaused = list.filter((ct) => !nodeIsPaused(ct.nodeId));
    return nonPaused.length > 0 ? nonPaused : list;
  };

  // 1. 隧道转发链 & 监听服务
  const entryRetriesByTunnel = new Map<number, number>();
  // 若隧道转发的任一下游阶段（任一中间跳 / 出口）所有节点均已暂停，则无可用下游路径，由入口转发同步跟随暂停；
  // 被暂停的节点本身不做任何改动（保持正常监听状态），关机/离线也能完整生效，恢复时入口直接切回即可。
  const tunnelBlockedByPause = new Set<number>();
  for (const [tid, chains] of chainsByTunnel.entries()) {
    const t = tunnels.get(tid);
    if (!t || t.type !== 2) continue;
    const { inNodes, hops, outNodes } = groupChains(chains);
    if (!allExist(outNodes)) continue;
    const downstreamStages = [...hops, outNodes].filter((s) => s.length > 0);
    if (downstreamStages.some((s) => s.every((ct) => nodeIsPaused(ct.nodeId)))) {
      tunnelBlockedByPause.add(tid);
    }
    const nextOf = (i: number): ChainTunnelRow[] =>
      i + 1 < hops.length ? hops[i + 1] : outNodes;

    const firstRawNext = nextOf(-1);
    const firstNext = activeNext(firstRawNext);
    // retries 按配置总节点数计算，避免暂停/恢复单个下游节点时引发入口端口不必要的 UpdateService 重启
    entryRetriesByTunnel.set(tid, chainRetries(firstRawNext.length));

    for (const ct of inNodes) {
      const s = states.get(ct.nodeId);
      if (s && nodes.has(ct.nodeId) && allExist(firstNext)) {
        const d = chainData(ct.nodeId, firstNext, nodes);
        s.chains.set(String(d.name), d);
      }
    }
    for (let i = 0; i < hops.length; i++) {
      for (const ct of hops[i]) {
        const s = states.get(ct.nodeId);
        if (!s || !nodes.has(ct.nodeId)) continue;
        const rawNext = nextOf(i);
        const next = activeNext(rawNext);
        if (allExist(next)) {
          const d = chainData(ct.nodeId, next, nodes);
          s.chains.set(String(d.name), d);
        }
        const svc = chainServiceData(ct.nodeId, ct, nodes, chainRetries(rawNext.length));
        const svcName = String(svc.name);
        s.services.set(svcName, svc);
      }
    }
    for (const ct of outNodes) {
      const s = states.get(ct.nodeId);
      if (s) {
        const svc = chainServiceData(ct.nodeId, ct, nodes);
        const svcName = String(svc.name);
        s.services.set(svcName, svc);
      }
    }
  }

  // 2. 转发服务与按 (用户全局上限 + 隧道用户限速) 计算的最终生效限速器
  const users = new Map<number, UserRow>();
  for (const u of db.listUsers()) {
    users.set(u.id, u);
  }
  const speedRules = db.listTunnelSpeedRules();
  const utByKey = new Map<string, UserTunnelRow>();
  for (const ut of db.listUserTunnels()) {
    utByKey.set(`${ut.userId}:${ut.tunnelId}`, ut);
  }
  const portsByForward = new Map<number, Map<number, number>>();
  for (const fp of db.listForwardPorts()) {
    let m = portsByForward.get(fp.forwardId);
    if (!m) {
      m = new Map();
      portsByForward.set(fp.forwardId, m);
    }
    m.set(fp.nodeId, fp.port);
  }

  for (const f of db.listForwards()) {
    const t = tunnels.get(f.tunnelId);
    if (!t) continue;
    const ut = utByKey.get(`${f.userId}:${f.tunnelId}`) ?? null;
    const eff = resolveEffectiveSpeedLimit(
      f.userId,
      users.get(f.userId) ?? null,
      f.tunnelId,
      speedRules,
      speedNowMs,
    );
    const limiter = eff ? eff.limiterName : null;
    const name = serviceName(f.id, f.userId, ut);
    const retries = t.type === 2 ? (entryRetriesByTunnel.get(f.tunnelId) ?? 0) : 0;
    const chains = chainsByTunnel.get(f.tunnelId) ?? [];
    for (const ct of chains) {
      if (ct.chainType !== 1) continue;
      const s = states.get(ct.nodeId);
      const node = nodes.get(ct.nodeId);
      const port = portsByForward.get(f.id)?.get(ct.nodeId);
      if (!s || !node || port === undefined) continue;
      if (eff) {
        const d = limiterData(eff.limiterName, speedToLimitRate(eff.speedMbps));
        s.limiters.set(String(d.name), d);
      }
      const tunnelPaused = tunnelBlockedByPause.has(f.tunnelId);
      for (const svc of forwardServicesData(name, limiter, node, f, port, t, retries)) {
        const n = String(svc.name);
        s.services.set(n, svc);
        s.paused.set(n, f.status === 0 || tunnelPaused);
      }
    }
  }

  return states;
}

export function stateFromReport(rawText: string): NodeState {
  const parsed = JSON.parse(rawText) as {
    limiters?: Record<string, unknown>[];
    chains?: Record<string, unknown>[];
    services?: Record<string, unknown>[];
  };
  const s = newNodeState();
  for (const m of parsed.limiters ?? []) {
    if (m && typeof m === "object") s.limiters.set(strVal(m.name), m);
  }
  for (const m of parsed.chains ?? []) {
    if (m && typeof m === "object") s.chains.set(strVal(m.name), m);
  }
  for (const m of parsed.services ?? []) {
    if (!m || typeof m !== "object") continue;
    const n = strVal(m.name);
    s.services.set(n, m);
    const md = m.metadata;
    const st = m.status;
    const runtimeState =
      st && typeof st === "object"
        ? strVal((st as Record<string, unknown>).state).toLowerCase()
        : "";
    // 若 metadata.paused=true 但运行时 status.state 仍为 ready/running（如旧版 Agent 重启升级后复活监听），
    // 必须按未暂停处理，让对账立即重新下发 PauseService 关掉端口。
    const actuallyRunning = runtimeState === "ready" || runtimeState === "running";
    if (md && typeof md === "object" && (md as Record<string, unknown>).paused === true && !actuallyRunning) {
      s.paused.set(n, true);
    }
  }
  return s;
}

function strVal(v: unknown): string {
  if (v === null || v === undefined) return "";
  return typeof v === "string" ? v : String(v);
}

function intStr(v: unknown): string {
  if (v === null || v === undefined || v === "") return "0";
  const n = Number(v);
  return Number.isFinite(n) ? String(Math.trunc(n)) : strVal(v);
}

function subObj(m: Record<string, unknown>, key: string): Record<string, unknown> {
  const v = m[key];
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function objList(m: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const arr = m[key];
  if (!Array.isArray(arr)) return [];
  return arr.filter((v): v is Record<string, unknown> => !!v && typeof v === "object");
}

function serviceFP(m: Record<string, unknown>): string {
  const fwd = subObj(m, "forwarder");
  const handler = subObj(m, "handler");
  const listener = subObj(m, "listener");
  const listenerMeta = subObj(listener, "metadata");
  const meta = subObj(m, "metadata");
  const targets = objList(fwd, "nodes").map((n) => strVal(n.addr));
  return [
    strVal(m.addr),
    strVal(m.limiter),
    strVal(handler.type),
    strVal(handler.chain),
    intStr(handler.retries),
    strVal(listener.type),
    strVal(listenerMeta["mux.keepaliveTimeout"]),
    strVal(listenerMeta.password),
    targets.join(","),
    strVal(subObj(fwd, "selector").strategy),
    strVal(meta.interface),
    strVal(meta.dialTimeout),
  ].join("|");
}

function chainFP(m: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const hop of objList(m, "hops")) {
    const sel = subObj(hop, "selector");
    parts.push(
      `hop:${strVal(sel.strategy)}:${intStr(sel.failTimeout)}:${strVal(hop.interface)}`,
    );
    for (const n of objList(hop, "nodes")) {
      const dialer = subObj(n, "dialer");
      const dMeta = subObj(dialer, "metadata");
      parts.push(
        `${strVal(n.addr)}:${strVal(dialer.type)}:${strVal(dMeta.handshakeTimeout)}:${strVal(dMeta["mux.keepaliveTimeout"])}:${strVal(dMeta.password)}:${strVal(subObj(n, "connector").type)}`,
      );
    }
  }
  return parts.join("|");
}

function limiterFP(m: Record<string, unknown>): string {
  const arr = m.limits;
  if (!Array.isArray(arr)) return "";
  return arr.map(strVal).join(",");
}

const PANEL_SERVICE_RE = /^(\d+_\d+_\d+_(tcp|udp)|\d+_tls|shared_443_[a-z0-9]+_tls)$/;
const PANEL_CHAIN_RE = /^chains_\d+$/;
const PANEL_LIMITER_RE = /^(\d+|u_\d+(_t_\d+)?)$/;

function sortedKeys<V>(m: Map<string, V>): string[] {
  return Array.from(m.keys()).sort();
}

type DiffNote = (action: string, name: string, r: AgentResult) => boolean;

async function syncLimiters(
  messenger: AgentMessenger,
  nodeId: number,
  have: NodeState,
  want: NodeState,
  note: DiffNote,
  touched?: Set<string>,
): Promise<void> {
  for (const name of sortedKeys(want.limiters)) {
    const d = want.limiters.get(name)!;
    const old = have.limiters.get(name);
    if (!old) {
      note("创建限速器", name, okIf(await messenger.sendMsg(nodeId, d, "AddLimiters"), "exists"));
      touched?.add(name);
    } else if (limiterFP(old) !== limiterFP(d)) {
      let r = await messenger.sendMsg(nodeId, { limiter: name, data: d }, "UpdateLimiters");
      if (r.msg.includes("not found")) {
        r = okIf(await messenger.sendMsg(nodeId, d, "AddLimiters"), "exists");
      }
      note("更新限速器", name, r);
      touched?.add(name);
    }
  }
}

async function syncChains(
  messenger: AgentMessenger,
  nodeId: number,
  have: NodeState,
  want: NodeState,
  mode: "add" | "update" | "all",
  note: DiffNote,
  touched?: Set<string>,
): Promise<void> {
  for (const name of sortedKeys(want.chains)) {
    const d = want.chains.get(name)!;
    const old = have.chains.get(name);
    if (!old) {
      if (mode === "update") continue;
      note("创建转发链", name, okIf(await messenger.sendMsg(nodeId, d, "AddChains"), "exists"));
      touched?.add(name);
    } else if (chainFP(old) !== chainFP(d)) {
      if (mode === "add") continue;
      let r = await messenger.sendMsg(nodeId, { chain: name, data: d }, "UpdateChains");
      if (r.msg.includes("not found")) {
        r = okIf(await messenger.sendMsg(nodeId, d, "AddChains"), "exists");
      }
      note("更新转发链", name, r);
      touched?.add(name);
    }
  }
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const width = Math.max(1, Math.min(limit, items.length));
  let idx = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (idx < items.length) {
        const cur = idx++;
        await fn(items[cur]);
      }
    }),
  );
}

async function syncServices(
  messenger: AgentMessenger,
  nodeId: number,
  have: NodeState,
  want: NodeState,
  kind: "tls" | "forward" | "all",
  note: DiffNote,
  pauseMode: "all" | "resume-only" | "pause-only" = "all",
  restarted?: Set<string>,
  touched?: Set<string>,
): Promise<void> {
  const toPause: string[] = [];
  const toResume: string[] = [];
  for (const name of sortedKeys(want.services)) {
    const isTls = name.endsWith("_tls");
    if (kind === "tls" && !isTls) continue;
    if (kind === "forward" && isTls) continue;
    const d = want.services.get(name)!;
    const old = have.services.get(name);
    let pushed = false;
    if (pauseMode !== "pause-only") {
      if (!old) {
        touched?.add(name);
        if (
          !note("创建服务", name, okIf(await messenger.sendMsg(nodeId, [d], "AddService"), "exists"))
        ) {
          continue;
        }
        pushed = true;
      } else if (serviceFP(old) !== serviceFP(d)) {
        touched?.add(name);
        let r = await messenger.sendMsg(nodeId, [d], "UpdateService");
        if (r.msg.includes("not found")) {
          r = okIf(await messenger.sendMsg(nodeId, [d], "AddService"), "exists");
        }
        if (!note("更新服务", name, r)) continue;
        pushed = true;
      }
      if (pushed && restarted) {
        restarted.add(name);
      }
    }
    const running = pushed || (restarted?.has(name) ?? false) || !have.paused.get(name);
    const wantPaused = !!want.paused.get(name);
    if (wantPaused && running && pauseMode !== "resume-only") {
      touched?.add(name);
      toPause.push(name);
    } else if (!wantPaused && !running && pauseMode !== "pause-only") {
      touched?.add(name);
      toResume.push(name);
    }
  }
  if (toPause.length > 0) {
    note("暂停服务", toPause.join(","), await messenger.sendMsg(nodeId, { services: toPause }, "PauseService"));
  }
  if (toResume.length > 0) {
    note("恢复服务", toResume.join(","), await messenger.sendMsg(nodeId, { services: toResume }, "ResumeService"));
  }
}

async function deleteExtras(
  messenger: AgentMessenger,
  nodeId: number,
  have: NodeState,
  want: NodeState,
  note: DiffNote,
): Promise<void> {
  const extraSvc: string[] = [];
  for (const name of sortedKeys(have.services)) {
    if (!want.services.has(name) && PANEL_SERVICE_RE.test(name)) {
      extraSvc.push(name);
    }
  }
  if (extraSvc.length > 0) {
    note(
      "删除服务",
      extraSvc.join(","),
      okIf(await messenger.sendMsg(nodeId, { services: extraSvc }, "DeleteService"), "not found"),
    );
  }
  for (const name of sortedKeys(have.chains)) {
    if (!want.chains.has(name) && PANEL_CHAIN_RE.test(name)) {
      note(
        "删除转发链",
        name,
        okIf(await messenger.sendMsg(nodeId, { chain: name }, "DeleteChains"), "not found"),
      );
    }
  }
  for (const name of sortedKeys(have.limiters)) {
    if (!want.limiters.has(name) && PANEL_LIMITER_RE.test(name)) {
      note(
        "删除限速器",
        name,
        okIf(await messenger.sendMsg(nodeId, { limiter: name }, "DeleteLimiters"), "not found"),
      );
    }
  }
}

export async function applyDiff(
  messenger: AgentMessenger,
  nodeId: number,
  have: NodeState,
  want: NodeState,
): Promise<string[]> {
  const errs: string[] = [];
  let changed = 0;
  const note: DiffNote = (action, name, r) => {
    changed++;
    if (resultOk(r)) return true;
    errs.push(`${action} ${name}: ${r.msg}`);
    return false;
  };

  await syncLimiters(messenger, nodeId, have, want, note);
  await syncChains(messenger, nodeId, have, want, "all", note);
  await syncServices(messenger, nodeId, have, want, "all", note);
  await deleteExtras(messenger, nodeId, have, want, note);

  if (changed > 0) {
    console.log(
      JSON.stringify({
        event: "reconcile",
        nodeId,
        changed,
        failed: errs.length,
      }),
    );
  }
  return errs;
}

export interface PushTouched {
  limiters: Map<number, Set<string>>;
  chains: Map<number, Set<string>>;
  services: Map<number, Set<string>>;
}

export function newPushTouched(): PushTouched {
  return {
    limiters: new Map(),
    chains: new Map(),
    services: new Map(),
  };
}

function getOrInitSet(m: Map<number, Set<string>> | undefined, nodeId: number): Set<string> | undefined {
  if (!m) return undefined;
  let s = m.get(nodeId);
  if (!s) {
    s = new Set();
    m.set(nodeId, s);
  }
  return s;
}

/**
 * 多节点安全三阶段下发：
 * 1. 先在所有在线节点创建/更新限速器、新增转发链与 *_tls 隧道监听服务（确保新加入的出口/中转端口先就绪）；
 * 2. 再更新已有转发链（切换路由指向已就绪的新节点）并同步入口转发服务；
 * 3. 最后清理废弃的服务 / 转发链 / 限速器，避免切换瞬间出现“先切路由后开端口”导致的误杀拉黑。
 */
export const SYNC_DIRTY_NODES_KEY = "sync_dirty_nodes";

export function loadDirtySyncNodes(db: PanelDB): Set<number> {
  const raw = db.getSetting(SYNC_DIRTY_NODES_KEY).trim();
  const out = new Set<number>();
  if (!raw) return out;
  try {
    const arr = JSON.parse(raw) as unknown;
    if (Array.isArray(arr)) {
      for (const v of arr) {
        const id = Number(v);
        if (Number.isInteger(id) && id > 0) out.add(id);
      }
    }
  } catch {
    // 忽略损坏数据
  }
  return out;
}

function saveDirtySyncNodes(db: PanelDB, set: Set<number>): void {
  const list = Array.from(set).sort((a, b) => a - b);
  db.setSetting(SYNC_DIRTY_NODES_KEY, JSON.stringify(list));
}

export function markNodesSyncDirty(db: PanelDB, nodeIds: Iterable<number>): void {
  const set = loadDirtySyncNodes(db);
  let changed = false;
  for (const id of nodeIds) {
    if (Number.isInteger(id) && id > 0 && !set.has(id)) {
      set.add(id);
      changed = true;
    }
  }
  if (changed) saveDirtySyncNodes(db, set);
}

export function clearNodesSyncDirty(db: PanelDB, nodeIds: Iterable<number>): void {
  const set = loadDirtySyncNodes(db);
  if (set.size === 0) return;
  let changed = false;
  for (const id of nodeIds) {
    if (set.delete(id)) changed = true;
  }
  if (changed) saveDirtySyncNodes(db, set);
}

export async function pushChanges(
  messenger: AgentMessenger,
  before: Map<number, NodeState>,
  after: Map<number, NodeState>,
  touched?: PushTouched,
  failedNodeIds?: Set<number>,
  skipNodeIds?: ReadonlySet<number>,
): Promise<string[]> {
  const errs: string[] = [];
  const onlineIds = Array.from(after.keys())
    .sort((a, b) => a - b)
    .filter((id) => !skipNodeIds?.has(id) && messenger.nodeOnline(id));

  const nodeNote = (id: number): DiffNote => (action, name, r) => {
    if (resultOk(r)) return true;
    failedNodeIds?.add(id);
    errs.push(`节点${id} ${action} ${name}: ${r.msg}`);
    return false;
  };

  const restartedTls = new Map<number, Set<string>>();

  // Phase 1: 限速器 + 新建转发链 + 隧道监听服务 (*_tls) 启动/恢复（跨节点并发，先就绪再切入路由）
  await Promise.all(
    onlineIds.map(async (id) => {
      const have = before.get(id) ?? newNodeState();
      const want = after.get(id)!;
      const note = nodeNote(id);
      const restarted = new Set<string>();
      restartedTls.set(id, restarted);
      await syncLimiters(messenger, id, have, want, note, getOrInitSet(touched?.limiters, id));
      await syncChains(messenger, id, have, want, "add", note, getOrInitSet(touched?.chains, id));
      await syncServices(
        messenger,
        id,
        have,
        want,
        "tls",
        note,
        "resume-only",
        restarted,
        getOrInitSet(touched?.services, id),
      );
    }),
  );

  // Phase 2: 更新已有转发链（切换路由：恢复时切入、暂停时摘除） + 入口转发服务（跨节点并发）
  await Promise.all(
    onlineIds.map(async (id) => {
      const have = before.get(id) ?? newNodeState();
      const want = after.get(id)!;
      const note = nodeNote(id);
      await syncChains(messenger, id, have, want, "update", note, getOrInitSet(touched?.chains, id));
      await syncServices(
        messenger,
        id,
        have,
        want,
        "forward",
        note,
        "all",
        undefined,
        getOrInitSet(touched?.services, id),
      );
    }),
  );

  // Phase 3: 暂停已被摘除的 *_tls 隧道监听服务 + 删除废弃配置（跨节点并发）
  await Promise.all(
    onlineIds.map(async (id) => {
      const have = before.get(id) ?? newNodeState();
      const want = after.get(id)!;
      const note = nodeNote(id);
      await syncServices(
        messenger,
        id,
        have,
        want,
        "tls",
        note,
        "pause-only",
        restartedTls.get(id),
        getOrInitSet(touched?.services, id),
      );
      await deleteExtras(messenger, id, have, want, note);
    }),
  );

  return errs;
}

/**
 * 隧道编辑后的零中断自愈校验：
 * 当只关闭/修改策略 DNS（数据库拓扑无差异）或节点存在历史配置漂移时，pushChanges 不会触发下发。
 * 本函数仅针对本隧道在线节点上未被 pushChanges 触及的配置做幂等补齐：
 * 1. 下游 *_tls 隧道监听与关联限速器：AddService / AddLimiters（已存在返回 exists，零断流；
 *    若已存在但误停且期望运行，发 ResumeService，Agent 对运行中服务直接跳过，零断流）；
 * 2. 转发链 chains_{tunnelId}：UpdateChains（不存在回退 AddChains），原子热更新不中断存量连接；
 * 3. 本隧道入口转发服务：同 *_tls 做零中断补齐与防误停兜底。
 */
export async function ensureTunnelSynced(
  messenger: AgentMessenger,
  tunnelId: number,
  nodeIds: number[],
  forwardIds: Set<number>,
  after: Map<number, NodeState>,
  pushed?: PushTouched,
  forceUpdateNodeIds?: ReadonlySet<number>,
  failedNodeIds?: Set<number>,
  skipNodeIds?: ReadonlySet<number>,
  tlsServiceNameByNode?: ReadonlyMap<number, string>,
): Promise<string[]> {
  const errs: string[] = [];
  const onlineIds = Array.from(new Set(nodeIds))
    .sort((a, b) => a - b)
    .filter((id) => !skipNodeIds?.has(id) && messenger.nodeOnline(id));
  if (onlineIds.length === 0) return errs;

  const defaultTlsName = `${tunnelId}_tls`;
  const chainName = `chains_${tunnelId}`;

  const isTunnelForwardService = (name: string): boolean => {
    if (name.endsWith("_tls")) return false;
    const idx = name.indexOf("_");
    if (idx <= 0) return false;
    const fid = Number(name.slice(0, idx));
    return Number.isInteger(fid) && forwardIds.has(fid);
  };

  // Stage 1: 关联限速器 + 下游 *_tls 隧道监听服务（跨节点并发）
  await Promise.all(
    onlineIds.map(async (id) => {
      const want = after.get(id);
      if (!want) return;
      const touchedLim = pushed?.limiters.get(id);
      const touchedSvc = pushed?.services.get(id);
      const forceUpdate = forceUpdateNodeIds?.has(id) ?? false;

      const neededLimiters = new Set<string>();
      for (const name of sortedKeys(want.services)) {
        if (!isTunnelForwardService(name)) continue;
        const lim = strVal(want.services.get(name)?.limiter);
        if (lim && want.limiters.has(lim)) neededLimiters.add(lim);
      }
      await runWithConcurrency(Array.from(neededLimiters).sort(), 6, async (limName) => {
        if (touchedLim?.has(limName)) return;
        const d = want.limiters.get(limName)!;
        let r = await messenger.sendMsg(id, { limiter: limName, data: d }, "UpdateLimiters");
        if (r.msg.includes("not found")) {
          r = okIf(await messenger.sendMsg(id, d, "AddLimiters"), "exists");
        }
        if (!resultOk(r)) {
          failedNodeIds?.add(id);
          errs.push(`节点${id} 校验限速器 ${limName}: ${r.msg}`);
        }
      });

      const tlsName = tlsServiceNameByNode?.get(id) ?? defaultTlsName;
      if (want.services.has(tlsName) && !touchedSvc?.has(tlsName)) {
        const d = want.services.get(tlsName)!;
        if (forceUpdate) {
          let r = await messenger.sendMsg(id, [d], "UpdateService");
          if (r.msg.includes("not found")) {
            r = okIf(await messenger.sendMsg(id, [d], "AddService"), "exists");
          }
          if (!resultOk(r)) {
            failedNodeIds?.add(id);
            errs.push(`节点${id} 同步隧道服务 ${tlsName}: ${r.msg}`);
          } else if (want.paused.get(tlsName)) {
            const pr = await messenger.sendMsg(id, { services: [tlsName] }, "PauseService");
            if (!resultOk(pr)) {
              failedNodeIds?.add(id);
              errs.push(`节点${id} 暂停隧道服务 ${tlsName}: ${pr.msg}`);
            }
          }
        } else {
          const raw = await messenger.sendMsg(id, [d], "AddService");
          const created = resultOk(raw);
          const r = okIf(raw, "exists");
          if (!resultOk(r)) {
            failedNodeIds?.add(id);
            errs.push(`节点${id} 校验隧道服务 ${tlsName}: ${r.msg}`);
          } else if (created && want.paused.get(tlsName)) {
            const pr = await messenger.sendMsg(id, { services: [tlsName] }, "PauseService");
            if (!resultOk(pr)) {
              failedNodeIds?.add(id);
              errs.push(`节点${id} 暂停隧道服务 ${tlsName}: ${pr.msg}`);
            }
          } else if (!created && !want.paused.get(tlsName)) {
            const rr = await messenger.sendMsg(id, { services: [tlsName] }, "ResumeService");
            if (!resultOk(rr)) {
              failedNodeIds?.add(id);
              errs.push(`节点${id} 恢复隧道服务 ${tlsName}: ${rr.msg}`);
            }
          }
        }
      }
    }),
  );

  // Stage 2: 转发链 chains_{tunnelId}（跨节点并发，原子替换路由不中断存量连接）
  await Promise.all(
    onlineIds.map(async (id) => {
      const want = after.get(id);
      if (!want || !want.chains.has(chainName)) return;
      if (pushed?.chains.get(id)?.has(chainName)) return;
      const d = want.chains.get(chainName)!;
      let r = await messenger.sendMsg(id, { chain: chainName, data: d }, "UpdateChains");
      if (r.msg.includes("not found")) {
        r = okIf(await messenger.sendMsg(id, d, "AddChains"), "exists");
      }
      if (!resultOk(r)) {
        failedNodeIds?.add(id);
        errs.push(`节点${id} 校验转发链 ${chainName}: ${r.msg}`);
      }
    }),
  );

  // Stage 3: 本隧道入口转发服务（跨节点并发 + 单节点管线化 + PauseService/ResumeService 批量合并为单次请求）
  await Promise.all(
    onlineIds.map(async (id) => {
      const want = after.get(id);
      if (!want) return;
      const touchedSvc = pushed?.services.get(id);
      const forceUpdate = forceUpdateNodeIds?.has(id) ?? false;
      const names = sortedKeys(want.services).filter(
        (name) => isTunnelForwardService(name) && !touchedSvc?.has(name),
      );
      if (names.length === 0) return;

      const toPause: string[] = [];
      const toResume: string[] = [];

      await runWithConcurrency(names, 6, async (name) => {
        const d = want.services.get(name)!;
        if (forceUpdate) {
          let r = await messenger.sendMsg(id, [d], "UpdateService");
          if (r.msg.includes("not found")) {
            r = okIf(await messenger.sendMsg(id, [d], "AddService"), "exists");
          }
          if (!resultOk(r)) {
            failedNodeIds?.add(id);
            errs.push(`节点${id} 同步服务 ${name}: ${r.msg}`);
            return;
          }
          if (want.paused.get(name)) {
            toPause.push(name);
          }
          return;
        }
        const raw = await messenger.sendMsg(id, [d], "AddService");
        const created = resultOk(raw);
        const r = okIf(raw, "exists");
        if (!resultOk(r)) {
          failedNodeIds?.add(id);
          errs.push(`节点${id} 校验服务 ${name}: ${r.msg}`);
          return;
        }
        if (created && want.paused.get(name)) {
          toPause.push(name);
        } else if (!created && !want.paused.get(name)) {
          toResume.push(name);
        }
      });

      if (toPause.length > 0) {
        const pr = await messenger.sendMsg(id, { services: toPause }, "PauseService");
        if (!resultOk(pr)) {
          failedNodeIds?.add(id);
          errs.push(`节点${id} 批量暂停服务: ${pr.msg}`);
        }
      }
      if (toResume.length > 0) {
        const rr = await messenger.sendMsg(id, { services: toResume }, "ResumeService");
        if (!resultOk(rr)) {
          failedNodeIds?.add(id);
          errs.push(`节点${id} 批量恢复服务: ${rr.msg}`);
        }
      }
    }),
  );

  return errs;
}

export interface NodeSyncResult {
  nodeId: number;
  name: string;
  status: "synced" | "offline" | "failed";
  syncedItems: number;
  message: string;
}

/**
 * 主动全量配置同步：将数据库中的期望配置（协议屏蔽、限速器、隧道监听、转发链、转发服务及暂停态）
 * 按「先下游监听 → 再转发链与入口转发」两阶段安全重新下发到所有在线节点，修复历史丢包导致的配置漂移。
 */
export async function forceSyncNodeStates(
  messenger: AgentMessenger,
  nodes: NodeRow[],
  wantMap: Map<number, NodeState>,
): Promise<NodeSyncResult[]> {
  const onlineNodes = nodes.filter((n) => messenger.nodeOnline(n.id));
  const stats = new Map<number, { syncedItems: number; errs: string[] }>();
  for (const n of onlineNodes) {
    stats.set(n.id, { syncedItems: 0, errs: [] });
  }

  const record = (nodeId: number, action: string, name: string, r: { msg: string }): boolean => {
    const st = stats.get(nodeId)!;
    if (resultOk(r)) {
      st.syncedItems++;
      return true;
    }
    st.errs.push(`${action} ${name}: ${r.msg}`);
    return false;
  };

  // Stage 1: 协议开关 + 限速器 + 隧道监听服务 (*_tls) 先就绪（跨节点并发）
  await Promise.all(
    onlineNodes.map(async (n) => {
      const want = wantMap.get(n.id) ?? newNodeState();
      record(
        n.id,
        "同步协议",
        "protocol",
        await messenger.sendMsg(n.id, { http: n.http, tls: n.tls, socks: n.socks }, "SetProtocol"),
      );
      await runWithConcurrency(sortedKeys(want.limiters), 6, async (name) => {
        const d = want.limiters.get(name)!;
        let r = await messenger.sendMsg(n.id, { limiter: name, data: d }, "UpdateLimiters");
        if (r.msg.includes("not found")) {
          r = okIf(await messenger.sendMsg(n.id, d, "AddLimiters"), "exists");
        }
        record(n.id, "同步限速器", name, r);
      });
      const tlsNames = sortedKeys(want.services).filter((name) => name.endsWith("_tls"));
      const tlsToPause: string[] = [];
      await runWithConcurrency(tlsNames, 6, async (name) => {
        const d = want.services.get(name)!;
        let r = await messenger.sendMsg(n.id, [d], "UpdateService");
        if (r.msg.includes("not found")) {
          r = okIf(await messenger.sendMsg(n.id, [d], "AddService"), "exists");
        }
        if (record(n.id, "同步隧道服务", name, r) && want.paused.get(name)) {
          tlsToPause.push(name);
        }
      });
      if (tlsToPause.length > 0) {
        record(
          n.id,
          "暂停隧道服务",
          tlsToPause.join(","),
          await messenger.sendMsg(n.id, { services: tlsToPause }, "PauseService"),
        );
      }
    }),
  );

  // Stage 2: 转发链 + 入口转发服务及暂停状态（跨节点并发 + 批量暂停）
  await Promise.all(
    onlineNodes.map(async (n) => {
      const want = wantMap.get(n.id) ?? newNodeState();
      await runWithConcurrency(sortedKeys(want.chains), 6, async (name) => {
        const d = want.chains.get(name)!;
        let r = await messenger.sendMsg(n.id, { chain: name, data: d }, "UpdateChains");
        if (r.msg.includes("not found")) {
          r = okIf(await messenger.sendMsg(n.id, d, "AddChains"), "exists");
        }
        record(n.id, "同步转发链", name, r);
      });
      const fwdNames = sortedKeys(want.services).filter((name) => !name.endsWith("_tls"));
      const fwdToPause: string[] = [];
      await runWithConcurrency(fwdNames, 6, async (name) => {
        const d = want.services.get(name)!;
        let r = await messenger.sendMsg(n.id, [d], "UpdateService");
        if (r.msg.includes("not found")) {
          r = okIf(await messenger.sendMsg(n.id, [d], "AddService"), "exists");
        }
        if (record(n.id, "同步转发服务", name, r) && want.paused.get(name)) {
          fwdToPause.push(name);
        }
      });
      if (fwdToPause.length > 0) {
        record(
          n.id,
          "暂停转发服务",
          fwdToPause.join(","),
          await messenger.sendMsg(n.id, { services: fwdToPause }, "PauseService"),
        );
      }
    }),
  );

  return nodes.map((n) => {
    const st = stats.get(n.id);
    if (!st) {
      return {
        nodeId: n.id,
        name: n.name,
        status: "offline",
        syncedItems: 0,
        message: "节点离线（上线后自动对账）",
      };
    }
    if (st.errs.length > 0) {
      return {
        nodeId: n.id,
        name: n.name,
        status: "failed",
        syncedItems: st.syncedItems,
        message: st.errs.join("；"),
      };
    }
    return {
      nodeId: n.id,
      name: n.name,
      status: "synced",
      syncedItems: st.syncedItems,
      message: `已同步 ${st.syncedItems} 项配置`,
    };
  });
}

/**
 * 自动补偿同步：将此前因超时/抖动同步失败的在线节点重新全量拉齐，成功后自动清除脏标记。
 */
export async function retryDirtyNodesSync(
  db: PanelDB,
  messenger: AgentMessenger,
  withLock: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<number> {
  const dirty = loadDirtySyncNodes(db);
  if (dirty.size === 0) return 0;

  return withLock(async () => {
    const curDirty = loadDirtySyncNodes(db);
    if (curDirty.size === 0) return 0;
    const pausedMap = loadNodePauseMap(db);
    const nowMs = Date.now();
    const targets: NodeRow[] = [];
    const staleIds: number[] = [];
    for (const id of curDirty) {
      const n = db.getNode(id);
      if (!n) {
        staleIds.push(id);
      } else if (!isNodePaused(pausedMap, id, nowMs) && messenger.nodeOnline(id)) {
        targets.push(n);
      }
    }
    if (staleIds.length > 0) clearNodesSyncDirty(db, staleIds);
    if (targets.length === 0) return 0;

    const wantMap = desiredStates(
      db,
      targets.map((n) => n.id),
    );
    const results = await forceSyncNodeStates(messenger, targets, wantMap);
    const okIds = results.filter((r) => r.status === "synced").map((r) => r.nodeId);
    if (okIds.length > 0) {
      clearNodesSyncDirty(db, okIds);
    }
    return okIds.length;
  });
}

import {
  agentAddOrUpdateService,
  agentDeleteService,
  agentPauseResume,
  agentUpdateLimiter,
  type AgentMessenger,
  type AgentResult,
  chainRetries,
  forwardServiceNames,
  resultOk,
  speedToLimitRate,
} from "../agent/commands";
import { desiredStates, pushChanges } from "../agent/reconcile";
import { isNodePaused, loadNodePauseMap } from "../agent/node-pause";
import { type Claims, md5Hex } from "../crypto";
import {
  type ChainTunnelRow,
  type EffectiveSpeedLimit,
  type ForwardRow,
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
  BizError,
  BYTES_PER_GB,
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
  splitHostPort,
  throwBiz,
} from "../utils/validation";
import {
  buildBucketLatencyHistory,
  clampLoss,
  type LatencySampleInput,
  type LatencySummary,
  purgeLatencyKey,
  recordLatencySamples,
} from "./latency";
import {
  diagnoseChain,
  type DiagResult,
  type QuickPingResult,
  quickTcpPing,
  tcpPing,
  tunnelTypeName,
} from "./tunnel";

export interface Actor {
  userId: number;
  roleId: number;
  name: string;
}

export const ADMIN_ACTOR: Actor = { userId: 0, roleId: 0, name: "" };

export function actorOf(c: Claims): Actor {
  return { userId: c.userId, roleId: c.roleId, name: c.name };
}

export interface ForwardRouteDeps {
  db: PanelDB;
  messenger: AgentMessenger;
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  onSpeedRulesChanged?: () => Promise<void> | void;
}

function tunnelEntryRetries(db: PanelDB, tunnel: TunnelRow): number {
  if (tunnel.type !== 2) return 0;
  const { hops, outNodes } = groupChains(db.listChains("WHERE tunnel_id = ? ORDER BY id", tunnel.id));
  const next = hops.length > 0 ? hops[0] : outNodes;
  return chainRetries(next.length);
}

function isTunnelBlockedByPause(
  db: PanelDB,
  tunnel: TunnelRow,
  pausedMap: Record<number, number>,
  nowMs: number,
): boolean {
  if (tunnel.type !== 2) return false;
  const { hops, outNodes } = groupChains(db.listChains("WHERE tunnel_id = ? ORDER BY id", tunnel.id));
  const downstreamStages = [...hops, outNodes].filter((s) => s.length > 0);
  return downstreamStages.some((s) => s.every((ct) => isNodePaused(pausedMap, ct.nodeId, nowMs)));
}

async function ensureEffectiveNodeLimiter(
  deps: ForwardRouteDeps,
  nodeId: number,
  eff: EffectiveSpeedLimit | null,
): Promise<AgentResult | null> {
  if (!eff) return null;
  return agentUpdateLimiter(
    deps.messenger,
    nodeId,
    eff.limiterName,
    speedToLimitRate(eff.speedMbps),
  );
}

function effectiveLimitFor(
  db: PanelDB,
  userId: number,
  tunnelId: number,
  nowMs = Date.now(),
): EffectiveSpeedLimit | null {
  return resolveEffectiveSpeedLimit(
    userId,
    db.getUser(userId),
    tunnelId,
    db.listTunnelSpeedRules("WHERE tunnel_id = ? AND user_id = ?", tunnelId, userId),
    nowMs,
  );
}

function ownForward(db: PanelDB, id: number, a: Actor): ForwardRow | null {
  const f = db.getForward(id);
  if (!f || (a.roleId !== 0 && a.userId !== f.userId)) return null;
  return f;
}

export function handleForwardList(db: PanelDB, claims: Claims): R {
  let q = `SELECT f.id, f.user_id, f.name, f.tunnel_id, f.remote_addr, f.status, f.created_time, f.updated_time,
                  f.user_name, f.in_flow, f.out_flow, f.strategy, f.inx, t.name AS tunnel_name
           FROM forward f LEFT JOIN tunnel t ON f.tunnel_id = t.id`;
  const args: unknown[] = [];
  if (claims.roleId !== 0) {
    q += " WHERE f.user_id = ?";
    args.push(claims.userId);
  }
  const rows = db.sql
    .exec<Record<string, SqlStorageValue>>(`${q} ORDER BY f.created_time DESC`, ...args)
    .toArray();

  const out = rows.map((r) => {
    const id = Number(r.id);
    const tunnelId = Number(r.tunnel_id);
    const m: Record<string, unknown> = {
      id,
      name: r.name,
      inIp: null,
      inPort: null,
      remoteAddr: r.remote_addr,
      status: r.status,
      createdTime: r.created_time,
      updatedTime: r.updated_time,
      tunnelName: r.tunnel_name ?? null,
      userName: r.user_name,
      userId: r.user_id,
      tunnelId,
      inFlow: r.in_flow,
      outFlow: r.out_flow,
      strategy: r.strategy,
      inx: r.inx,
    };
    const addr = db.forwardEntryAddress(id, tunnelId);
    if (addr.found) {
      m.inPort = addr.inPort;
      if (addr.inIp) m.inIp = addr.inIp;
    }
    return m;
  });
  return ok(out);
}

function checkPermission(
  db: PanelDB,
  a: Actor,
  tunnel: TunnelRow,
  excludeForwardId: number,
): { limiter: number | null; ut: UserTunnelRow | null; errMsg: string } {
  if (a.roleId === 0) return { limiter: null, ut: null, errMsg: "" };
  const u = db.getUser(a.userId);
  if (!u) return { limiter: null, ut: null, errMsg: "用户不存在" };
  const now = Date.now();
  if (u.expTime <= now) return { limiter: null, ut: null, errMsg: "当前账号已到期" };
  const ut = db.getUserTunnel(a.userId, tunnel.id);
  if (!ut) return { limiter: null, ut: null, errMsg: "你没有该隧道权限" };
  if (ut.status !== 1) return { limiter: null, ut: null, errMsg: "隧道被禁用" };
  if (ut.expTime <= now) return { limiter: null, ut: null, errMsg: "该隧道权限已到期" };
  if (u.flow <= 0) return { limiter: null, ut: null, errMsg: "用户总流量已用完" };
  if (ut.flow <= 0) return { limiter: null, ut: null, errMsg: "该隧道流量已用完" };

  const totalCount = db.countOf(
    "SELECT COUNT(*) FROM forward WHERE user_id = ? AND id != ?",
    a.userId,
    excludeForwardId,
  );
  if (totalCount >= u.num) {
    return { limiter: null, ut: null, errMsg: `用户总转发数量已达上限，当前限制：${u.num}个` };
  }
  const tunnelCount = db.countOf(
    "SELECT COUNT(*) FROM forward WHERE user_id = ? AND tunnel_id = ? AND id != ?",
    a.userId,
    tunnel.id,
    excludeForwardId,
  );
  if (tunnelCount >= ut.num) {
    return { limiter: null, ut: null, errMsg: `该隧道转发数量已达上限，当前限制：${ut.num}个` };
  }
  return { limiter: ut.speedId, ut, errMsg: "" };
}

function availablePorts(db: PanelDB, nodeId: number, forwardId: number): number[] {
  const node = db.getNode(nodeId);
  if (!node) throwBiz("节点不存在");
  const used = db.usedPorts(nodeId, forwardId);
  return parsePorts(node.port).filter((p) => !used.has(p));
}

function pickPorts(
  db: PanelDB,
  chains: ChainTunnelRow[],
  inPort: number | null,
  forwardId: number,
): void {
  const lists: number[][] = [];
  for (const ct of chains) {
    const ports = availablePorts(db, ct.nodeId, forwardId);
    if (ports.length === 0) throwBiz("暂无可用端口");
    lists.push(ports);
  }
  if (inPort !== null) {
    for (const ports of lists) {
      if (!ports.includes(inPort)) {
        throwBiz(`指定端口 ${inPort} 不可用（并非所有节点都有此端口）`);
      }
    }
    for (const ct of chains) ct.port = inPort;
    return;
  }

  let common = new Set<number>(lists[0]);
  for (const ports of lists.slice(1)) {
    const next = new Set<number>();
    for (const p of ports) {
      if (common.has(p)) next.add(p);
    }
    common = next;
  }
  if (common.size > 0) {
    let min = -1;
    for (const p of common) {
      if (min === -1 || p < min) min = p;
    }
    for (const ct of chains) ct.port = min;
    return;
  }
  for (let i = 0; i < chains.length; i++) {
    chains[i].port = lists[i][0];
  }
}

export async function handleForwardCreate(
  deps: ForwardRouteDeps,
  claims: Claims,
  body: Record<string, unknown>,
): Promise<R> {
  const name = parseStr(body.name);
  const tunnelId = parseNum(body.tunnelId);
  const remoteAddr = parseStr(body.remoteAddr);
  const strategy = parseStr(body.strategy);
  const inPort = parseNum(body.inPort);

  notBlank(name, "转发名称不能为空");
  notNull(tunnelId, "隧道ID不能为空");
  notBlank(remoteAddr, "远程地址不能为空");

  return deps.withLock(async () => {
    const a = actorOf(claims);
    const tunnel = deps.db.getTunnel(numInt(tunnelId));
    if (!tunnel) return fail("隧道不存在");
    if (tunnel.status !== 1) return fail("隧道已禁用，无法创建转发");

    const perm = checkPermission(deps.db, a, tunnel, 0);
    if (perm.errMsg) return fail(perm.errMsg);

    const chains = deps.db.entryChains(tunnel.id);
    if (chains.length === 0) return fail("隧道没有入口节点");
    pickPorts(deps.db, chains, numPtr(inPort), 0);

    const nodes = new Map<number, NodeRow>();
    for (const ct of chains) {
      const n = deps.db.getNode(ct.nodeId);
      if (!n) return fail("部分节点不存在");
      nodes.set(n.id, n);
    }

    const now = Date.now();
    const strat = strategy.valid ? strategy.v : "fifo";
    deps.db.sql.exec(
      `INSERT INTO forward (user_id, user_name, name, tunnel_id, remote_addr, strategy, in_flow, out_flow, created_time, updated_time, status, inx)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 1, 0)`,
      a.userId,
      a.name,
      name.v,
      tunnel.id,
      remoteAddr.v,
      strat,
      now,
      now,
    );
    const id = deps.db.lastInsertId();
    const f = deps.db.getForward(id)!;
    const svcName = serviceName(id, a.userId, perm.ut);
    const effLim = effectiveLimitFor(deps.db, a.userId, tunnel.id);
    const limiterName = effLim ? effLim.limiterName : null;

    const entryRetries = tunnelEntryRetries(deps.db, tunnel);
    const okNodes: number[] = [];
    for (const ct of chains) {
      const node = nodes.get(ct.nodeId)!;
      const p = ct.port ?? 0;
      deps.db.sql.exec(
        "INSERT INTO forward_port (forward_id, node_id, port) VALUES (?, ?, ?)",
        id,
        node.id,
        p,
      );
      const limRes = await ensureEffectiveNodeLimiter(deps, node.id, effLim);
      if (limRes && !resultOk(limRes)) {
        for (const n of okNodes) {
          await agentDeleteService(deps.messenger, n, forwardServiceNames(svcName));
        }
        deps.db.sql.exec("DELETE FROM forward_port WHERE forward_id = ?", id);
        deps.db.sql.exec("DELETE FROM forward WHERE id = ?", id);
        return fail(limRes.msg);
      }
      const r = await agentAddOrUpdateService(
        deps.messenger,
        svcName,
        limiterName,
        node,
        f,
        p,
        tunnel,
        "AddService",
        entryRetries,
      );
      if (!resultOk(r)) {
        for (const n of okNodes) {
          await agentDeleteService(deps.messenger, n, forwardServiceNames(svcName));
        }
        deps.db.sql.exec("DELETE FROM forward_port WHERE forward_id = ?", id);
        deps.db.sql.exec("DELETE FROM forward WHERE id = ?", id);
        return fail(r.msg);
      }
      const pausedMap = loadNodePauseMap(deps.db);
      const pauseNow = Date.now();
      if (isTunnelBlockedByPause(deps.db, tunnel, pausedMap, pauseNow)) {
        await agentPauseResume(deps.messenger, node.id, svcName, "PauseService");
      }
      okNodes.push(node.id);
    }
    return ok();
  });
}

export async function applyForwardUpdate(
  deps: ForwardRouteDeps,
  f: ForwardRow,
  a: Actor,
  inPort: number | null,
  targetTunnelId?: number | null,
): Promise<string> {
  const oldForward: ForwardRow = { ...f };
  const oldTunnelId = f.tunnelId;
  const nextTunnelId =
    targetTunnelId !== undefined && targetTunnelId !== null && targetTunnelId > 0
      ? targetTunnelId
      : oldTunnelId;
  const tunnelChanged = nextTunnelId !== oldTunnelId;

  const tunnel = deps.db.getTunnel(nextTunnelId);
  if (!tunnel) return "隧道不存在";
  if (tunnelChanged && tunnel.status !== 1) return "目标隧道已禁用，无法切换";

  const perm = checkPermission(deps.db, a, tunnel, f.id);
  if (perm.errMsg) return perm.errMsg;
  const ut = deps.db.getUserTunnel(f.userId, tunnel.id);
  if (a.roleId !== 0 && !ut) return "你没有该隧道权限";
  if (tunnelChanged) {
    const owner = deps.db.getUser(f.userId);
    if (owner && owner.roleId !== 0 && !ut) {
      return "该转发所属用户没有目标隧道权限，请先在用户管理中分配隧道";
    }
  }
  const effLim = effectiveLimitFor(deps.db, f.userId, tunnel.id);
  const limiter = effLim ? effLim.limiterName : null;
  const svcName = serviceName(f.id, f.userId, ut);
  const chains = deps.db.entryChains(tunnel.id);
  if (chains.length === 0) return "隧道没有入口节点";

  const existing = deps.db.listForwardPorts("WHERE forward_id = ? ORDER BY id", f.id);
  const byNode = new Map<number, (typeof existing)[number]>();
  for (const p of existing) byNode.set(p.nodeId, p);
  const current = existing.length > 0 ? existing[0].port : null;

  if (!tunnelChanged) {
    const unchanged = inPort === null || (current !== null && inPort === current);
    const allHave = chains.every((ct) => byNode.has(ct.nodeId));
    if (unchanged && allHave) {
      for (const ct of chains) ct.port = byNode.get(ct.nodeId)!.port;
    } else {
      pickPorts(deps.db, chains, inPort, f.id);
    }
  } else {
    try {
      pickPorts(deps.db, chains, inPort, f.id);
    } catch (e) {
      if (e instanceof BizError && inPort !== null) {
        throwBiz(`${e.message}，可清空入口端口以自动分配`);
      }
      throw e;
    }
  }

  const nodes = new Map<number, NodeRow>();
  for (const ct of chains) {
    const n = deps.db.getNode(ct.nodeId);
    if (!n) return "部分节点不存在";
    nodes.set(n.id, n);
  }

  const wasPaused = f.status === 0;
  if (!f.strategy) f.strategy = "fifo";
  const entryRetries = tunnelEntryRetries(deps.db, tunnel);

  if (!tunnelChanged) {
    deps.db.sql.exec(
      "UPDATE forward SET name = ?, remote_addr = ?, strategy = ?, updated_time = ? WHERE id = ?",
      f.name,
      f.remoteAddr,
      f.strategy,
      Date.now(),
      f.id,
    );

    for (const ct of chains) {
      const node = nodes.get(ct.nodeId)!;
      const p = ct.port ?? 0;
      const limRes = await ensureEffectiveNodeLimiter(deps, node.id, effLim);
      if (limRes && !resultOk(limRes)) return limRes.msg;
      let r = await agentAddOrUpdateService(
        deps.messenger,
        svcName,
        limiter,
        node,
        f,
        p,
        tunnel,
        "UpdateService",
        entryRetries,
      );
      if (r.msg.includes("not found")) {
        r = await agentAddOrUpdateService(
          deps.messenger,
          svcName,
          limiter,
          node,
          f,
          p,
          tunnel,
          "AddService",
          entryRetries,
        );
      }
      if (!resultOk(r)) return r.msg;
      const fp = byNode.get(node.id);
      if (fp) {
        deps.db.sql.exec("UPDATE forward_port SET port = ? WHERE id = ?", p, fp.id);
      } else {
        deps.db.sql.exec(
          "INSERT INTO forward_port (forward_id, node_id, port) VALUES (?, ?, ?)",
          f.id,
          node.id,
          p,
        );
      }
      const pausedMap = loadNodePauseMap(deps.db);
      const pauseNow = Date.now();
      if (wasPaused || isTunnelBlockedByPause(deps.db, tunnel, pausedMap, pauseNow)) {
        await agentPauseResume(deps.messenger, node.id, svcName, "PauseService");
      }
    }
    return "";
  }

  // 跨隧道迁移：先部署非重叠的新入口节点，再更新/替换共享入口节点；任何新节点失败均完整回滚
  const oldTunnel = deps.db.getTunnel(oldTunnelId);
  const oldUt = deps.db.getUserTunnel(f.userId, oldTunnelId);
  const oldSvcName = serviceName(f.id, f.userId, oldUt);
  const oldEffLim = effectiveLimitFor(deps.db, f.userId, oldTunnelId);
  const oldLimiter = oldEffLim ? oldEffLim.limiterName : null;
  const oldEntryRetries = oldTunnel ? tunnelEntryRetries(deps.db, oldTunnel) : 0;

  const oldNodeIds: number[] = [];
  const oldNodeSet = new Set<number>();
  for (const p of existing) {
    if (!oldNodeSet.has(p.nodeId)) {
      oldNodeSet.add(p.nodeId);
      oldNodeIds.push(p.nodeId);
    }
  }
  if (oldNodeIds.length === 0) {
    for (const ct of deps.db.entryChains(oldTunnelId)) {
      if (!oldNodeSet.has(ct.nodeId)) {
        oldNodeSet.add(ct.nodeId);
        oldNodeIds.push(ct.nodeId);
      }
    }
  }

  const newNodeSet = new Set(chains.map((ct) => ct.nodeId));
  const orderedChains = [
    ...chains.filter((ct) => !oldNodeSet.has(ct.nodeId)),
    ...chains.filter((ct) => oldNodeSet.has(ct.nodeId)),
  ];

  f.tunnelId = nextTunnelId;
  const sameSvc = oldSvcName === svcName;
  const addedNewOnlyNodes: number[] = [];
  const touchedSharedNodes: Array<{ node: NodeRow; oldPort: number; replacedDiffSvc: boolean }> = [];

  const rollbackMigration = async () => {
    for (const nid of addedNewOnlyNodes) {
      await agentDeleteService(deps.messenger, nid, forwardServiceNames(svcName));
    }
    for (const item of touchedSharedNodes) {
      if (item.replacedDiffSvc) {
        await agentDeleteService(deps.messenger, item.node.id, forwardServiceNames(svcName));
      }
      if (oldTunnel && item.oldPort > 0) {
        const method = item.replacedDiffSvc ? "AddService" : "UpdateService";
        const r = await agentAddOrUpdateService(
          deps.messenger,
          oldSvcName,
          oldLimiter,
          item.node,
          oldForward,
          item.oldPort,
          oldTunnel,
          method,
          oldEntryRetries,
        );
        if (resultOk(r) && wasPaused) {
          await agentPauseResume(deps.messenger, item.node.id, oldSvcName, "PauseService");
        }
      }
    }
    f.tunnelId = oldTunnelId;
  };

  for (const ct of orderedChains) {
    const node = nodes.get(ct.nodeId)!;
    const p = ct.port ?? 0;
    const isShared = oldNodeSet.has(node.id);
    const oldPort = byNode.get(node.id)?.port ?? 0;

    const limRes = await ensureEffectiveNodeLimiter(deps, node.id, effLim);
    if (limRes && !resultOk(limRes)) {
      await rollbackMigration();
      return limRes.msg;
    }

    if (isShared && !sameSvc) {
      // 共享节点但新旧 user_tunnel 不同导致 serviceName 不同：先删旧服务释放端口，再创建新服务
      await agentDeleteService(deps.messenger, node.id, forwardServiceNames(oldSvcName));
      const r = await agentAddOrUpdateService(
        deps.messenger,
        svcName,
        limiter,
        node,
        f,
        p,
        tunnel,
        "AddService",
        entryRetries,
      );
      if (!resultOk(r)) {
        touchedSharedNodes.push({ node, oldPort, replacedDiffSvc: true });
        await rollbackMigration();
        return r.msg;
      }
      touchedSharedNodes.push({ node, oldPort, replacedDiffSvc: true });
    } else if (isShared && sameSvc) {
      let r = await agentAddOrUpdateService(
        deps.messenger,
        svcName,
        limiter,
        node,
        f,
        p,
        tunnel,
        "UpdateService",
        entryRetries,
      );
      if (r.msg.includes("not found")) {
        r = await agentAddOrUpdateService(
          deps.messenger,
          svcName,
          limiter,
          node,
          f,
          p,
          tunnel,
          "AddService",
          entryRetries,
        );
      }
      if (!resultOk(r)) {
        await rollbackMigration();
        return r.msg;
      }
      touchedSharedNodes.push({ node, oldPort, replacedDiffSvc: false });
    } else {
      const r = await agentAddOrUpdateService(
        deps.messenger,
        svcName,
        limiter,
        node,
        f,
        p,
        tunnel,
        "AddService",
        entryRetries,
      );
      if (!resultOk(r)) {
        await rollbackMigration();
        return r.msg;
      }
      addedNewOnlyNodes.push(node.id);
    }
  }

  const pausedMap = loadNodePauseMap(deps.db);
  const pauseNow = Date.now();
  if (wasPaused || isTunnelBlockedByPause(deps.db, tunnel, pausedMap, pauseNow)) {
    for (const ct of chains) {
      await agentPauseResume(deps.messenger, ct.nodeId, svcName, "PauseService");
    }
  }

  deps.db.sql.exec(
    "UPDATE forward SET name = ?, tunnel_id = ?, remote_addr = ?, strategy = ?, updated_time = ? WHERE id = ?",
    f.name,
    nextTunnelId,
    f.remoteAddr,
    f.strategy,
    Date.now(),
    f.id,
  );
  deps.db.sql.exec("DELETE FROM forward_port WHERE forward_id = ?", f.id);
  for (const ct of chains) {
    deps.db.sql.exec(
      "INSERT INTO forward_port (forward_id, node_id, port) VALUES (?, ?, ?)",
      f.id,
      ct.nodeId,
      ct.port ?? 0,
    );
  }
  deps.db.sql.exec("DELETE FROM forward_latency WHERE forward_id = ?", f.id);
  purgeLatencyKey(deps.db, `f:${f.id}`);

  // 尽力清理已离开的旧入口节点上的残留服务（旧节点离线时不阻断迁移）
  for (const oldNodeId of oldNodeIds) {
    if (!newNodeSet.has(oldNodeId)) {
      await agentDeleteService(deps.messenger, oldNodeId, forwardServiceNames(oldSvcName));
    }
  }

  return "";
}

export async function syncForward(
  deps: ForwardRouteDeps,
  f: ForwardRow,
  inPort: number | null,
): Promise<string> {
  return deps.withLock(async () => {
    try {
      return await applyForwardUpdate(deps, f, ADMIN_ACTOR, inPort);
    } catch (e) {
      if (e instanceof BizError) return e.message;
      throw e;
    }
  });
}

export async function handleForwardUpdate(
  deps: ForwardRouteDeps,
  claims: Claims,
  body: Record<string, unknown>,
): Promise<R> {
  const id = parseNum(body.id);
  const userId = parseNum(body.userId);
  const name = parseStr(body.name);
  const tunnelId = parseNum(body.tunnelId);
  const remoteAddr = parseStr(body.remoteAddr);
  const strategy = parseStr(body.strategy);
  const inPort = parseNum(body.inPort);

  notNull(id, "ID不能为空");
  notNull(userId, "用户ID不能为空");
  notBlank(name, "转发名称不能为空");
  notBlank(remoteAddr, "远程地址不能为空");

  return deps.withLock(async () => {
    const a = actorOf(claims);
    const f = ownForward(deps.db, numInt(id), a);
    if (!f) return fail("转发不存在");
    f.name = name.v;
    f.remoteAddr = remoteAddr.v;
    if (strategy.valid) f.strategy = strategy.v;
    const msg = await applyForwardUpdate(deps, f, a, numPtr(inPort), numPtr(tunnelId));
    if (msg) return fail(msg);
    return ok();
  });
}

export async function deleteForwardInternal(deps: ForwardRouteDeps, f: ForwardRow): Promise<void> {
  const svcName = serviceName(f.id, f.userId, deps.db.getUserTunnel(f.userId, f.tunnelId));
  const nodeIds: number[] = [];
  const seen = new Set<number>();
  for (const p of deps.db.listForwardPorts("WHERE forward_id = ? ORDER BY id", f.id)) {
    if (!seen.has(p.nodeId)) {
      seen.add(p.nodeId);
      nodeIds.push(p.nodeId);
    }
  }
  if (nodeIds.length === 0) {
    for (const ct of deps.db.entryChains(f.tunnelId)) {
      nodeIds.push(ct.nodeId);
    }
  }
  for (const nid of nodeIds) {
    await agentDeleteService(deps.messenger, nid, forwardServiceNames(svcName));
  }
  deps.db.sql.exec("DELETE FROM forward_latency WHERE forward_id = ?", f.id);
  purgeLatencyKey(deps.db, `f:${f.id}`);
  deps.db.sql.exec("DELETE FROM forward_port WHERE forward_id = ?", f.id);
  deps.db.sql.exec("DELETE FROM forward WHERE id = ?", f.id);
}

export async function handleForwardDelete(
  deps: ForwardRouteDeps,
  claims: Claims,
  body: Record<string, unknown>,
): Promise<R> {
  const id = paramInt(body, "id");
  return deps.withLock(async () => {
    const f = ownForward(deps.db, id, actorOf(claims));
    if (!f) return fail("转发不存在");
    await deleteForwardInternal(deps, f);
    return ok();
  });
}

export function handleForwardForceDelete(
  db: PanelDB,
  claims: Claims,
  body: Record<string, unknown>,
): R {
  const id = paramInt(body, "id");
  if (!ownForward(db, id, actorOf(claims))) return fail("端口转发不存在");
  db.sql.exec("DELETE FROM forward_latency WHERE forward_id = ?", id);
  purgeLatencyKey(db, `f:${id}`);
  db.sql.exec("DELETE FROM forward WHERE id = ?", id);
  db.sql.exec("DELETE FROM forward_port WHERE forward_id = ?", id);
  return ok();
}

function checkFlowLimits(db: PanelDB, userId: number, tunnel: TunnelRow): string {
  const u = db.getUser(userId);
  if (!u) return "用户不存在";
  const now = Date.now();
  if (u.expTime <= now) return "当前账号已到期";
  const ut = db.getUserTunnel(userId, tunnel.id);
  if (!ut) return "你没有该隧道权限";
  if (ut.expTime <= now) return "该隧道权限已到期，无法恢复服务";
  if (u.flow * BYTES_PER_GB <= u.inFlow + u.outFlow) return "用户总流量已用完，无法恢复服务";
  if (ut.flow * BYTES_PER_GB <= ut.inFlow + ut.outFlow) return "该隧道流量已用完，无法恢复服务";
  return "";
}

export async function changeForwardStatus(
  deps: ForwardRouteDeps,
  claims: Claims,
  id: number,
  target: 0 | 1,
  method: "PauseService" | "ResumeService",
): Promise<R> {
  const a = actorOf(claims);
  if (a.roleId !== 0) {
    const u = deps.db.getUser(a.userId);
    if (!u) return fail("用户不存在");
    if (u.status === 0) return fail("用户已到期或被禁用");
  }
  const f = ownForward(deps.db, id, a);
  if (!f) return fail("转发不存在");
  const tunnel = deps.db.getTunnel(f.tunnelId);
  if (!tunnel) return fail("隧道不存在");

  let ut: UserTunnelRow | null = null;
  if (target === 1) {
    if (tunnel.status !== 1) return fail("隧道已禁用，无法恢复服务");
    if (a.roleId !== 0) {
      const msg = checkFlowLimits(deps.db, a.userId, tunnel);
      if (msg) return fail(msg);
      ut = deps.db.getUserTunnel(a.userId, tunnel.id);
      if (!ut) return fail("你没有该隧道权限");
      if (ut.status !== 1) return fail("隧道被禁用");
    }
  }
  if (a.roleId !== 0 && !ut) {
    ut = deps.db.getUserTunnel(a.userId, tunnel.id);
    if (!ut) return fail("你没有该隧道权限");
  }
  if (!ut) ut = deps.db.getUserTunnel(f.userId, tunnel.id);

  const pausedMap = loadNodePauseMap(deps.db);
  const nowMs = Date.now();
  const tunnelPaused = isTunnelBlockedByPause(deps.db, tunnel, pausedMap, nowMs);
  const svcName = serviceName(f.id, f.userId, ut);
  for (const ct of deps.db.entryChains(tunnel.id)) {
    const node = deps.db.getNode(ct.nodeId);
    if (!node) return fail("部分节点不存在");
    if (target === 1 && tunnelPaused) {
      continue;
    }
    const r = await agentPauseResume(deps.messenger, node.id, svcName, method);
    if (!resultOk(r)) return fail(r.msg);
  }
  deps.db.sql.exec("UPDATE forward SET status = ?, updated_time = ? WHERE id = ?", target, Date.now(), f.id);
  return ok();
}

export async function handleForwardDiagnose(
  deps: ForwardRouteDeps,
  claims: Claims,
  body: Record<string, unknown>,
): Promise<R> {
  const id = paramInt(body, "forwardId");
  const f = ownForward(deps.db, id, actorOf(claims));
  if (!f) return fail("转发不存在");
  const tunnel = deps.db.getTunnel(f.tunnelId);
  if (!tunnel) return fail("隧道不存在");
  const chains = deps.db.listChains("WHERE tunnel_id = ? ORDER BY id", tunnel.id);
  if (chains.length === 0) return fail("隧道配置不完整");

  const remotes = f.remoteAddr.split(",");
  const results = await diagnoseChain(deps.db, deps.messenger, tunnel, chains, async (n, from) => {
    const label = from === 3 ? "出口" : "入口";
    const tasks: Promise<DiagResult>[] = [];
    for (const ra of remotes) {
      const [ip, port] = splitHostPort(ra);
      if (!ip || port === -1) continue;
      tasks.push(
        tcpPing(deps.messenger, n, ip, port, `${label}(${n.name})->目标(${ra})`).then((r) => ({
          ...r,
          fromChainType: from,
        })),
      );
    }
    return Promise.all(tasks);
  });

  recordForwardDiagnoseLatencySample(deps.db, f.id, results);

  return ok({
    forwardId: id,
    forwardName: f.name,
    tunnelType: tunnelTypeName(tunnel.type),
    results,
    timestamp: Date.now(),
  });
}

// ---------- 转发 24h 落地延迟与丢包监控（5 分钟分桶聚合） ----------

function parseRemoteTargets(remoteAddr: string, maxTargets = 3): Array<{ host: string; port: number }> {
  const out: Array<{ host: string; port: number }> = [];
  const seen = new Set<string>();
  for (const raw of (remoteAddr ?? "").split(",")) {
    const [host, port] = splitHostPort(raw);
    if (!host || port <= 0 || port > 65535) continue;
    const key = `${host}|${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ host, port });
    if (out.length >= maxTargets) break;
  }
  return out;
}

function recordForwardDiagnoseLatencySample(
  db: PanelDB,
  forwardId: number,
  results: DiagResult[],
): void {
  // 仅取最后一跳（出口/入口 -> 目标落地地址），排除隧道内部中转段与已暂停冗余节点
  const destResults = results.filter((r) => r.toChainType === null || r.toChainType === undefined);
  if (destResults.length === 0) return;
  const activeDest = destResults.filter((r) => !r.paused);
  if (activeDest.length === 0) {
    recordLatencySamples(db, [{ key: `f:${forwardId}`, ms: -1, loss: 100, ok: false }]);
    return;
  }
  const okList = activeDest.filter((r) => r.success && r.averageTime >= 0);
  if (okList.length === 0) {
    recordLatencySamples(db, [{ key: `f:${forwardId}`, ms: -1, loss: 100, ok: false }]);
    return;
  }
  const avgMs = okList.reduce((s, r) => s + r.averageTime, 0) / okList.length;
  const avgLoss =
    activeDest.reduce((s, r) => s + (r.success ? clampLoss(r.packetLoss) : 100), 0) /
    activeDest.length;
  recordLatencySamples(db, [{ key: `f:${forwardId}`, ms: avgMs, loss: avgLoss, ok: true }]);
}

export async function probeForwardLatencySample(
  db: PanelDB,
  messenger: AgentMessenger,
  f: ForwardRow,
  fastMode = false,
  pingCache?: Map<string, Promise<QuickPingResult>>,
): Promise<LatencySampleInput | null> {
  const tunnel = db.getTunnel(f.tunnelId);
  if (!tunnel || tunnel.status !== 1) return null;
  const chains = db.listChains("WHERE tunnel_id = ? ORDER BY id", tunnel.id);
  if (chains.length === 0) return null;
  const { inNodes, hops, outNodes } = groupChains(chains);
  const pausedMap = loadNodePauseMap(db);
  const nowMs = Date.now();
  if (tunnel.type === 2) {
    const allStages = [inNodes, ...hops, outNodes].filter((s) => s.length > 0);
    if (allStages.some((s) => s.every((ct) => isNodePaused(pausedMap, ct.nodeId, nowMs)))) {
      return { key: `f:${f.id}`, ms: -1, loss: 100, ok: false };
    }
  }
  const rawProbeNodes = tunnel.type === 2 && outNodes.length > 0 ? outNodes : inNodes;
  if (rawProbeNodes.length === 0) return null;
  const nonPausedProbe = rawProbeNodes.filter((ct) => !isNodePaused(pausedMap, ct.nodeId, nowMs));
  if (nonPausedProbe.length === 0) {
    return { key: `f:${f.id}`, ms: -1, loss: 100, ok: false };
  }
  const onlineProbe = nonPausedProbe.filter((ct) => db.getNode(ct.nodeId)?.status === 1);
  const probeNodes = onlineProbe.length > 0 ? onlineProbe : nonPausedProbe;

  const targets = parseRemoteTargets(f.remoteAddr, 3);
  if (targets.length === 0) return null;

  const tasks: Promise<QuickPingResult>[] = [];
  for (const ct of probeNodes) {
    for (const tgt of targets) {
      const key = `${ct.nodeId}|${tgt.host}|${tgt.port}`;
      if (pingCache) {
        let p = pingCache.get(key);
        if (!p) {
          p = quickTcpPing(messenger, ct.nodeId, tgt.host, tgt.port, fastMode);
          pingCache.set(key, p);
        }
        tasks.push(p);
      } else {
        tasks.push(quickTcpPing(messenger, ct.nodeId, tgt.host, tgt.port, fastMode));
      }
    }
  }

  const results = await Promise.all(tasks);
  const okList = results.filter((r) => r.ok);
  if (okList.length === 0) {
    return { key: `f:${f.id}`, ms: -1, loss: 100, ok: false };
  }
  const avgMs = okList.reduce((s, r) => s + r.ms, 0) / okList.length;
  const avgLoss = results.reduce((s, r) => s + r.loss, 0) / results.length;
  return { key: `f:${f.id}`, ms: avgMs, loss: avgLoss, ok: true };
}

export async function collectAllForwardsLatencySamples(
  db: PanelDB,
  messenger: AgentMessenger,
  fastMode = false,
  pingCache?: Map<string, Promise<QuickPingResult>>,
): Promise<LatencySampleInput[]> {
  const forwards = db.listForwards("WHERE status = 1 ORDER BY id ASC");
  if (forwards.length === 0) return [];
  const cache = pingCache ?? new Map<string, Promise<QuickPingResult>>();
  const res = await Promise.all(
    forwards.map((f) => probeForwardLatencySample(db, messenger, f, fastMode, cache)),
  );
  return res.filter((x): x is LatencySampleInput => x !== null);
}

export function buildForwardLatencyHistoryMap(
  db: PanelDB,
  claims: Claims,
  hours = 24,
  forwardId?: number,
): Record<string, LatencySummary> {
  let allowedIds: Set<number> | null = null;
  if (forwardId === undefined && claims.roleId !== 0) {
    const rows = db.sql
      .exec<{ id: number }>("SELECT id FROM forward WHERE user_id = ?", claims.userId)
      .toArray();
    allowedIds = new Set(rows.map((r) => Number(r.id)));
  }
  return buildBucketLatencyHistory(db, "f", hours, allowedIds, forwardId);
}

export function handleForwardLatencyHistory(
  db: PanelDB,
  claims: Claims,
  body: Record<string, unknown>,
): R {
  const h = parseNum(body.hours);
  const hours = h.valid ? numInt(h) : 24;
  return ok(buildForwardLatencyHistoryMap(db, claims, hours));
}

export async function handleForwardProbeNow(
  db: PanelDB,
  messenger: AgentMessenger,
  claims: Claims,
  body: Record<string, unknown>,
): Promise<R> {
  const fidNum = parseNum(body.forwardId);
  if (fidNum.valid && numInt(fidNum) > 0) {
    const fid = numInt(fidNum);
    const f = ownForward(db, fid, actorOf(claims));
    if (!f) return fail("转发不存在");
    const sample = await probeForwardLatencySample(db, messenger, f, false);
    if (sample) recordLatencySamples(db, [sample]);
    return ok(buildForwardLatencyHistoryMap(db, claims, 24, fid));
  }
  if (claims.roleId !== 0) {
    return failCode(403, "权限不足，仅管理员可操作");
  }
  const samples = await collectAllForwardsLatencySamples(db, messenger, false);
  if (samples.length > 0) recordLatencySamples(db, samples);
  return ok(buildForwardLatencyHistoryMap(db, claims, 24));
}

export function handleForwardUpdateOrder(
  db: PanelDB,
  claims: Claims,
  body: Record<string, unknown>,
): R {
  if (!Object.prototype.hasOwnProperty.call(body, "forwards")) {
    return fail("缺少forwards参数");
  }
  const raw = body.forwards;
  if (!Array.isArray(raw) || raw.length === 0) {
    return fail("forwards参数不能为空");
  }
  const orders = raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throwBiz("forwards参数格式错误");
    }
    const m = item as Record<string, unknown>;
    return { id: paramInt(m, "id"), inx: paramInt(m, "inx") };
  });

  if (claims.roleId !== 0) {
    const ids = orders.map((o) => o.id).join(",");
    const n = db.countOf(
      `SELECT COUNT(*) FROM forward WHERE user_id = ? AND id IN (${ids})`,
      claims.userId,
    );
    if (n !== orders.length) return fail("只能更新自己的转发排序");
  }

  for (const o of orders) {
    db.sql.exec("UPDATE forward SET inx = ? WHERE id = ?", o.inx, o.id);
  }
  return ok();
}

// ---------- 隧道限速管理（每条隧道默认 1 张限速卡片，按用户配置 1 Mbps 整数粒度限速与北京时间定时取消） ----------

function collectEntryNodesForTunnels(db: PanelDB, tunnelIds: Iterable<number>): number[] {
  const set = new Set<number>();
  for (const tid of tunnelIds) {
    if (!Number.isFinite(tid) || tid <= 0) continue;
    for (const ct of db.entryChains(tid)) {
      if (db.getNode(ct.nodeId)) set.add(ct.nodeId);
    }
  }
  return Array.from(set);
}

/** 返回最近一条未到期隧道限速规则的到期时间戳（UTC ms），无定时到期时返回 +Infinity */
export function nextSpeedRuleExpireMs(db: PanelDB, nowMs = Date.now()): number {
  const row = db.sql
    .exec<{ m: number | null }>(
      "SELECT MIN(expire_time) AS m FROM tunnel_speed_rule WHERE expire_time > 0",
    )
    .toArray()[0];
  const m = Number(row?.m ?? 0);
  if (!Number.isFinite(m) || m <= 0) return Number.POSITIVE_INFINITY;
  return Math.max(nowMs + 1_000, m);
}

/** 扫描并自动移除已到期的隧道限速条目，同时把最新有效限速同步到入口节点（无到期项时零写开销） */
export async function cleanupExpiredSpeedRules(
  deps: ForwardRouteDeps,
  nowMs = Date.now(),
): Promise<number> {
  const dueCheck = deps.db.sql
    .exec<{ id: number; tunnel_id: number }>(
      "SELECT id, tunnel_id FROM tunnel_speed_rule WHERE expire_time > 0 AND expire_time <= ?",
      nowMs,
    )
    .toArray();
  if (dueCheck.length === 0) return 0;

  return deps.withLock(async () => {
    const dueRows = deps.db.sql
      .exec<{ id: number; tunnel_id: number }>(
        "SELECT id, tunnel_id FROM tunnel_speed_rule WHERE expire_time > 0 AND expire_time <= ?",
        nowMs,
      )
      .toArray();
    if (dueRows.length === 0) return 0;

    const affectedTunnels = new Set<number>();
    for (const r of dueRows) affectedTunnels.add(Number(r.tunnel_id));
    const affectedNodes = collectEntryNodesForTunnels(deps.db, affectedTunnels);

    // speedNowMs=0 让 before 快照包含刚刚到期的规则，确保 pushChanges 精确下发移除/回退指令
    const before = desiredStates(deps.db, affectedNodes, undefined, 0);
    deps.db.sql.exec(
      "DELETE FROM tunnel_speed_rule WHERE expire_time > 0 AND expire_time <= ?",
      nowMs,
    );
    const after = desiredStates(deps.db, affectedNodes, undefined, nowMs);
    const errs = await pushChanges(deps.messenger, before, after);
    if (errs.length > 0) {
      console.error(JSON.stringify({ event: "speed_expire_sync_failed", errs }));
    }
    return dueRows.length;
  });
}

export function handleSpeedUsers(db: PanelDB): R {
  const users = db.listUsers("ORDER BY role_id ASC, id ASC");
  return ok(
    users.map((u) => ({
      id: u.id,
      user: u.user,
      roleId: u.roleId,
      speedLimit: u.speedLimit,
      status: u.status,
      expTime: u.expTime,
    })),
  );
}

export async function handleSpeedList(deps: ForwardRouteDeps): Promise<R> {
  await cleanupExpiredSpeedRules(deps);
  const tunnels = deps.db.listTunnels("ORDER BY id ASC");
  const usersById = new Map<number, UserRow>();
  for (const u of deps.db.listUsers("ORDER BY role_id ASC, id ASC")) {
    usersById.set(u.id, u);
  }
  const rulesByTunnel = new Map<number, ReturnType<PanelDB["listTunnelSpeedRules"]>>();
  for (const r of deps.db.listTunnelSpeedRules("ORDER BY id ASC")) {
    const arr = rulesByTunnel.get(r.tunnelId) ?? [];
    arr.push(r);
    rulesByTunnel.set(r.tunnelId, arr);
  }

  const cards = tunnels.map((t) => {
    const rawRules = rulesByTunnel.get(t.id) ?? [];
    const rules = rawRules
      .filter((r) => usersById.has(r.userId))
      .map((r) => {
        const u = usersById.get(r.userId)!;
        const userGlobalSpeed = u.roleId !== 0 && u.speedLimit > 0 ? u.speedLimit : 0;
        const effectiveSpeed = userGlobalSpeed > 0 ? Math.min(userGlobalSpeed, r.speed) : r.speed;
        return {
          id: r.id,
          tunnelId: r.tunnelId,
          userId: r.userId,
          userName: u.user,
          roleId: u.roleId,
          userGlobalSpeed,
          speed: r.speed,
          effectiveSpeed,
          cappedByGlobal: userGlobalSpeed > 0 && r.speed > userGlobalSpeed,
          expireTime: r.expireTime,
        };
      });
    return {
      tunnelId: t.id,
      tunnelName: t.name,
      tunnelType: t.type,
      tunnelStatus: t.status,
      rules,
    };
  });
  return ok(cards);
}

export async function handleTunnelSpeedSave(
  deps: ForwardRouteDeps,
  body: Record<string, unknown>,
): Promise<R> {
  const tunnelIdNum = parseNum(body.tunnelId);
  notNull(tunnelIdNum, "隧道ID不能为空");
  const tunnelId = numInt(tunnelIdNum);
  const rawRules = Array.isArray(body.rules) ? body.rules : [];

  const now = Date.now();
  const parsed: Array<{ userId: number; speed: number; expireTime: number }> = [];
  const seenUsers = new Set<number>();

  for (const item of rawRules) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return fail("限速条目格式错误");
    }
    const m = item as Record<string, unknown>;
    const uidNum = parseNum(m.userId);
    const speedNum = parseNum(m.speed);
    const expNum = parseNum(m.expireTime);
    notNull(uidNum, "用户不能为空");
    notNull(speedNum, "限速值不能为空");
    const uid = numInt(uidNum);
    if (seenUsers.has(uid)) {
      return fail("同一隧道内同一用户只能设置一条限速规则");
    }
    if (!deps.db.getUser(uid)) {
      return fail(`用户(ID:${uid})不存在`);
    }
    const roundedSpeed = Math.round(speedNum.v);
    if (!Number.isFinite(speedNum.v) || Math.abs(speedNum.v - roundedSpeed) > 1e-9 || roundedSpeed < 1) {
      return fail("限速值必须为 ≥1 的整数（单位 Mbps）");
    }
    if (roundedSpeed > 100_000) {
      return fail("限速值不能超过 100000 Mbps");
    }
    const exp = expNum.valid ? Math.max(0, numInt(expNum)) : 0;
    if (exp > 0 && exp <= now) {
      return fail("到期时间必须晚于当前北京时间");
    }
    seenUsers.add(uid);
    parsed.push({ userId: uid, speed: roundedSpeed, expireTime: exp });
  }

  return deps.withLock(async () => {
    if (!deps.db.getTunnel(tunnelId)) {
      return fail("隧道不存在");
    }
    const affectedNodes = collectEntryNodesForTunnels(deps.db, [tunnelId]);
    const before = desiredStates(deps.db, affectedNodes, undefined, 0);

    deps.db.sql.exec("DELETE FROM tunnel_speed_rule WHERE tunnel_id = ?", tunnelId);
    const saveNow = Date.now();
    for (const r of parsed) {
      deps.db.sql.exec(
        `INSERT INTO tunnel_speed_rule (tunnel_id, user_id, speed, expire_time, created_time, updated_time)
         VALUES (?, ?, ?, ?, ?, ?)`,
        tunnelId,
        r.userId,
        r.speed,
        r.expireTime,
        saveNow,
        saveNow,
      );
    }

    const after = desiredStates(deps.db, affectedNodes, undefined, saveNow);
    const errs = await pushChanges(deps.messenger, before, after);
    await deps.onSpeedRulesChanged?.();
    if (errs.length > 0) {
      return fail(`隧道限速已保存，但部分节点同步失败（重连后自动恢复）：${errs.join("；")}`);
    }
    return ok();
  });
}

// ---------- Sub-Store 订阅信息 ----------

export function handleOpenSubStore(
  db: PanelDB,
  url: URL,
): { r?: R; text?: string; header?: string } {
  const user = url.searchParams.get("user") ?? "";
  const pwd = url.searchParams.get("pwd") ?? "";
  const tunnel = url.searchParams.get("tunnel") || "-1";
  if (!user) return { r: fail("用户不能为空") };
  if (!pwd) return { r: fail("密码不能为空") };
  const u = db.getUserByName(user);
  if (!u || u.pwd !== md5Hex(pwd)) return { r: fail("鉴权失败") };

  const fmt = (upload: number, download: number, total: number, expire: number) =>
    `upload=${download}; download=${upload}; total=${total}; expire=${expire}`;

  let value: string;
  if (tunnel === "-1") {
    value = fmt(u.outFlow, u.inFlow, u.flow * BYTES_PER_GB, Math.floor(u.expTime / 1000));
  } else {
    if (!/^-?\d+$/.test(tunnel)) return { r: fail("隧道不存在") };
    const ut = db.getUserTunnelById(parseInt(tunnel, 10));
    if (!ut || ut.userId !== u.id) return { r: fail("隧道不存在") };
    value = fmt(ut.outFlow, ut.inFlow, ut.flow * BYTES_PER_GB, Math.floor(ut.expTime / 1000));
  }
  return { text: value, header: value };
}

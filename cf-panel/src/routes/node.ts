import type { AgentMessenger } from "../agent/commands";
import {
  duePausedNodeIds,
  isNodePaused,
  loadNodePauseMap,
  nodePausedUntil,
  saveNodePauseMap,
} from "../agent/node-pause";
import {
  buildTrafficPauseView,
  computeTrafficCycleWindow,
  formatBeijingDateStr,
  loadNodeTrafficPauseMap,
  type NodeTrafficPausePolicy,
  policyLimitBytes,
  policyUsedBytes,
  rolloverPolicyIfNeeded,
  saveNodeTrafficPauseMap,
  type TrafficPauseCountMode,
  type TrafficPauseCycleType,
} from "../agent/node-traffic-pause";
import {
  clearNodesSyncDirty,
  desiredStates,
  forceSyncNodeStates,
  loadDirtySyncNodes,
  markNodesSyncDirty,
  pushChanges,
} from "../agent/reconcile";
import { newFingerprint, simpleUUID } from "../crypto";
import type { ChainTunnelRow, ForwardPortRow, NodeRow, PanelDB } from "../db/queries";
import { FINGERPRINT_KEY, FINGERPRINT_RE } from "../db/schema";
import {
  isPort443Eligible,
  isTls443Protocol,
  normalizeProtocol,
  pickRandomReliablePort,
} from "../utils/tunnel-port";
import {
  fail,
  notBlank,
  notNull,
  numInt,
  numPtr,
  ok,
  paramInt,
  paramStr,
  parseNum,
  parsePorts,
  parseStr,
  processServerAddress,
  type R,
  strPtr,
  throwBiz,
  validatePortRange,
} from "../utils/validation";

export interface NodeRouteDeps {
  db: PanelDB;
  messenger: AgentMessenger;
  releaseRepo: string;
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  deleteTunnelInternal(tunnelId: number): Promise<void>;
  onPauseChanged?: () => Promise<void>;
  onTrafficPauseChanged?: () => Promise<void> | void;
  onNodeDeleted?: (nodeId: number) => void;
  onNodeIpChanged?: (nodeId: number, newIp: string) => Promise<string[]>;
}

function normalizeInIpList(raw: string | null | undefined): string {
  return (raw ?? "")
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(",");
}

export function handleNodeCreate(db: PanelDB, body: Record<string, unknown>): R {
  const name = parseStr(body.name);
  const serverIp = parseStr(body.serverIp);
  const port = parseStr(body.port);
  const interfaceName = parseStr(body.interfaceName);
  notBlank(name, "节点名称不能为空");
  notBlank(serverIp, "服务器ip不能为空");
  notBlank(port, "可用端口不能为空");
  validatePortRange(port.v);
  const now = Date.now();
  db.sql.exec(
    `INSERT INTO node (name, secret, server_ip, port, interface_name, created_time, updated_time, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
    name.v,
    simpleUUID(),
    serverIp.v,
    port.v,
    strPtr(interfaceName),
    now,
    now,
  );
  return ok();
}

export interface NodeTelemetrySnapshot {
  cpuUsage: number;
  memoryUsage: number;
  uploadTraffic: number;
  downloadTraffic: number;
  uploadSpeed: number;
  downloadSpeed: number;
  uptime: number;
  /** 最近一帧网卡原始累计字节（用于识别重启归零、计算网速与驱动周期流量暂停） */
  rawUploadTraffic?: number;
  rawDownloadTraffic?: number;
  /** 历次 VPS 重启前已固化的历史累计偏移（bytes） */
  trafficOffsetUp?: number;
  trafficOffsetDown?: number;
}

const NODE_LAST_TELEMETRY_KEY = "node_last_telemetry";

export function loadNodeTelemetryMap(db: PanelDB): Map<number, NodeTelemetrySnapshot> {
  const map = new Map<number, NodeTelemetrySnapshot>();
  const raw = db.getSetting(NODE_LAST_TELEMETRY_KEY);
  if (!raw) return map;
  try {
    const obj = JSON.parse(raw) as Record<string, Partial<NodeTelemetrySnapshot>>;
    if (!obj || typeof obj !== "object") return map;
    for (const [k, v] of Object.entries(obj)) {
      const id = parseInt(k, 10);
      if (!Number.isFinite(id) || id <= 0 || !v || typeof v !== "object") continue;
      const up = Number.isFinite(Number(v.uploadTraffic)) ? Number(v.uploadTraffic) : 0;
      const down = Number.isFinite(Number(v.downloadTraffic)) ? Number(v.downloadTraffic) : 0;
      const rawUp = Number.isFinite(Number(v.rawUploadTraffic)) ? Number(v.rawUploadTraffic) : up;
      const rawDown = Number.isFinite(Number(v.rawDownloadTraffic)) ? Number(v.rawDownloadTraffic) : down;
      const offUp = Number.isFinite(Number(v.trafficOffsetUp)) ? Number(v.trafficOffsetUp) : 0;
      const offDown = Number.isFinite(Number(v.trafficOffsetDown)) ? Number(v.trafficOffsetDown) : 0;
      map.set(id, {
        cpuUsage: Number.isFinite(Number(v.cpuUsage)) ? Number(v.cpuUsage) : 0,
        memoryUsage: Number.isFinite(Number(v.memoryUsage)) ? Number(v.memoryUsage) : 0,
        uploadTraffic: up,
        downloadTraffic: down,
        uploadSpeed: Number.isFinite(Number(v.uploadSpeed)) ? Number(v.uploadSpeed) : 0,
        downloadSpeed: Number.isFinite(Number(v.downloadSpeed)) ? Number(v.downloadSpeed) : 0,
        uptime: Number.isFinite(Number(v.uptime)) ? Number(v.uptime) : 0,
        rawUploadTraffic: rawUp,
        rawDownloadTraffic: rawDown,
        trafficOffsetUp: offUp,
        trafficOffsetDown: offDown,
      });
    }
  } catch {
    // 忽略损坏快照
  }
  return map;
}

export function saveNodeTelemetryMap(db: PanelDB, map: Map<number, NodeTelemetrySnapshot>): void {
  const obj: Record<string, NodeTelemetrySnapshot> = {};
  for (const [id, snap] of map.entries()) {
    obj[String(id)] = snap;
  }
  db.setSetting(NODE_LAST_TELEMETRY_KEY, JSON.stringify(obj));
}

function computePauseReason(
  paused: boolean,
  pausedUntilVal: number | null,
  trafficPolicy?: NodeTrafficPausePolicy | null,
): "traffic" | "timed" | "permanent" | null {
  if (!paused) return null;
  if (
    trafficPolicy?.enabled &&
    trafficPolicy.cycleStartMs > 0 &&
    trafficPolicy.triggeredCycleStartMs === trafficPolicy.cycleStartMs
  ) {
    return "traffic";
  }
  return pausedUntilVal === 0 ? "permanent" : "timed";
}

export function handleNodeList(
  db: PanelDB,
  telemetryMap?: Map<number, NodeTelemetrySnapshot>,
  trafficPauseMap?: Record<number, NodeTrafficPausePolicy>,
): R {
  const pausedMap = loadNodePauseMap(db);
  const effectiveTelemetry = telemetryMap ?? loadNodeTelemetryMap(db);
  const effectiveTraffic = trafficPauseMap ?? loadNodeTrafficPauseMap(db);
  const nowMs = Date.now();
  const list = db.listNodes("ORDER BY status DESC").map((n) => {
    const paused = isNodePaused(pausedMap, n.id, nowMs);
    const pausedUntil = nodePausedUntil(pausedMap, n.id, nowMs);
    const tpView = buildTrafficPauseView(effectiveTraffic[n.id], nowMs);
    return {
      ...n,
      secret: null,
      paused,
      pausedUntil,
      autoSkipped: !paused && n.status !== 1,
      pauseReason: computePauseReason(paused, pausedUntil, tpView),
      trafficPause: tpView,
      systemInfo: effectiveTelemetry.get(n.id) ?? null,
    };
  });
  return ok(list);
}

/**
 * 节点意外离线 / 重新上线时的隧道自动跳过与自动恢复调度（始终生效）：
 * - 离线时：立即将节点从所有关联隧道的上游转发链中摘除（不影响手动暂停标记）；
 * - 上线时：若节点未被手动/定时/流量暂停，先补偿同步离线期间遗漏的配置（若 dirty），再立即恢复回上游转发链；
 * - 若节点正处于手动/定时/流量暂停状态，上线时严格保持暂停，绝不误恢复。
 */
export async function syncNodeAvailabilityRouting(
  deps: NodeRouteDeps,
  nodeId: number,
  becameOnline: boolean,
): Promise<void> {
  await deps.withLock(async () => {
    const node = deps.db.getNode(nodeId);
    if (!node) return;

    const pausedMap = loadNodePauseMap(deps.db);
    const nowMs = Date.now();
    // 若节点被手动/定时/流量暂停，其上线/离线不影响上游路由（始终维持人工/配额暂停）
    if (isNodePaused(pausedMap, nodeId, nowMs)) return;

    const otherNodes = deps.db.relatedNodeIds(nodeId).filter((nid) => nid !== nodeId);
    if (otherNodes.length === 0) return;

    const failedIds = new Set<number>();
    if (becameOnline) {
      // 若该节点在离线期间错过隧道/端口/协议变更，切回流量前先将其自身配置同步就绪
      const dirtyBefore = loadDirtySyncNodes(deps.db);
      if (dirtyBefore.has(nodeId) && deps.messenger.nodeOnline(nodeId)) {
        const selfWant = desiredStates(deps.db, [nodeId]);
        const selfRes = await forceSyncNodeStates(deps.messenger, [node], selfWant);
        if (selfRes[0]?.status === "synced") {
          clearNodesSyncDirty(deps.db, [nodeId]);
        } else if (selfRes[0]?.status === "failed") {
          failedIds.add(nodeId);
        }
      }
    }

    const before = becameOnline
      ? desiredStates(deps.db, otherNodes, undefined, nowMs, {
          forceOfflineIds: new Set([nodeId]),
        })
      : desiredStates(deps.db, otherNodes, undefined, nowMs, {
          forceOnlineIds: new Set([nodeId]),
        });
    const after = desiredStates(deps.db, otherNodes, undefined, nowMs);
    const pausedSkipIds = new Set<number>(
      otherNodes.filter((nid) => isNodePaused(pausedMap, nid, nowMs)),
    );
    await pushChanges(deps.messenger, before, after, undefined, failedIds, pausedSkipIds);

    const dirtyToMark = new Set<number>([...failedIds, ...pausedSkipIds]);
    const okIds = otherNodes.filter(
      (nid) => !pausedSkipIds.has(nid) && deps.messenger.nodeOnline(nid) && !failedIds.has(nid),
    );
    if (dirtyToMark.size > 0) markNodesSyncDirty(deps.db, dirtyToMark);
    if (okIds.length > 0) clearNodesSyncDirty(deps.db, okIds);
  });
}

/** 暂停节点：仅在面板侧调度（上游摘除该节点路由、整段均暂停时同步暂停入口转发），不对被暂停节点本身下发操作；离线/关机同样可用 */
export async function handleNodePause(
  deps: NodeRouteDeps,
  body: Record<string, unknown>,
): Promise<R> {
  const id = paramInt(body, "id");
  const permanent = body.permanent === true || body.permanent === 1 || body.permanent === "true";
  let until = 0;
  if (!permanent) {
    const resumeAt = parseNum(body.resumeAt);
    if (!resumeAt.valid) {
      return fail("请指定自动恢复时间或选择永久暂停");
    }
    until = Math.trunc(resumeAt.v);
    const now = Date.now();
    if (until <= now + 10_000) {
      return fail("自动恢复时间必须晚于当前时间");
    }
    if (until > now + 5 * 365 * 86_400_000) {
      return fail("定时恢复时间不能超过 5 年，如需长期暂停请选择永久暂停");
    }
  }

  const res = await deps.withLock(async () => {
    const node = deps.db.getNode(id);
    if (!node) return fail("节点不存在");
    // 仅同步关联的其他节点（上游/入口），不对被暂停的节点本身做任何改动
    const otherNodes = deps.db.relatedNodeIds(id).filter((nid) => nid !== id);
    const before = desiredStates(deps.db, otherNodes);
    const pausedMap = loadNodePauseMap(deps.db);
    pausedMap[id] = until;
    saveNodePauseMap(deps.db, pausedMap);
    const pausedSkipIds = new Set<number>(
      otherNodes.filter((nid) => isNodePaused(pausedMap, nid, Date.now())),
    );
    const failedIds = new Set<number>();
    const errs = await pushChanges(
      deps.messenger,
      before,
      desiredStates(deps.db, otherNodes),
      undefined,
      failedIds,
      pausedSkipIds,
    );
    const dirtyToMark = new Set<number>([...failedIds, ...pausedSkipIds]);
    const okIds = otherNodes.filter(
      (nid) => !pausedSkipIds.has(nid) && deps.messenger.nodeOnline(nid) && !failedIds.has(nid),
    );
    if (dirtyToMark.size > 0) markNodesSyncDirty(deps.db, dirtyToMark);
    if (okIds.length > 0) clearNodesSyncDirty(deps.db, okIds);
    if (errs.length > 0) {
      return fail(`节点已标记暂停，但部分关联节点路由同步失败（后台将自动重试，重连也会自动对账）：${errs.join("；")}`);
    }
    return ok({ id, paused: true, pausedUntil: until });
  });
  if (deps.onPauseChanged) {
    await deps.onPauseChanged();
  }
  return res;
}

/** 恢复节点：清除暂停标记，立即将流量从上游/入口重新导向该节点（无需改动该节点本身） */
export async function handleNodeResume(
  deps: NodeRouteDeps,
  body: Record<string, unknown>,
): Promise<R> {
  const id = paramInt(body, "id");
  let trafficUpdated = false;
  const res = await deps.withLock(async () => {
    const node = deps.db.getNode(id);
    if (!node) return fail("节点不存在");
    const otherNodes = deps.db.relatedNodeIds(id).filter((nid) => nid !== id);
    const before = desiredStates(deps.db, otherNodes);
    const pausedMap = loadNodePauseMap(deps.db);
    delete pausedMap[id];
    saveNodePauseMap(deps.db, pausedMap);

    // 若该节点因本周期流量超限被暂停，管理员手动恢复后对本周期放行（下周期自动重新生效），防止瞬间再次自动暂停
    const tpMap = loadNodeTrafficPauseMap(deps.db);
    const tp = tpMap[id];
    if (tp && tp.enabled) {
      const now = Date.now();
      rolloverPolicyIfNeeded(tp, now);
      if (tp.triggeredCycleStartMs === tp.cycleStartMs && tp.cycleStartMs > 0) {
        tp.bypassCycleStartMs = tp.cycleStartMs;
        tp.triggeredCycleStartMs = 0;
        tp.updatedAt = now;
        saveNodeTrafficPauseMap(deps.db, tpMap);
        trafficUpdated = true;
      }
    }

    // 若该节点在暂停期间错过隧道/配置修改（被记脏），恢复切流前先将其自身配置拉齐，确保监听端口/协议就绪再切入上游路由
    const errs: string[] = [];
    const dirtyBefore = loadDirtySyncNodes(deps.db);
    const failedIds = new Set<number>();
    if (dirtyBefore.has(id) && deps.messenger.nodeOnline(id)) {
      const selfWant = desiredStates(deps.db, [id]);
      const selfRes = await forceSyncNodeStates(deps.messenger, [node], selfWant);
      if (selfRes[0]?.status === "synced") {
        clearNodesSyncDirty(deps.db, [id]);
      } else if (selfRes[0]?.status === "failed") {
        failedIds.add(id);
        errs.push(`节点${id} 恢复前补偿同步失败: ${selfRes[0].message}`);
      }
    }

    const pausedSkipIds = new Set<number>(
      otherNodes.filter((nid) => isNodePaused(pausedMap, nid, Date.now())),
    );
    errs.push(
      ...(await pushChanges(
        deps.messenger,
        before,
        desiredStates(deps.db, otherNodes),
        undefined,
        failedIds,
        pausedSkipIds,
      )),
    );
    const dirtyToMark = new Set<number>([...failedIds, ...pausedSkipIds]);
    const okIds = otherNodes.filter(
      (nid) => !pausedSkipIds.has(nid) && deps.messenger.nodeOnline(nid) && !failedIds.has(nid),
    );
    if (dirtyToMark.size > 0) markNodesSyncDirty(deps.db, dirtyToMark);
    if (okIds.length > 0) clearNodesSyncDirty(deps.db, okIds);
    if (errs.length > 0) {
      return fail(`节点已标记恢复，但部分关联节点路由同步失败（后台将自动重试，重连也会自动对账）：${errs.join("；")}`);
    }
    return ok({ id, paused: false, pausedUntil: null });
  });
  if (trafficUpdated && deps.onTrafficPauseChanged) {
    await deps.onTrafficPauseChanged();
  }
  if (deps.onPauseChanged) {
    await deps.onPauseChanged();
  }
  return res;
}

/** 节点周期流量自动暂停配置保存（支持自然月 / 每月指定日 / 自然周 / 自定义天数，全程按北京时间 UTC+8 计算） */
export async function handleNodeTrafficPauseSave(
  deps: NodeRouteDeps,
  body: Record<string, unknown>,
  telemetryMap?: Map<number, NodeTelemetrySnapshot>,
): Promise<R> {
  const id = paramInt(body, "id");
  const enabled = body.enabled === true || body.enabled === 1 || body.enabled === "true";

  const rawCycleType = String(body.cycleType ?? "natural_month").trim();
  const cycleType: TrafficPauseCycleType =
    rawCycleType === "monthly_day" ||
    rawCycleType === "weekly" ||
    rawCycleType === "custom_days"
      ? rawCycleType
      : "natural_month";

  const rawCountMode = String(body.countMode ?? "both").trim();
  const countMode: TrafficPauseCountMode =
    rawCountMode === "up" || rawCountMode === "down" ? rawCountMode : "both";

  const resetDayNum = parseNum(body.resetDay);
  const resetDay = resetDayNum.valid ? Math.trunc(resetDayNum.v) : 1;
  if (cycleType === "monthly_day" && (resetDay < 1 || resetDay > 31)) {
    return fail("每月重置日必须在 1–31 号之间");
  }

  const cycleDaysNum = parseNum(body.cycleDays);
  const cycleDays = cycleDaysNum.valid ? Math.trunc(cycleDaysNum.v) : 30;
  if (cycleType === "custom_days" && (cycleDays < 1 || cycleDays > 365)) {
    return fail("自定义周期天数必须在 1–365 天之间");
  }

  const resetHourNum = parseNum(body.resetHour);
  const resetHour = resetHourNum.valid ? Math.trunc(resetHourNum.v) : 6;
  if (resetHour < 0 || resetHour > 23) {
    return fail("重置小时必须在 0–23 之间（北京时间）");
  }

  const resetMinNum = parseNum(body.resetMinute);
  const resetMinute = resetMinNum.valid ? Math.trunc(resetMinNum.v) : 0;
  if (resetMinute < 0 || resetMinute > 59) {
    return fail("重置分钟必须在 0–59 之间（北京时间）");
  }

  const now = Date.now();
  const rawAnchor = String(body.anchorDate ?? "").trim();
  const anchorDate = /^\d{4}-\d{2}-\d{2}$/.test(rawAnchor) ? rawAnchor : formatBeijingDateStr(now);

  const limitGbNum = parseNum(body.limitGb);
  const limitGb = limitGbNum.valid ? Math.round(limitGbNum.v * 10) / 10 : 1000;
  if (enabled && (!Number.isFinite(limitGb) || limitGb < 1 || limitGb > 1_000_000)) {
    return fail("周期流量上限必须在 1–1000000 GB 之间");
  }

  const offsetNum = parseNum(body.usedOffsetGb);
  const usedOffsetGb = offsetNum.valid ? Math.max(0, Math.round(offsetNum.v * 100) / 100) : 0;
  if (enabled && (!Number.isFinite(usedOffsetGb) || usedOffsetGb > 1_000_000)) {
    return fail("已用流量校准偏移不能超过 1000000 GB");
  }

  const resetCounter = body.resetCounter === true || body.resetCounter === 1;

  let pauseChanged = false;
  const res = await deps.withLock(async () => {
    const node = deps.db.getNode(id);
    if (!node) return fail("节点不存在");

    const curNow = Date.now();
    const tpMap = loadNodeTrafficPauseMap(deps.db, curNow);
    const existing = tpMap[id];
    const pausedMap = loadNodePauseMap(deps.db);
    const snap = telemetryMap?.get(id) ?? null;

    const wasTrafficPaused = Boolean(
      existing?.enabled &&
        existing.cycleStartMs > 0 &&
        existing.triggeredCycleStartMs === existing.cycleStartMs &&
        pausedMap[id] !== undefined,
    );

    const win = computeTrafficCycleWindow(
      { cycleType, resetDay, cycleDays, anchorDate, resetHour, resetMinute },
      curNow,
    );

    // 若旧规则本身仍在有效周期内且未主动点“清零”，修改限额、账单日、周期类型、重置时刻或开关后一律保留并合并历史已用流量
    const existingActiveCycle = Boolean(
      existing && (existing.cycleEndMs <= 0 || curNow < existing.cycleEndMs),
    );
    const keepCounters = !resetCounter && existingActiveCycle;
    const keepSampleBaseline = keepCounters && Boolean(existing?.enabled);

    const nextPolicy: NodeTrafficPausePolicy = {
      enabled,
      cycleType,
      resetDay: cycleType === "monthly_day" ? resetDay : 1,
      cycleDays,
      anchorDate,
      resetHour,
      resetMinute,
      countMode,
      limitGb: Math.max(1, limitGb),
      usedOffsetGb,
      cycleStartMs: win.cycleStartMs,
      cycleEndMs: win.cycleEndMs,
      usedUpBytes: keepCounters ? existing!.usedUpBytes : 0,
      usedDownBytes: keepCounters ? existing!.usedDownBytes : 0,
      lastSampleUpBytes: keepSampleBaseline
        ? existing!.lastSampleUpBytes
        : Math.max(0, Math.trunc(snap?.rawUploadTraffic ?? snap?.uploadTraffic ?? 0)),
      lastSampleDownBytes: keepSampleBaseline
        ? existing!.lastSampleDownBytes
        : Math.max(0, Math.trunc(snap?.rawDownloadTraffic ?? snap?.downloadTraffic ?? 0)),
      lastSampleUptime: keepSampleBaseline
        ? existing!.lastSampleUptime
        : Math.max(0, Math.trunc(snap?.uptime ?? 0)),
      triggeredCycleStartMs: 0,
      bypassCycleStartMs: 0,
      updatedAt: curNow,
    };

    const otherNodes = deps.db.relatedNodeIds(id).filter((nid) => nid !== id);
    let syncErrs: string[] = [];

    if (!enabled) {
      tpMap[id] = nextPolicy;
      saveNodeTrafficPauseMap(deps.db, tpMap);
      // 若之前是因流量超限被自动暂停的，关闭规则后自动恢复节点
      if (wasTrafficPaused) {
        const before = desiredStates(deps.db, otherNodes);
        delete pausedMap[id];
        saveNodePauseMap(deps.db, pausedMap);
        syncErrs = await pushChanges(deps.messenger, before, desiredStates(deps.db, otherNodes));
        pauseChanged = true;
      }
    } else {
      const exceeded = policyUsedBytes(nextPolicy) >= policyLimitBytes(nextPolicy);
      if (exceeded) {
        nextPolicy.triggeredCycleStartMs = nextPolicy.cycleStartMs;
        tpMap[id] = nextPolicy;
        saveNodeTrafficPauseMap(deps.db, tpMap);
        // 若当前尚未永久暂停，则按周期重置时间自动暂停
        if (pausedMap[id] !== 0 && pausedMap[id] !== nextPolicy.cycleEndMs) {
          const before = desiredStates(deps.db, otherNodes);
          pausedMap[id] = nextPolicy.cycleEndMs;
          saveNodePauseMap(deps.db, pausedMap);
          syncErrs = await pushChanges(deps.messenger, before, desiredStates(deps.db, otherNodes));
          pauseChanged = true;
        }
      } else {
        tpMap[id] = nextPolicy;
        saveNodeTrafficPauseMap(deps.db, tpMap);
        // 调高上限或清零后未超限：若此前是因流量超限暂停的，立即自动恢复
        if (wasTrafficPaused) {
          const before = desiredStates(deps.db, otherNodes);
          delete pausedMap[id];
          saveNodePauseMap(deps.db, pausedMap);
          syncErrs = await pushChanges(deps.messenger, before, desiredStates(deps.db, otherNodes));
          pauseChanged = true;
        }
      }
    }

    const finalPaused = isNodePaused(pausedMap, id, curNow);
    const finalUntil = nodePausedUntil(pausedMap, id, curNow);
    const view = buildTrafficPauseView(nextPolicy, curNow);
    if (syncErrs.length > 0) {
      return fail(
        `流量暂停规则已保存，但部分关联节点路由同步失败（重连后自动生效）：${syncErrs.join("；")}`,
      );
    }
    return ok({
      id,
      paused: finalPaused,
      pausedUntil: finalUntil,
      pauseReason: computePauseReason(finalPaused, finalUntil, view),
      trafficPause: view,
    });
  });

  if (deps.onTrafficPauseChanged) {
    await deps.onTrafficPauseChanged();
  }
  if (pauseChanged && deps.onPauseChanged) {
    await deps.onPauseChanged();
  }
  return res;
}

/** 节点周期流量达到上限时由实时监控自动触发暂停（恢复时刻 = 下一周期北京时间重置点） */
export async function autoPauseNodeByTraffic(
  deps: NodeRouteDeps,
  nodeId: number,
  resumeAt: number,
): Promise<boolean> {
  let didPause = false;
  await deps.withLock(async () => {
    if (!deps.db.getNode(nodeId)) return;
    const pausedMap = loadNodePauseMap(deps.db);
    // 已是永久暂停(0)或已有更晚的恢复时间则保持现状
    if (pausedMap[nodeId] === 0 || (pausedMap[nodeId] !== undefined && pausedMap[nodeId] >= resumeAt)) {
      return;
    }
    const otherNodes = deps.db.relatedNodeIds(nodeId).filter((nid) => nid !== nodeId);
    const before = desiredStates(deps.db, otherNodes);
    pausedMap[nodeId] = resumeAt;
    saveNodePauseMap(deps.db, pausedMap);
    const errs = await pushChanges(deps.messenger, before, desiredStates(deps.db, otherNodes));
    didPause = true;
    console.log(
      JSON.stringify({
        event: "node_traffic_auto_pause",
        nodeId,
        resumeAt,
        failed: errs.length,
        errs: errs.length > 0 ? errs : undefined,
      }),
    );
  });
  if (didPause && deps.onPauseChanged) {
    await deps.onPauseChanged();
  }
  return didPause;
}

/** 定时巡检所有启用了周期流量暂停的节点：到达北京时间周期重置点后自动滚转清零 */
export function rolloverTrafficPauseCycles(
  db: PanelDB,
  telemetryMap?: Map<number, NodeTelemetrySnapshot>,
  nowMs = Date.now(),
): number {
  const tpMap = loadNodeTrafficPauseMap(db, nowMs);
  let rolled = 0;
  for (const [k, policy] of Object.entries(tpMap)) {
    if (!policy.enabled) continue;
    const id = Number(k);
    if (rolloverPolicyIfNeeded(policy, nowMs, telemetryMap?.get(id) ?? null)) {
      rolled++;
    }
  }
  if (rolled > 0) {
    saveNodeTrafficPauseMap(db, tpMap);
  }
  return rolled;
}

/** 定时扫描并自动恢复已到达恢复时间的节点（无到期节点时零写开销直接返回） */
export async function resumeDuePausedNodes(deps: NodeRouteDeps): Promise<number> {
  const now = Date.now();
  const quick = loadNodePauseMap(deps.db);
  if (duePausedNodeIds(quick, now).length === 0) {
    return 0;
  }

  let resumed = 0;
  await deps.withLock(async () => {
    const curNow = Date.now();
    const pausedMap = loadNodePauseMap(deps.db);
    const dueIds = duePausedNodeIds(pausedMap, curNow);
    if (dueIds.length === 0) return;

    const dueSet = new Set(dueIds);
    const affected = new Set<number>();
    for (const id of dueIds) {
      for (const rid of deps.db.relatedNodeIds(id)) {
        if (!dueSet.has(rid)) affected.add(rid);
      }
    }
    const related = Array.from(affected);
    // 计算恢复前的期望状态：显式将到期节点标为暂停态，仅通知关联上游/入口节点回切路由
    const before = desiredStates(deps.db, related, dueSet);

    for (const id of dueIds) {
      delete pausedMap[id];
    }
    saveNodePauseMap(deps.db, pausedMap);
    resumed = dueIds.length;

    // 若到期恢复的节点在暂停期间有配置变动（脏标记），切回流量前先同步其自身配置
    const dirtyBefore = loadDirtySyncNodes(deps.db);
    const dirtyResumedNodes = dueIds
      .filter((id) => dirtyBefore.has(id) && deps.messenger.nodeOnline(id))
      .map((id) => deps.db.getNode(id))
      .filter((n): n is NodeRow => Boolean(n));
    if (dirtyResumedNodes.length > 0) {
      const selfWant = desiredStates(
        deps.db,
        dirtyResumedNodes.map((n) => n.id),
      );
      const selfRes = await forceSyncNodeStates(deps.messenger, dirtyResumedNodes, selfWant);
      const okSelf = selfRes.filter((r) => r.status === "synced").map((r) => r.nodeId);
      if (okSelf.length > 0) clearNodesSyncDirty(deps.db, okSelf);
    }

    const pausedSkipIds = new Set<number>(
      related.filter((nid) => isNodePaused(pausedMap, nid, curNow)),
    );
    const after = desiredStates(deps.db, related);
    const failedIds = new Set<number>();
    const errs = await pushChanges(deps.messenger, before, after, undefined, failedIds, pausedSkipIds);
    const dirtyToMark = new Set<number>([...failedIds, ...pausedSkipIds]);
    const okIds = related.filter(
      (nid) => !pausedSkipIds.has(nid) && deps.messenger.nodeOnline(nid) && !failedIds.has(nid),
    );
    if (dirtyToMark.size > 0) markNodesSyncDirty(deps.db, dirtyToMark);
    if (okIds.length > 0) clearNodesSyncDirty(deps.db, okIds);
    console.log(
      JSON.stringify({
        event: "node_auto_resume",
        nodeIds: dueIds,
        failed: errs.length,
        errs: errs.length > 0 ? errs : undefined,
      }),
    );
  });

  if (resumed > 0 && deps.onPauseChanged) {
    await deps.onPauseChanged();
  }
  return resumed;
}

function planPortMoves(
  db: PanelDB,
  nodeId: number,
  newRange: string,
): { chainMoves: Map<number, number>; portMoves: Map<number, number> } {
  const chainMoves = new Map<number, number>();
  const portMoves = new Map<number, number>();
  const ports = parsePorts(newRange);
  const allowed = new Set<number>(ports);
  const eligible443 = isPort443Eligible(newRange, ports);
  const used = new Set<number>();
  const needChain: ChainTunnelRow[] = [];
  const needPort: ForwardPortRow[] = [];
  const active443Chains: Array<{ chainType: number; protocol: string }> = [];
  let forwardUses443 = false;

  // 先扫描入口转发端口：在范围内的绝对不动，保持原有分配稳定性
  for (const fp of db.listForwardPorts("WHERE node_id = ? ORDER BY id", nodeId)) {
    if (allowed.has(fp.port)) {
      used.add(fp.port);
      if (fp.port === 443) forwardUses443 = true;
    } else {
      needPort.push(fp);
    }
  }

  for (const ct of db.listChains("WHERE node_id = ? ORDER BY id", nodeId)) {
    if (ct.port === null) continue;
    const keep443 =
      ct.port === 443 &&
      ct.chainType !== 1 &&
      isTls443Protocol(ct.protocol) &&
      eligible443 &&
      !forwardUses443;
    if (keep443) {
      used.add(443);
      active443Chains.push({ chainType: ct.chainType, protocol: normalizeProtocol(ct.protocol) });
    } else if (allowed.has(ct.port)) {
      used.add(ct.port);
    } else if (ct.chainType !== 1) {
      needChain.push(ct);
    }
  }

  // 先处理需要迁移的入口转发端口（保留原有顺序分配策略，绝不改变入口规则逻辑）
  const freeForForwards = ports.filter((p) => !used.has(p));
  if (needPort.length > freeForForwards.length) {
    throwBiz(
      `新端口范围不够用：需要重新分配 ${needPort.length} 个转发端口，新范围内只有 ${freeForForwards.length} 个空闲端口`,
    );
  }
  for (let i = 0; i < needPort.length; i++) {
    const p = freeForForwards[i];
    portMoves.set(needPort[i].id, p);
    used.add(p);
    if (p === 443) forwardUses443 = true;
  }

  // 再处理需要迁移的隧道通信端口：TLS 加密协议优先 443（允许同协议出口复用），否则高可靠随机端口
  for (const ct of needChain) {
    if (ct.id === null) continue;
    const proto = normalizeProtocol(ct.protocol);
    const can443 =
      isTls443Protocol(proto) &&
      eligible443 &&
      !forwardUses443 &&
      (active443Chains.length === 0 ||
        (ct.chainType === 3 &&
          active443Chains.every((o) => o.chainType === 3 && o.protocol === proto)));
    if (can443) {
      chainMoves.set(ct.id, 443);
      used.add(443);
      active443Chains.push({ chainType: ct.chainType, protocol: proto });
      continue;
    }
    const picked = pickRandomReliablePort(ports, used);
    if (picked === null) {
      throwBiz(
        `新端口范围不够用：需要重新分配 ${needChain.length} 个隧道端口、${needPort.length} 个转发端口，新范围内空闲端口不足`,
      );
    }
    chainMoves.set(ct.id, picked);
    used.add(picked);
  }

  return { chainMoves, portMoves };
}

export async function handleNodeUpdate(
  deps: NodeRouteDeps,
  body: Record<string, unknown>,
): Promise<R> {
  const id = parseNum(body.id);
  const name = parseStr(body.name);
  const serverIp = parseStr(body.serverIp);
  const port = parseStr(body.port);
  const interfaceName = parseStr(body.interfaceName);
  const http = parseNum(body.http);
  const tls = parseNum(body.tls);
  const socks = parseNum(body.socks);
  const tcpListenAddr = parseStr(body.tcpListenAddr);
  const udpListenAddr = parseStr(body.udpListenAddr);

  notNull(id, "节点ID不能为空");
  notBlank(name, "节点名称不能为空");
  notBlank(serverIp, "服务器ip不能为空");
  notBlank(port, "可用port不能为空");
  validatePortRange(port.v);

  return deps.withLock(async () => {
    const node = deps.db.getNode(numInt(id));
    if (!node) return fail("节点不存在");

    const changed = (n: ReturnType<typeof parseNum>, cur: number) => n.valid && numInt(n) !== cur;
    if (
      node.status === 1 &&
      (changed(http, node.http) || changed(tls, node.tls) || changed(socks, node.socks))
    ) {
      const r = await deps.messenger.sendMsg(
        node.id,
        { http: numPtr(http), tls: numPtr(tls), socks: numPtr(socks) },
        "SetProtocol",
      );
      if (r.msg !== "OK") return fail(r.msg);
    }

    const related = deps.db.relatedNodeIds(node.id);
    const before = desiredStates(deps.db, related);
    const autoInIP = new Set<number>();
    for (const t of deps.db.tunnelsWithEntry(node.id)) {
      const curNorm = normalizeInIpList(t.inIp);
      if (!curNorm || curNorm === normalizeInIpList(deps.db.entryIPs(t.id))) {
        autoInIP.add(t.id);
      }
    }

    const { chainMoves, portMoves } = planPortMoves(deps.db, node.id, port.v);

    const prevServerIp = node.serverIp.trim();
    const nextServerIp = serverIp.v.trim();
    const tcp = tcpListenAddr.valid ? tcpListenAddr.v : node.tcpListenAddr || "0.0.0.0";
    const udp = udpListenAddr.valid ? udpListenAddr.v : node.udpListenAddr || "0.0.0.0";
    const sets = [
      "name = ?",
      "server_ip = ?",
      "port = ?",
      "updated_time = ?",
      "tcp_listen_addr = ?",
      "udp_listen_addr = ?",
    ];
    const args: unknown[] = [name.v, nextServerIp, port.v, Date.now(), tcp, udp];
    for (const [col, v] of [
      ["http", http],
      ["tls", tls],
      ["socks", socks],
    ] as const) {
      if (v.valid) {
        sets.push(`${col} = ?`);
        args.push(numInt(v));
      }
    }
    if (interfaceName.valid) {
      sets.push("interface_name = ?");
      args.push(interfaceName.v);
    }
    args.push(node.id);
    deps.db.sql.exec(`UPDATE node SET ${sets.join(", ")} WHERE id = ?`, ...args);

    for (const [cid, p] of chainMoves.entries()) {
      deps.db.sql.exec("UPDATE chain_tunnel SET port = ? WHERE id = ?", p, cid);
    }
    for (const [fid, p] of portMoves.entries()) {
      deps.db.sql.exec("UPDATE forward_port SET port = ? WHERE id = ?", p, fid);
    }
    for (const tid of autoInIP) {
      deps.db.sql.exec("UPDATE tunnel SET in_ip = ? WHERE id = ?", deps.db.entryIPs(tid), tid);
    }

    const after = desiredStates(deps.db, related);
    const dirtyBefore = loadDirtySyncNodes(deps.db);
    const pausedMap = loadNodePauseMap(deps.db);
    const pauseNow = Date.now();
    const pausedSkipIds = new Set<number>(
      related.filter((nid) => isNodePaused(pausedMap, nid, pauseNow)),
    );
    const failedIds = new Set<number>();
    const errs = await pushChanges(deps.messenger, before, after, undefined, failedIds, pausedSkipIds);

    const dirtyRelatedNodes: NodeRow[] = [];
    for (const nid of related) {
      if (
        !pausedSkipIds.has(nid) &&
        dirtyBefore.has(nid) &&
        !failedIds.has(nid) &&
        deps.messenger.nodeOnline(nid)
      ) {
        const rn = deps.db.getNode(nid);
        if (rn) dirtyRelatedNodes.push(rn);
      }
    }
    if (dirtyRelatedNodes.length > 0) {
      const repairRes = await forceSyncNodeStates(deps.messenger, dirtyRelatedNodes, after);
      for (const rr of repairRes) {
        if (rr.status === "failed") {
          failedIds.add(rr.nodeId);
          errs.push(`节点${rr.nodeId} 补偿同步失败: ${rr.message}`);
        }
      }
    }

    const dirtyToMark = new Set<number>([...failedIds, ...pausedSkipIds]);
    const okIds = related.filter(
      (nid) => !pausedSkipIds.has(nid) && deps.messenger.nodeOnline(nid) && !failedIds.has(nid),
    );
    if (dirtyToMark.size > 0) markNodesSyncDirty(deps.db, dirtyToMark);
    if (okIds.length > 0) clearNodesSyncDirty(deps.db, okIds);

    if (nextServerIp !== prevServerIp && deps.onNodeIpChanged) {
      const dnsErrs = await deps.onNodeIpChanged(node.id, nextServerIp);
      errs.push(...dnsErrs);
    }

    if (errs.length > 0) {
      return fail(
        `节点已保存，但以下配置同步失败（后台将自动重试，节点重连也会自动对账）：${errs.join("；")}`,
      );
    }
    return ok();
  });
}

export async function handleNodeDelete(
  deps: NodeRouteDeps,
  body: Record<string, unknown>,
): Promise<R> {
  const id = paramInt(body, "id");
  return deps.withLock(async () => {
    if (!deps.db.getNode(id)) return fail("节点不存在");
    const rows = deps.db.sql
      .exec<{ tunnel_id: number }>("SELECT DISTINCT tunnel_id FROM chain_tunnel WHERE node_id = ?", id)
      .toArray();
    for (const r of rows) {
      await deps.deleteTunnelInternal(Number(r.tunnel_id));
    }
    deps.db.sql.exec("DELETE FROM node WHERE id = ?", id);
    const pausedMap = loadNodePauseMap(deps.db);
    if (pausedMap[id] !== undefined) {
      delete pausedMap[id];
      saveNodePauseMap(deps.db, pausedMap);
    }
    const tpMap = loadNodeTrafficPauseMap(deps.db);
    if (tpMap[id] !== undefined) {
      delete tpMap[id];
      saveNodeTrafficPauseMap(deps.db, tpMap);
    }
    deps.onNodeDeleted?.(id);
    return ok();
  });
}

export function handleNodeInstall(
  deps: NodeRouteDeps,
  body: Record<string, unknown>,
  requestUrl: string,
): R {
  const id = paramInt(body, "id");
  const node = deps.db.getNode(id);
  if (!node) return fail("节点不存在");
  let ip = deps.db.getConfigValue("ip");
  if (!ip || ip.trim() === "") {
    // 若尚未手填面板地址，自动回落到当前访问的 CF Worker 域名，开箱即用
    try {
      ip = new URL(requestUrl).origin;
    } catch {
      return fail("请先前往「系统配置」设置面板地址");
    }
  }
  const scriptUrl = `https://github.com/${deps.releaseRepo}/releases/latest/download/install.sh`;
  const cmd =
    `(curl -fsSL ${scriptUrl} -o ./install.sh || wget -O ./install.sh ${scriptUrl}) && ` +
    `chmod +x ./install.sh && ./install.sh -a ${processServerAddress(ip)} -s ${node.secret ?? ""} -f ${deps.db.panelFingerprint()}`;
  return ok(cmd);
}

// ---------- 网站配置 & 指纹 ----------

export function handleConfigList(db: PanelDB): R {
  const rows = db.sql.exec<{ name: string; value: string }>("SELECT name, value FROM vite_config").toArray();
  const m: Record<string, string> = {};
  for (const r of rows) m[r.name] = r.value;
  return ok(m);
}

export function handleConfigGet(db: PanelDB, body: Record<string, unknown>): R {
  const name = paramStr(body, "name").trim();
  if (!name) return fail("配置名称不能为空");
  const r = db.sql
    .exec<{ id: number; name: string; value: string; time: number }>(
      "SELECT id, name, value, time FROM vite_config WHERE name = ?",
      name,
    )
    .toArray()[0];
  if (!r) return fail("配置不存在");
  return ok(r);
}

export function handleConfigUpdate(db: PanelDB, body: Record<string, unknown>): R {
  const keys = Object.keys(body);
  if (keys.length === 0) return fail("配置数据不能为空");
  for (const k of keys) {
    if (!k.trim()) continue;
    const v = body[k] === null || body[k] === undefined ? "" : paramStr(body, k);
    db.upsertConfig(k, v);
  }
  return ok();
}

export function handleConfigUpdateSingle(db: PanelDB, body: Record<string, unknown>): R {
  const name = paramStr(body, "name").trim();
  const value = paramStr(body, "value");
  if (!name) return fail("配置名称不能为空");
  if (!value.trim()) return fail("配置值不能为空");
  db.upsertConfig(name, value);
  return ok();
}

export function handleFingerprintGet(db: PanelDB): R {
  return ok({ fingerprint: db.panelFingerprint() });
}

export function handleFingerprintSave(db: PanelDB, body: Record<string, unknown>): R {
  const fpStr = parseStr(body.fingerprint);
  const regenerate = Boolean(body.regenerate);
  let fp = fpStr.v.trim();
  if (regenerate) fp = newFingerprint();
  if (!FINGERPRINT_RE.test(fp)) {
    return fail("指纹必须是 8 位英文字母或数字");
  }
  db.setSetting(FINGERPRINT_KEY, fp);
  return ok({ fingerprint: fp });
}

// ---------- 节点流量上报策略（双触发 + 噪点过滤，实时下发所有在线节点） ----------

export const FLOW_POLICY_INTERVAL_KEY = "flow_report_interval_min";
export const FLOW_POLICY_THRESHOLD_KEY = "flow_report_threshold_mb";
export const FLOW_POLICY_MIN_KB_KEY = "flow_report_min_kb";

export const DEFAULT_FLOW_INTERVAL_MIN = 10;
export const DEFAULT_FLOW_THRESHOLD_MB = 1024;
export const DEFAULT_FLOW_MIN_KB = 64;

export interface FlowReportPolicy {
  intervalMin: number;
  thresholdMb: number;
  minKb: number;
  flowIntervalSec: number;
  flowThresholdBytes: number;
  flowMinBytes: number;
}

function parseIntSetting(raw: string, fallback: number, min: number, max: number): number {
  const t = raw.trim();
  if (t === "" || !/^\d+$/.test(t)) return fallback;
  const n = parseInt(t, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function loadFlowReportPolicy(db: PanelDB): FlowReportPolicy {
  const intervalMin = parseIntSetting(
    db.getSetting(FLOW_POLICY_INTERVAL_KEY),
    DEFAULT_FLOW_INTERVAL_MIN,
    1,
    60,
  );
  const thresholdMb = parseIntSetting(
    db.getSetting(FLOW_POLICY_THRESHOLD_KEY),
    DEFAULT_FLOW_THRESHOLD_MB,
    0,
    102400,
  );
  const minKb = parseIntSetting(db.getSetting(FLOW_POLICY_MIN_KB_KEY), DEFAULT_FLOW_MIN_KB, 0, 10240);
  return {
    intervalMin,
    thresholdMb,
    minKb,
    flowIntervalSec: intervalMin * 60,
    flowThresholdBytes: thresholdMb * 1024 * 1024,
    flowMinBytes: minKb * 1024,
  };
}

export function handleFlowPolicyGet(db: PanelDB, onlineNodes: number): R {
  return ok({ ...loadFlowReportPolicy(db), onlineNodes });
}

export function handleFlowPolicySave(
  db: PanelDB,
  body: Record<string, unknown>,
  pushPolicy: (policy: FlowReportPolicy) => number,
): R {
  const iv = parseNum(body.intervalMin);
  const th = parseNum(body.thresholdMb);
  const mk = parseNum(body.minKb);
  if (!iv.valid || numInt(iv) < 1 || numInt(iv) > 60) {
    return fail("上报间隔必须为 1–60 之间的整数（分钟）");
  }
  if (!th.valid || numInt(th) < 0 || numInt(th) > 102400) {
    return fail("流量快报阈值必须为 0–102400 之间的整数（MB，0 表示关闭）");
  }
  if (!mk.valid || numInt(mk) < 0 || numInt(mk) > 10240) {
    return fail("噪点过滤阈值必须为 0–10240 之间的整数（KB，0 表示不过滤）");
  }

  db.setSetting(FLOW_POLICY_INTERVAL_KEY, String(numInt(iv)));
  db.setSetting(FLOW_POLICY_THRESHOLD_KEY, String(numInt(th)));
  db.setSetting(FLOW_POLICY_MIN_KB_KEY, String(numInt(mk)));

  const policy = loadFlowReportPolicy(db);
  const pushedNodes = pushPolicy(policy);
  return ok({ ...policy, pushedNodes });
}

// ---------- 节点端远程一键更新 ----------

export type UpgradeStatusKind =
  | "idle"
  | "started"
  | "downloading"
  | "verifying"
  | "restarting"
  | "success"
  | "up_to_date"
  | "unsupported"
  | "offline"
  | "failed";

export interface NodeUpgradeState {
  status: UpgradeStatusKind;
  message: string;
  fromVersion?: string;
  toVersion?: string;
  updatedAt: number;
}

export interface LatestReleaseInfo {
  latestVersion: string;
  releaseUrl: string;
  publishedAt: string;
}

export interface ReleaseCache {
  value: LatestReleaseInfo | null;
  fetchedAt: number;
}

export function normalizeVersion(v?: string | null): string {
  return (v ?? "").trim().replace(/^v/i, "");
}

/** 1.04 及以上版本的节点端内置了 UpgradeAgent 远程更新指令 */
export function supportsRemoteUpgrade(version?: string | null): boolean {
  const clean = normalizeVersion(version);
  if (!clean) return false;
  const m = /^(\d+)\.(\d+)/.exec(clean);
  if (!m) return false;
  const major = parseInt(m[1], 10);
  const minor = parseInt(m[2], 10);
  return major > 1 || (major === 1 && minor >= 4);
}

const RELEASE_CACHE_TTL_MS = 10 * 60_000;

function extractTagFromReleaseUrl(rawUrl: string): string {
  const m = /\/releases\/tag\/([^/?#]+)/i.exec(rawUrl);
  return m ? decodeURIComponent(m[1]) : "";
}

export function parseReleaseAtom(xml: string, repo: string): LatestReleaseInfo | null {
  const entry = /<entry>([\s\S]*?)<\/entry>/i.exec(xml)?.[1];
  if (!entry) return null;
  const href = /<link[^>]*href="([^"]+)"/i.exec(entry)?.[1] ?? "";
  const idVal = /<id>([^<]+)<\/id>/i.exec(entry)?.[1] ?? "";
  const titleVal = /<title>([^<]+)<\/title>/i.exec(entry)?.[1] ?? "";
  const updatedVal = /<updated>([^<]+)<\/updated>/i.exec(entry)?.[1] ?? "";
  const tagFromHref = extractTagFromReleaseUrl(href);
  const tagFromId = idVal.split("/").pop()?.trim() ?? "";
  const rawTag = tagFromHref || tagFromId || titleVal.trim();
  const latestVersion = normalizeVersion(rawTag);
  if (!latestVersion) return null;
  return {
    latestVersion,
    releaseUrl: href.startsWith("http")
      ? href
      : `https://github.com/${repo}/releases/tag/${encodeURIComponent(rawTag)}`,
    publishedAt: updatedVal.trim(),
  };
}

/**
 * 获取最新 Release 版本号：
 * 1) 优先使用 github.com/<repo>/releases/latest 的 302 Location 跳转头（零 API 限流）
 * 2) 次选 github.com/<repo>/releases.atom（同样零 API 限流，且包含发布时间）
 * 3) 最后兜底 api.github.com；成功结果默认缓存 10 分钟。
 */
export async function fetchLatestReleaseInfo(
  repo: string,
  cache: ReleaseCache,
  forceRefresh = false,
): Promise<LatestReleaseInfo & { fetchError?: string }> {
  const now = Date.now();
  if (!forceRefresh && cache.value && now - cache.fetchedAt < RELEASE_CACHE_TTL_MS) {
    return cache.value;
  }
  const latestPageUrl = `https://github.com/${repo}/releases/latest`;
  let lastErr = "";

  // 1. 主路径：HEAD/GET /releases/latest (redirect: manual) 读取 302 Location，零 API 限流
  for (const method of ["HEAD", "GET"] as const) {
    try {
      const resp = await fetch(latestPageUrl, {
        method,
        redirect: "manual",
        headers: { "User-Agent": "ForwardZ-CF-Panel" },
        signal: AbortSignal.timeout(8_000),
      });
      const loc = resp.headers.get("location") || resp.url || "";
      await resp.body?.cancel().catch(() => {});
      const tag = extractTagFromReleaseUrl(loc);
      if (tag) {
        const releaseUrl = loc.startsWith("http") ? loc : `https://github.com${loc}`;
        const info: LatestReleaseInfo = {
          latestVersion: normalizeVersion(tag),
          releaseUrl,
          publishedAt: "",
        };
        cache.value = info;
        cache.fetchedAt = now;
        return info;
      }
      lastErr = `GitHub 跳转响应异常 (HTTP ${resp.status})`;
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
  }

  // 2. 次选路径：releases.atom 公开订阅源，无 GitHub REST API 限流
  try {
    const resp = await fetch(`https://github.com/${repo}/releases.atom`, {
      headers: {
        "User-Agent": "ForwardZ-CF-Panel",
        Accept: "application/atom+xml, application/xml, text/xml",
      },
      signal: AbortSignal.timeout(8_000),
    });
    if (resp.ok) {
      const xml = await resp.text();
      const parsed = parseReleaseAtom(xml, repo);
      if (parsed) {
        cache.value = parsed;
        cache.fetchedAt = now;
        return parsed;
      }
      lastErr = "GitHub releases.atom 未解析到版本";
    } else {
      lastErr = `GitHub Atom HTTP ${resp.status}`;
    }
  } catch (e) {
    lastErr = e instanceof Error ? e.message : String(e);
  }

  // 3. 兜底路径：仅当前两路均异常时回退到 GitHub REST API
  try {
    const resp = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        "User-Agent": "ForwardZ-CF-Panel",
        Accept: "application/vnd.github+json",
      },
      signal: AbortSignal.timeout(8_000),
    });
    if (!resp.ok) {
      throw new Error(`GitHub API HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as {
      tag_name?: string;
      html_url?: string;
      published_at?: string;
    };
    const info: LatestReleaseInfo = {
      latestVersion: normalizeVersion(data.tag_name),
      releaseUrl: data.html_url || latestPageUrl,
      publishedAt: data.published_at || "",
    };
    cache.value = info;
    cache.fetchedAt = now;
    return info;
  } catch (e) {
    const err = lastErr || (e instanceof Error ? e.message : String(e));
    if (cache.value) {
      return { ...cache.value, fetchError: err };
    }
    return {
      latestVersion: "",
      releaseUrl: latestPageUrl,
      publishedAt: "",
      fetchError: err,
    };
  }
}

export interface NodeUpgradeDeps {
  db: PanelDB;
  messenger: AgentMessenger;
  releaseRepo: string;
  releaseCache: ReleaseCache;
  upgradeStates: Map<number, NodeUpgradeState>;
}

export async function handleNodeUpgradeInfo(
  deps: NodeUpgradeDeps,
  body: Record<string, unknown>,
): Promise<R> {
  const refresh = Boolean(body.refresh);
  const rel = await fetchLatestReleaseInfo(deps.releaseRepo, deps.releaseCache, refresh);
  const nowMs = Date.now();
  const STALE_UPGRADE_MS = 4 * 60_000;
  const activeSet = new Set(["started", "downloading", "verifying", "restarting"]);
  const nodes = deps.db.listNodes("ORDER BY status DESC, id ASC").map((n) => {
    const online = deps.messenger.nodeOnline(n.id);
    const curVer = normalizeVersion(n.version);
    const supported = supportsRemoteUpgrade(curVer);
    const needsUpgrade = Boolean(rel.latestVersion && curVer && curVer !== rel.latestVersion);
    let state = deps.upgradeStates.get(n.id) ?? null;
    if (state && activeSet.has(state.status)) {
      if (state.toVersion && curVer === state.toVersion) {
        state = {
          ...state,
          status: "success",
          message: `已升级至 ${curVer} 并重新上线`,
          updatedAt: nowMs,
        };
        deps.upgradeStates.set(n.id, state);
      } else if (nowMs - state.updatedAt > STALE_UPGRADE_MS) {
        state = {
          ...state,
          status: "failed",
          message: "升级超时，请重新点击更新",
          updatedAt: nowMs,
        };
        deps.upgradeStates.set(n.id, state);
      }
    }
    return {
      id: n.id,
      name: n.name,
      status: online ? 1 : 0,
      version: curVer || n.version || "",
      supportsRemoteUpgrade: supported,
      needsUpgrade,
      upgradeState: state,
    };
  });
  return ok({
    repo: deps.releaseRepo,
    latestVersion: rel.latestVersion,
    releaseUrl: rel.releaseUrl,
    publishedAt: rel.publishedAt,
    fetchError: rel.fetchError ?? "",
    nodes,
  });
}

export async function handleNodeUpgradeAll(
  deps: NodeUpgradeDeps,
  body: Record<string, unknown>,
): Promise<R> {
  const force = Boolean(body.force);
  const rawIds = Array.isArray(body.nodeIds)
    ? body.nodeIds.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0)
    : null;

  let targetVersion = normalizeVersion(parseStr(body.targetVersion).v);
  if (!targetVersion) {
    const rel = await fetchLatestReleaseInfo(deps.releaseRepo, deps.releaseCache, false);
    targetVersion = rel.latestVersion;
  }

  const allNodes = deps.db.listNodes("ORDER BY id ASC");
  const targets = rawIds
    ? allNodes.filter((n) => rawIds.includes(n.id))
    : allNodes.filter((n) => deps.messenger.nodeOnline(n.id));

  if (targets.length === 0) {
    return fail("当前没有可更新的在线节点");
  }

  const results = await Promise.all(
    targets.map(async (node) => {
      const curVer = normalizeVersion(node.version);
      if (!deps.messenger.nodeOnline(node.id)) {
        const st: NodeUpgradeState = {
          status: "offline",
          fromVersion: curVer,
          toVersion: targetVersion,
          message: "节点离线",
          updatedAt: Date.now(),
        };
        return { nodeId: node.id, name: node.name, ...st };
      }

      if (!supportsRemoteUpgrade(curVer)) {
        const st: NodeUpgradeState = {
          status: "unsupported",
          fromVersion: curVer,
          toVersion: targetVersion,
          message: `当前版本 ${curVer || "未知"} 不支持远程一键更新，请先在节点 SSH 执行一次 zf 升级至 1.04+`,
          updatedAt: Date.now(),
        };
        deps.upgradeStates.set(node.id, st);
        return { nodeId: node.id, name: node.name, ...st };
      }

      if (!force && targetVersion && curVer === targetVersion) {
        const st: NodeUpgradeState = {
          status: "up_to_date",
          fromVersion: curVer,
          toVersion: targetVersion,
          message: `已是最新版本 ${targetVersion}`,
          updatedAt: Date.now(),
        };
        deps.upgradeStates.set(node.id, st);
        return { nodeId: node.id, name: node.name, ...st };
      }

      const r = await deps.messenger.sendMsg(
        node.id,
        { repo: deps.releaseRepo, targetVersion, force },
        "UpgradeAgent",
      );
      if (r.msg !== "OK") {
        const st: NodeUpgradeState = {
          status: "failed",
          fromVersion: curVer,
          toVersion: targetVersion,
          message: r.msg || "下发升级指令失败",
          updatedAt: Date.now(),
        };
        deps.upgradeStates.set(node.id, st);
        return { nodeId: node.id, name: node.name, ...st };
      }

      const remoteStatus = String(r.data?.status ?? "started");
      if (remoteStatus === "up_to_date") {
        const st: NodeUpgradeState = {
          status: "up_to_date",
          fromVersion: curVer,
          toVersion: String(r.data?.toVersion ?? curVer),
          message: `已是最新版本 ${String(r.data?.toVersion ?? curVer)}`,
          updatedAt: Date.now(),
        };
        deps.upgradeStates.set(node.id, st);
        return { nodeId: node.id, name: node.name, ...st };
      }

      const st: NodeUpgradeState = {
        status: "started",
        fromVersion: curVer,
        toVersion: targetVersion,
        message: "已下发升级指令，等待节点下载并重启...",
        updatedAt: Date.now(),
      };
      deps.upgradeStates.set(node.id, st);
      return { nodeId: node.id, name: node.name, ...st };
    }),
  );

  return ok({
    targetVersion,
    results,
  });
}

/** 主动全量配置同步：把当前面板数据库中的隧道/转发/限速/协议配置重新下发到各在线 VPS 节点 */
export async function handleNodeSyncConfig(
  deps: NodeRouteDeps,
  body: Record<string, unknown>,
  pushFlowPolicy?: (policy: FlowReportPolicy) => number,
): Promise<R> {
  const rawIds = Array.isArray(body.nodeIds)
    ? body.nodeIds.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0)
    : null;

  return deps.withLock(async () => {
    const allNodes = deps.db.listNodes("ORDER BY id ASC");
    const targets = rawIds && rawIds.length > 0
      ? allNodes.filter((n) => rawIds.includes(n.id))
      : allNodes;
    if (targets.length === 0) {
      return fail("当前没有可同步的节点");
    }

    const onlineIds = targets
      .filter((n) => deps.messenger.nodeOnline(n.id))
      .map((n) => n.id);
    const wantMap = desiredStates(deps.db, onlineIds);
    const results = await forceSyncNodeStates(deps.messenger, targets, wantMap);
    if (pushFlowPolicy && onlineIds.length > 0) {
      pushFlowPolicy(loadFlowReportPolicy(deps.db));
    }

    const syncedIds = results.filter((r) => r.status === "synced").map((r) => r.nodeId);
    const failedIds = results.filter((r) => r.status === "failed").map((r) => r.nodeId);
    if (syncedIds.length > 0) clearNodesSyncDirty(deps.db, syncedIds);
    if (failedIds.length > 0) markNodesSyncDirty(deps.db, failedIds);
    const synced = syncedIds.length;
    const failed = failedIds.length;
    const offline = results.filter((r) => r.status === "offline").length;
    return ok({
      total: results.length,
      online: onlineIds.length,
      synced,
      failed,
      offline,
      results,
    });
  });
}

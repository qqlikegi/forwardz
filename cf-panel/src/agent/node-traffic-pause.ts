import type { PanelDB } from "../db/queries";

export const NODE_TRAFFIC_PAUSE_KEY = "node_traffic_pause_map";

export const BEIJING_OFFSET_MS = 8 * 3600_000;
const BYTES_PER_GB = 1024 * 1024 * 1024;
const DAY_MS = 86_400_000;

export type TrafficPauseCycleType =
  | "natural_month"
  | "monthly_day"
  | "weekly"
  | "custom_days";

export type TrafficPauseCountMode = "both" | "up" | "down";

export interface NodeTrafficPausePolicy {
  enabled: boolean;
  cycleType: TrafficPauseCycleType;
  resetDay: number; // 1-31 (monthly_day)
  cycleDays: number; // 1-365 (custom_days)
  anchorDate: string; // YYYY-MM-DD 北京时间 (custom_days)
  resetHour: number; // 0-23 北京时间，默认 6
  resetMinute: number; // 0-59 北京时间，默认 0
  countMode: TrafficPauseCountMode; // both | up | down
  limitGb: number; // >= 1
  usedOffsetGb: number; // >= 0，本周期人工校准已用偏移，新周期自动清零
  cycleStartMs: number;
  cycleEndMs: number;
  usedUpBytes: number;
  usedDownBytes: number;
  lastSampleUpBytes: number;
  lastSampleDownBytes: number;
  lastSampleUptime: number;
  triggeredCycleStartMs: number;
  bypassCycleStartMs: number;
  updatedAt: number;
}

export interface NodeTrafficPauseView extends NodeTrafficPausePolicy {
  usedBytes: number;
  limitBytes: number;
  triggered: boolean;
  bypassed: boolean;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

/** 将 UTC ms 转为北京时间日历字段（固定 UTC+8，不受宿主环境时区影响） */
export function beijingParts(utcMs: number): {
  year: number;
  month: number; // 0-11
  day: number; // 1-31
  hour: number;
  minute: number;
  dow: number; // 0=Mon..6=Sun
} {
  const d = new Date(utcMs + BEIJING_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(),
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    dow: (d.getUTCDay() + 6) % 7,
  };
}

export function formatBeijingDateStr(utcMs: number): string {
  const p = beijingParts(utcMs);
  return `${p.year}-${pad2(p.month + 1)}-${pad2(p.day)}`;
}

function daysInMonthUTC(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

/** 构造北京时间 (year, month0, day, hour, minute) 对应的 UTC 毫秒时间戳 */
export function beijingDateTimeUtcMs(
  year: number,
  month0: number,
  day: number,
  hour: number,
  minute: number,
): number {
  return Date.UTC(year, month0, day, hour, minute, 0, 0) - BEIJING_OFFSET_MS;
}

/** 月度指定日边界：支持 month0 跨年并自动把 29/30/31 号夹紧至目标月最后一天 */
function monthlyBoundaryUtcMs(
  year: number,
  month0: number,
  resetDay: number,
  hour: number,
  minute: number,
): number {
  const norm = new Date(Date.UTC(year, month0, 1));
  const ny = norm.getUTCFullYear();
  const nm = norm.getUTCMonth();
  const clampedDay = Math.max(1, Math.min(resetDay, daysInMonthUTC(ny, nm)));
  return beijingDateTimeUtcMs(ny, nm, clampedDay, hour, minute);
}

/** 计算给定规则在 nowMs 所属的北京时间统计周期 [cycleStartMs, cycleEndMs) */
export function computeTrafficCycleWindow(
  policy: Pick<
    NodeTrafficPausePolicy,
    "cycleType" | "resetDay" | "cycleDays" | "anchorDate" | "resetHour" | "resetMinute"
  >,
  nowMs = Date.now(),
): { cycleStartMs: number; cycleEndMs: number } {
  const hh = Math.max(0, Math.min(23, Math.trunc(policy.resetHour || 0)));
  const mm = Math.max(0, Math.min(59, Math.trunc(policy.resetMinute || 0)));
  const p = beijingParts(nowMs);

  if (policy.cycleType === "natural_month" || policy.cycleType === "monthly_day") {
    const rDay =
      policy.cycleType === "natural_month"
        ? 1
        : Math.max(1, Math.min(31, Math.trunc(policy.resetDay || 1)));
    const curStart = monthlyBoundaryUtcMs(p.year, p.month, rDay, hh, mm);
    if (nowMs >= curStart) {
      return {
        cycleStartMs: curStart,
        cycleEndMs: monthlyBoundaryUtcMs(p.year, p.month + 1, rDay, hh, mm),
      };
    }
    return {
      cycleStartMs: monthlyBoundaryUtcMs(p.year, p.month - 1, rDay, hh, mm),
      cycleEndMs: curStart,
    };
  }

  if (policy.cycleType === "weekly") {
    const curStart = beijingDateTimeUtcMs(p.year, p.month, p.day - p.dow, hh, mm);
    if (nowMs >= curStart) {
      return { cycleStartMs: curStart, cycleEndMs: curStart + 7 * DAY_MS };
    }
    return { cycleStartMs: curStart - 7 * DAY_MS, cycleEndMs: curStart };
  }

  // custom_days
  const days = Math.max(1, Math.min(365, Math.trunc(policy.cycleDays || 30)));
  const periodMs = days * DAY_MS;
  let anchorStart: number;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((policy.anchorDate || "").trim());
  if (m) {
    anchorStart = beijingDateTimeUtcMs(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      hh,
      mm,
    );
  } else {
    anchorStart = beijingDateTimeUtcMs(p.year, p.month, p.day, hh, mm);
  }
  const idx = Math.floor((nowMs - anchorStart) / periodMs);
  const cycleStartMs = anchorStart + idx * periodMs;
  return { cycleStartMs, cycleEndMs: cycleStartMs + periodMs };
}

export function normalizeTrafficPausePolicy(
  raw: Partial<NodeTrafficPausePolicy> | null | undefined,
  nowMs = Date.now(),
): NodeTrafficPausePolicy | null {
  if (!raw || typeof raw !== "object") return null;
  const cycleType: TrafficPauseCycleType =
    raw.cycleType === "monthly_day" ||
    raw.cycleType === "weekly" ||
    raw.cycleType === "custom_days"
      ? raw.cycleType
      : "natural_month";
  const countMode: TrafficPauseCountMode =
    raw.countMode === "up" || raw.countMode === "down" ? raw.countMode : "both";
  const resetDay = Math.max(1, Math.min(31, Math.trunc(Number(raw.resetDay) || 1)));
  const cycleDays = Math.max(1, Math.min(365, Math.trunc(Number(raw.cycleDays) || 30)));
  const resetHour = Math.max(
    0,
    Math.min(23, Number.isFinite(Number(raw.resetHour)) ? Math.trunc(Number(raw.resetHour)) : 6),
  );
  const resetMinute = Math.max(
    0,
    Math.min(59, Number.isFinite(Number(raw.resetMinute)) ? Math.trunc(Number(raw.resetMinute)) : 0),
  );
  const anchorDate =
    typeof raw.anchorDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.anchorDate.trim())
      ? raw.anchorDate.trim()
      : formatBeijingDateStr(nowMs);
  const limitGbNum = Number(raw.limitGb);
  const limitGb = Number.isFinite(limitGbNum) && limitGbNum > 0 ? Math.round(limitGbNum * 10) / 10 : 1000;
  const offsetNum = Number(raw.usedOffsetGb);
  const usedOffsetGb = Number.isFinite(offsetNum) && offsetNum > 0 ? Math.round(offsetNum * 100) / 100 : 0;

  const base: NodeTrafficPausePolicy = {
    enabled: Boolean(raw.enabled),
    cycleType,
    resetDay,
    cycleDays,
    anchorDate,
    resetHour,
    resetMinute,
    countMode,
    limitGb,
    usedOffsetGb,
    cycleStartMs: Number.isFinite(Number(raw.cycleStartMs)) ? Math.trunc(Number(raw.cycleStartMs)) : 0,
    cycleEndMs: Number.isFinite(Number(raw.cycleEndMs)) ? Math.trunc(Number(raw.cycleEndMs)) : 0,
    usedUpBytes: Math.max(0, Math.trunc(Number(raw.usedUpBytes) || 0)),
    usedDownBytes: Math.max(0, Math.trunc(Number(raw.usedDownBytes) || 0)),
    lastSampleUpBytes: Math.max(0, Math.trunc(Number(raw.lastSampleUpBytes) || 0)),
    lastSampleDownBytes: Math.max(0, Math.trunc(Number(raw.lastSampleDownBytes) || 0)),
    lastSampleUptime: Math.max(0, Math.trunc(Number(raw.lastSampleUptime) || 0)),
    triggeredCycleStartMs: Math.max(0, Math.trunc(Number(raw.triggeredCycleStartMs) || 0)),
    bypassCycleStartMs: Math.max(0, Math.trunc(Number(raw.bypassCycleStartMs) || 0)),
    updatedAt: Math.max(0, Math.trunc(Number(raw.updatedAt) || nowMs)),
  };

  if (base.cycleStartMs <= 0 || base.cycleEndMs <= base.cycleStartMs) {
    const win = computeTrafficCycleWindow(base, nowMs);
    base.cycleStartMs = win.cycleStartMs;
    base.cycleEndMs = win.cycleEndMs;
  }
  return base;
}

export function loadNodeTrafficPauseMap(
  db: PanelDB,
  nowMs = Date.now(),
): Record<number, NodeTrafficPausePolicy> {
  const raw = db.getSetting(NODE_TRAFFIC_PAUSE_KEY).trim();
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw) as Record<string, Partial<NodeTrafficPausePolicy>>;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
    const out: Record<number, NodeTrafficPausePolicy> = {};
    for (const [k, v] of Object.entries(obj)) {
      const id = parseInt(k, 10);
      if (!Number.isInteger(id) || id <= 0) continue;
      const norm = normalizeTrafficPausePolicy(v, nowMs);
      if (norm) out[id] = norm;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveNodeTrafficPauseMap(
  db: PanelDB,
  map: Record<number, NodeTrafficPausePolicy>,
): void {
  const clean: Record<string, NodeTrafficPausePolicy> = {};
  for (const [k, v] of Object.entries(map)) {
    const id = parseInt(k, 10);
    if (Number.isInteger(id) && id > 0 && v) {
      clean[String(id)] = v;
    }
  }
  db.setSetting(NODE_TRAFFIC_PAUSE_KEY, JSON.stringify(clean));
}

/** 返回所有已启用流量自动暂停的节点 ID 集合 */
export function getActiveTrafficPauseNodeIds(db: PanelDB): Set<number> {
  const map = loadNodeTrafficPauseMap(db);
  const set = new Set<number>();
  for (const [k, p] of Object.entries(map)) {
    if (p.enabled) set.add(Number(k));
  }
  return set;
}

export function policyUsedBytes(policy: NodeTrafficPausePolicy): number {
  const tracked =
    policy.countMode === "up"
      ? policy.usedUpBytes
      : policy.countMode === "down"
        ? policy.usedDownBytes
        : policy.usedUpBytes + policy.usedDownBytes;
  const offset = Math.max(0, Math.round((policy.usedOffsetGb || 0) * BYTES_PER_GB));
  return tracked + offset;
}

export function policyLimitBytes(policy: NodeTrafficPausePolicy): number {
  return Math.max(1, Math.round(policy.limitGb * BYTES_PER_GB));
}

/** 若当前时间已跨过 cycleEndMs，则滚转到新周期并清零本周期统计与触发/绕过标记 */
export function rolloverPolicyIfNeeded(
  policy: NodeTrafficPausePolicy,
  nowMs = Date.now(),
  baseline?: {
    uploadTraffic: number;
    downloadTraffic: number;
    uptime: number;
    rawUploadTraffic?: number;
    rawDownloadTraffic?: number;
  } | null,
): boolean {
  if (policy.cycleStartMs > 0 && policy.cycleEndMs > policy.cycleStartMs && nowMs < policy.cycleEndMs) {
    return false;
  }
  const win = computeTrafficCycleWindow(policy, nowMs);
  policy.cycleStartMs = win.cycleStartMs;
  policy.cycleEndMs = win.cycleEndMs;
  policy.usedUpBytes = 0;
  policy.usedDownBytes = 0;
  policy.usedOffsetGb = 0;
  policy.triggeredCycleStartMs = 0;
  policy.bypassCycleStartMs = 0;
  if (baseline) {
    policy.lastSampleUpBytes = Math.max(
      0,
      Math.trunc(baseline.rawUploadTraffic ?? baseline.uploadTraffic),
    );
    policy.lastSampleDownBytes = Math.max(
      0,
      Math.trunc(baseline.rawDownloadTraffic ?? baseline.downloadTraffic),
    );
    policy.lastSampleUptime = Math.max(0, Math.trunc(baseline.uptime));
  } else {
    policy.lastSampleUpBytes = 0;
    policy.lastSampleDownBytes = 0;
    policy.lastSampleUptime = 0;
  }
  policy.updatedAt = nowMs;
  return true;
}

/**
 * 接收一帧节点网卡监控快照，更新周期累计流量并判断是否触发达量自动暂停。
 * 返回：changed=策略内存态是否变更，shouldAutoPause=是否刚达到上限需暂停节点，resumeAt=本周期重置时间戳。
 */
export function ingestNodeTrafficSample(
  policy: NodeTrafficPausePolicy,
  snap: {
    uploadTraffic: number;
    downloadTraffic: number;
    uptime: number;
    rawUploadTraffic?: number;
    rawDownloadTraffic?: number;
  },
  nowMs = Date.now(),
): {
  changed: boolean;
  rolledOver: boolean;
  shouldAutoPause: boolean;
  resumeAt: number;
} {
  if (!policy.enabled) {
    return { changed: false, rolledOver: false, shouldAutoPause: false, resumeAt: 0 };
  }
  const curUp = Math.max(0, Math.trunc(snap.rawUploadTraffic ?? snap.uploadTraffic));
  const curDown = Math.max(0, Math.trunc(snap.rawDownloadTraffic ?? snap.downloadTraffic));
  const curUptime = Math.max(0, Math.trunc(snap.uptime));

  const rolledOver = rolloverPolicyIfNeeded(policy, nowMs, {
    uploadTraffic: curUp,
    downloadTraffic: curDown,
    uptime: curUptime,
  });
  let changed = rolledOver;

  if (!rolledOver) {
    const noBaseline =
      policy.lastSampleUptime <= 0 &&
      policy.lastSampleUpBytes === 0 &&
      policy.lastSampleDownBytes === 0;
    if (noBaseline) {
      policy.lastSampleUpBytes = curUp;
      policy.lastSampleDownBytes = curDown;
      policy.lastSampleUptime = curUptime;
      policy.updatedAt = nowMs;
      changed = true;
    } else {
      const rebooted = curUptime > 0 && policy.lastSampleUptime > 0 && curUptime < policy.lastSampleUptime;
      const deltaUp =
        rebooted || curUp < policy.lastSampleUpBytes ? curUp : curUp - policy.lastSampleUpBytes;
      const deltaDown =
        rebooted || curDown < policy.lastSampleDownBytes ? curDown : curDown - policy.lastSampleDownBytes;
      if (
        deltaUp > 0 ||
        deltaDown > 0 ||
        curUp !== policy.lastSampleUpBytes ||
        curDown !== policy.lastSampleDownBytes ||
        curUptime !== policy.lastSampleUptime
      ) {
        policy.usedUpBytes += deltaUp;
        policy.usedDownBytes += deltaDown;
        policy.lastSampleUpBytes = curUp;
        policy.lastSampleDownBytes = curDown;
        policy.lastSampleUptime = curUptime;
        policy.updatedAt = nowMs;
        changed = true;
      }
    }
  }

  const exceeded = policyUsedBytes(policy) >= policyLimitBytes(policy);
  const bypassed = policy.bypassCycleStartMs === policy.cycleStartMs && policy.cycleStartMs > 0;
  const alreadyTriggered =
    policy.triggeredCycleStartMs === policy.cycleStartMs && policy.cycleStartMs > 0;

  if (exceeded && !bypassed && !alreadyTriggered) {
    policy.triggeredCycleStartMs = policy.cycleStartMs;
    policy.updatedAt = nowMs;
    return {
      changed: true,
      rolledOver,
      shouldAutoPause: true,
      resumeAt: policy.cycleEndMs,
    };
  }
  return {
    changed,
    rolledOver,
    shouldAutoPause: false,
    resumeAt: policy.cycleEndMs,
  };
}

export function buildTrafficPauseView(
  policy: NodeTrafficPausePolicy | undefined,
  nowMs = Date.now(),
): NodeTrafficPauseView | null {
  if (!policy) return null;
  const copy: NodeTrafficPausePolicy = { ...policy };
  if (copy.enabled) {
    rolloverPolicyIfNeeded(copy, nowMs);
  }
  return {
    ...copy,
    usedBytes: policyUsedBytes(copy),
    limitBytes: policyLimitBytes(copy),
    triggered:
      copy.enabled &&
      copy.triggeredCycleStartMs === copy.cycleStartMs &&
      copy.cycleStartMs > 0,
    bypassed:
      copy.enabled &&
      copy.bypassCycleStartMs === copy.cycleStartMs &&
      copy.cycleStartMs > 0,
  };
}

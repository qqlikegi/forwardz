import type { PanelDB } from "../db/queries";

export const NODE_PAUSE_MAP_KEY = "node_pause_map";

/**
 * 节点暂停表（存在 system_setting 中，零表结构变更、自动随 .sql.gz 云备份互通）：
 *   key: nodeId 字符串
 *   value: 0 表示永久暂停；>0 表示自动恢复的 UTC 毫秒时间戳
 */
export function loadNodePauseMap(db: PanelDB): Record<number, number> {
  const raw = db.getSetting(NODE_PAUSE_MAP_KEY).trim();
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
    const out: Record<number, number> = {};
    for (const [k, v] of Object.entries(obj)) {
      const id = parseInt(k, 10);
      const until = Number(v);
      if (Number.isInteger(id) && id > 0 && Number.isFinite(until) && until >= 0) {
        out[id] = Math.trunc(until);
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveNodePauseMap(db: PanelDB, m: Record<number, number>): void {
  const clean: Record<string, number> = {};
  for (const [k, v] of Object.entries(m)) {
    const id = parseInt(k, 10);
    if (Number.isInteger(id) && id > 0 && Number.isFinite(v) && v >= 0) {
      clean[String(id)] = Math.trunc(v);
    }
  }
  db.setSetting(NODE_PAUSE_MAP_KEY, JSON.stringify(clean));
}

export function isNodePaused(
  m: Record<number, number>,
  nodeId: number,
  nowMs = Date.now(),
): boolean {
  const until = m[nodeId];
  if (until === undefined) return false;
  return until === 0 || until > nowMs;
}

/** 返回节点暂停截止时间戳：0=永久暂停，>0=定时自动恢复 UTC ms，null=未暂停 */
export function nodePausedUntil(
  m: Record<number, number>,
  nodeId: number,
  nowMs = Date.now(),
): number | null {
  const until = m[nodeId];
  if (until === undefined) return null;
  if (until === 0 || until > nowMs) return until;
  return null;
}

export function duePausedNodeIds(m: Record<number, number>, nowMs = Date.now()): number[] {
  const due: number[] = [];
  for (const [k, until] of Object.entries(m)) {
    if (until > 0 && until <= nowMs) {
      const id = parseInt(k, 10);
      if (Number.isInteger(id) && id > 0) due.push(id);
    }
  }
  return due.sort((a, b) => a - b);
}

export function nextNodePauseDueMs(m: Record<number, number>, nowMs = Date.now()): number {
  let min = Number.POSITIVE_INFINITY;
  for (const until of Object.values(m)) {
    if (until > 0 && until < min) {
      min = until;
    }
  }
  if (!Number.isFinite(min)) return Number.POSITIVE_INFINITY;
  return Math.max(nowMs + 1_000, min);
}

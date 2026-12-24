/**
 * 全局中国北京时间（UTC+8 / Asia/Shanghai）日期时间工具。
 * 所有日期显示、周期计算、表单日期解析与定时任务均固定使用 UTC+8，绝不依赖浏览器本地时区。
 */

export const BEIJING_OFFSET_MS = 8 * 3600_000;
const DAY_MS = 86_400_000;

export function pad2(n: number): string {
  return String(Math.trunc(n)).padStart(2, "0");
}

export interface BeijingParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
  dow: number; // 0=周一..6=周日
}

export function getBeijingParts(utcMs: number = Date.now()): BeijingParts {
  const d = new Date(utcMs + BEIJING_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    dow: (d.getUTCDay() + 6) % 7,
  };
}

/** YYYY-MM-DD（北京时间） */
export function formatBeijingDate(utcMs: number = Date.now(), sep = "-"): string {
  const p = getBeijingParts(utcMs);
  return `${p.year}${sep}${pad2(p.month)}${sep}${pad2(p.day)}`;
}

/** MM/DD HH:mm（北京时间，用于卡片紧凑展示） */
export function formatBeijingShortDateTime(utcMs: number): string {
  const p = getBeijingParts(utcMs);
  return `${pad2(p.month)}/${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** HH:mm（北京时间） */
export function formatBeijingClock(utcMs: number): string {
  const p = getBeijingParts(utcMs);
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** HH:00（北京时间整点标签） */
export function formatBeijingHour(utcMs: number): string {
  const p = getBeijingParts(utcMs);
  return `${pad2(p.hour)}:00`;
}

/** YYYY-MM-DD HH:mm 或 YYYY-MM-DD HH:mm:ss（北京时间） */
export function formatBeijingDateTime(
  input?: number | string | null,
  withSeconds = false,
): string {
  if (input === undefined || input === null || input === "") return "-";
  const ms = typeof input === "number" ? input : Date.parse(String(input));
  if (!Number.isFinite(ms) || ms <= 0) return "-";
  const p = getBeijingParts(ms);
  const base = `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
  return withSeconds ? `${base}:${pad2(p.second)}` : base;
}

/** 北京时间当日 23:59:59 对应的 UTC ms（用于用户/隧道到期日选择） */
export function beijingEndOfDayMs(year: number, month1: number, day: number): number {
  return Date.UTC(year, month1 - 1, day, 23, 59, 59, 0) - BEIJING_OFFSET_MS;
}

/** 构造北京时间 (year, month0, day, hour, minute) 对应的 UTC ms */
export function beijingDateTimeUtcMs(
  year: number,
  month0: number,
  day: number,
  hour: number,
  minute: number,
): number {
  return Date.UTC(year, month0, day, hour, minute, 0, 0) - BEIJING_OFFSET_MS;
}

export function daysInBeijingMonth(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

function monthlyBeijingBoundary(
  year: number,
  month0: number,
  resetDay: number,
  hour: number,
  minute: number,
): number {
  const norm = new Date(Date.UTC(year, month0, 1));
  const ny = norm.getUTCFullYear();
  const nm = norm.getUTCMonth();
  const clamped = Math.max(1, Math.min(resetDay, daysInBeijingMonth(ny, nm)));
  return beijingDateTimeUtcMs(ny, nm, clamped, hour, minute);
}

/** 计算节点流量暂停的北京时间统计周期 [cycleStartMs, cycleEndMs) */
export function computeBeijingTrafficCycle(
  cfg: {
    cycleType: "natural_month" | "monthly_day" | "weekly" | "custom_days";
    resetDay: number;
    cycleDays: number;
    anchorDate: string;
    resetHour: number;
    resetMinute: number;
  },
  nowMs: number = Date.now(),
): { cycleStartMs: number; cycleEndMs: number } {
  const hh = Math.max(0, Math.min(23, Math.trunc(cfg.resetHour || 0)));
  const mm = Math.max(0, Math.min(59, Math.trunc(cfg.resetMinute || 0)));
  const p = getBeijingParts(nowMs);
  const month0 = p.month - 1;

  if (cfg.cycleType === "natural_month" || cfg.cycleType === "monthly_day") {
    const rDay = cfg.cycleType === "natural_month" ? 1 : Math.max(1, Math.min(31, Math.trunc(cfg.resetDay || 1)));
    const curStart = monthlyBeijingBoundary(p.year, month0, rDay, hh, mm);
    if (nowMs >= curStart) {
      return {
        cycleStartMs: curStart,
        cycleEndMs: monthlyBeijingBoundary(p.year, month0 + 1, rDay, hh, mm),
      };
    }
    return {
      cycleStartMs: monthlyBeijingBoundary(p.year, month0 - 1, rDay, hh, mm),
      cycleEndMs: curStart,
    };
  }

  if (cfg.cycleType === "weekly") {
    const curStart = beijingDateTimeUtcMs(p.year, month0, p.day - p.dow, hh, mm);
    if (nowMs >= curStart) {
      return { cycleStartMs: curStart, cycleEndMs: curStart + 7 * DAY_MS };
    }
    return { cycleStartMs: curStart - 7 * DAY_MS, cycleEndMs: curStart };
  }

  const days = Math.max(1, Math.min(365, Math.trunc(cfg.cycleDays || 30)));
  const periodMs = days * DAY_MS;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((cfg.anchorDate || "").trim());
  const anchorStart = m
    ? beijingDateTimeUtcMs(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hh, mm)
    : beijingDateTimeUtcMs(p.year, month0, p.day, hh, mm);
  const idx = Math.floor((nowMs - anchorStart) / periodMs);
  const cycleStartMs = anchorStart + idx * periodMs;
  return { cycleStartMs, cycleEndMs: cycleStartMs + periodMs };
}

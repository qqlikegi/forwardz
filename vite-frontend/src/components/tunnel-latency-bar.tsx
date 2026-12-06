import React, { useId, useMemo, useState } from "react";

export interface TunnelLatencyPoint {
  t: number;
  ms: number;
  loss: number;
  ok: boolean;
}

export interface TunnelLatencySummary {
  tunnelId?: number;
  forwardId?: number;
  minLatency: number | null;
  avgLatency: number | null;
  maxLatency: number | null;
  latestLatency: number | null;
  packetLoss: number | null;
  sampleCount: number;
  points: TunnelLatencyPoint[];
}

interface TunnelLatencyBarProps {
  summary?: TunnelLatencySummary;
  probing?: boolean;
  onProbe: () => void;
  title?: string;
  compact?: boolean;
}

/** 延迟配色分级：<80ms 绿，80-150ms 黄，>150ms 红 */
export function latencyColorClass(v: number | null | undefined): string {
  if (v === null || v === undefined || v < 0) return "text-default-500";
  if (v > 150) return "text-danger";
  if (v >= 80) return "text-warning";
  return "text-success";
}

/** 丢包率配色分级：<2% 绿，2%-10% 黄，>10% 红 */
export function lossColorClass(v: number | null | undefined): string {
  if (v === null || v === undefined || v < 0) return "text-default-500";
  if (v > 10) return "text-danger";
  if (v >= 2) return "text-warning";
  return "text-success";
}

function latencyStrokeColor(v: number | null | undefined): string {
  if (v === null || v === undefined || v < 0) return "var(--fz-muted)";
  if (v > 150) return "var(--fz-red)";
  if (v >= 80) return "var(--fz-orange)";
  return "var(--fz-green)";
}

const fmtMs = (v: number | null) => {
  if (v === null || v < 0) return "--";
  return v >= 100 ? `${Math.round(v)}ms` : `${v.toFixed(1).replace(/\.0$/, "")}ms`;
};

const fmtLoss = (v: number | null) => {
  if (v === null) return "--";
  if (v === 0) return "0%";
  return v >= 10 ? `${Math.round(v)}%` : `${v.toFixed(1).replace(/\.0$/, "")}%`;
};

const fmtClock = (ts: number) => {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
};

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

const medianOf = (arr: number[]): number => {
  const n = arr.length;
  if (n === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** 局部 5 点 Hampel 软限幅 + 轻度零相位三抽头平滑（保留真实高延迟波段，仅抑制孤立单点毛刺） */
function smoothSegmentValues(values: number[]): number[] {
  const n = values.length;
  if (n <= 2) return [...values];

  let step1 = [...values];
  if (n >= 4) {
    step1 = values.map((v, i) => {
      const start = Math.max(0, i - 2);
      const end = Math.min(n - 1, i + 2);
      const win: number[] = [];
      for (let j = start; j <= end; j++) win.push(values[j]);
      const med = medianOf(win);
      const mad = medianOf(win.map((x) => Math.abs(x - med)));
      const thr = Math.max(3.0 * 1.4826 * mad, med * 0.35, 18);
      const diff = v - med;
      if (Math.abs(diff) > thr) {
        return med + Math.sign(diff) * thr * 0.55;
      }
      return v;
    });
  }

  // 轻度零相位三抽头平滑 [0.18, 0.64, 0.18]，避免过度压低真实高延迟峰值
  return step1.map((v, i) => {
    if (i === 0) return 0.82 * v + 0.18 * step1[1];
    if (i === n - 1) return 0.18 * step1[n - 2] + 0.82 * v;
    return 0.18 * step1[i - 1] + 0.64 * v + 0.18 * step1[i + 1];
  });
}

/** Fritsch-Carlson 单调三次埃尔米特样条（丝滑曲线且严格无过冲） */
function buildMonotoneSplinePath(pts: Array<{ x: number; y: number }>): string {
  const n = pts.length;
  if (n === 0) return "";
  if (n === 1) return `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
  if (n === 2) {
    return `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)} L${pts[1].x.toFixed(1)},${pts[1].y.toFixed(1)}`;
  }

  const dx = new Array<number>(n - 1);
  const slope = new Array<number>(n - 1);
  for (let i = 0; i < n - 1; i++) {
    dx[i] = Math.max(1e-4, pts[i + 1].x - pts[i].x);
    slope[i] = (pts[i + 1].y - pts[i].y) / dx[i];
  }

  const m = new Array<number>(n);
  m[0] = slope[0];
  m[n - 1] = slope[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (slope[i - 1] * slope[i] <= 0) {
      m[i] = 0;
    } else {
      m[i] = (slope[i - 1] + slope[i]) / 2;
    }
  }

  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(slope[i]) < 1e-6) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = m[i] / slope[i];
      const b = m[i + 1] / slope[i];
      const magSq = a * a + b * b;
      if (magSq > 9) {
        const tau = 3 / Math.sqrt(magSq);
        m[i] = tau * a * slope[i];
        m[i + 1] = tau * b * slope[i];
      }
    }
  }

  let d = `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    const cp1x = pts[i].x + h;
    const cp1y = pts[i].y + m[i] * h;
    const cp2x = pts[i + 1].x - h;
    const cp2y = pts[i + 1].y - m[i + 1] * h;
    d += ` C${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${pts[i + 1].x.toFixed(1)},${pts[i + 1].y.toFixed(1)}`;
  }
  return d;
}

/** 根据 Y 轴映射区间生成严格对齐 80ms / 150ms 阈值的垂直分段渐变（userSpaceOnUse，平直线段亦完美渲染） */
function buildLatencyGradients(yMin: number, yMax: number, padTop: number, usableH: number, H: number) {
  const rawY = (ms: number) => {
    if (yMax <= yMin) return padTop + usableH * 0.5;
    return padTop + usableH * (1 - (ms - yMin) / (yMax - yMin));
  };
  const t150 = clamp01(rawY(150) / H);
  const t80 = clamp01(rawY(80) / H);
  const pct = (t: number) => `${(clamp01(t) * 100).toFixed(2)}%`;

  const strokeStops: Array<{ offset: string; color: string }> = [];
  const areaStops: Array<{ offset: string; color: string; opacity: number }> = [];

  if (t80 <= 0.001) {
    // 整条曲线均 < 80ms：纯绿
    strokeStops.push({ offset: "0%", color: "var(--fz-green)" }, { offset: "100%", color: "var(--fz-green)" });
    areaStops.push(
      { offset: "0%", color: "var(--fz-green)", opacity: 0.25 },
      { offset: "65%", color: "var(--fz-green)", opacity: 0.07 },
      { offset: "100%", color: "var(--fz-green)", opacity: 0 },
    );
  } else if (t150 >= 0.999) {
    // 整条曲线均 > 150ms：纯红
    strokeStops.push({ offset: "0%", color: "var(--fz-red)" }, { offset: "100%", color: "var(--fz-red)" });
    areaStops.push(
      { offset: "0%", color: "var(--fz-red)", opacity: 0.28 },
      { offset: "65%", color: "var(--fz-red)", opacity: 0.08 },
      { offset: "100%", color: "var(--fz-red)", opacity: 0 },
    );
  } else if (t150 <= 0.001 && t80 >= 0.999) {
    // 整条曲线均在 80-150ms：纯黄
    strokeStops.push({ offset: "0%", color: "var(--fz-orange)" }, { offset: "100%", color: "var(--fz-orange)" });
    areaStops.push(
      { offset: "0%", color: "var(--fz-orange)", opacity: 0.25 },
      { offset: "65%", color: "var(--fz-orange)", opacity: 0.07 },
      { offset: "100%", color: "var(--fz-orange)", opacity: 0 },
    );
  } else {
    // 跨阈值按实际高度分段：>150 红、80-150 黄、<80 绿
    const hasRed = t150 > 0.001;
    const hasGreen = t80 < 0.999;
    const baseBlend = 0.018;
    const halfGap = hasRed && hasGreen ? Math.min(baseBlend, (t80 - t150) * 0.45) : baseBlend;

    if (hasRed) {
      strokeStops.push(
        { offset: "0%", color: "var(--fz-red)" },
        { offset: pct(Math.max(0, t150 - halfGap)), color: "var(--fz-red)" },
        { offset: pct(Math.min(t80, t150 + halfGap)), color: "var(--fz-orange)" },
      );
    } else {
      strokeStops.push({ offset: "0%", color: "var(--fz-orange)" });
    }
    if (hasGreen) {
      strokeStops.push(
        { offset: pct(Math.max(t150, t80 - halfGap)), color: "var(--fz-orange)" },
        { offset: pct(Math.min(1, t80 + halfGap)), color: "var(--fz-green)" },
        { offset: "100%", color: "var(--fz-green)" },
      );
    } else {
      strokeStops.push({ offset: "100%", color: "var(--fz-orange)" });
    }

    const areaOp = (t: number, base: number) => Number(Math.max(0.02, base * (1 - t * 0.82)).toFixed(3));
    if (hasRed) {
      areaStops.push(
        { offset: "0%", color: "var(--fz-red)", opacity: 0.30 },
        { offset: pct(t150), color: "var(--fz-red)", opacity: areaOp(t150, 0.28) },
        { offset: pct(Math.min(t80, t150 + halfGap)), color: "var(--fz-orange)", opacity: areaOp(t150, 0.23) },
      );
    } else {
      areaStops.push({ offset: "0%", color: "var(--fz-orange)", opacity: 0.28 });
    }
    if (hasGreen) {
      areaStops.push(
        { offset: pct(t80), color: "var(--fz-orange)", opacity: areaOp(t80, 0.20) },
        { offset: pct(Math.min(1, t80 + halfGap)), color: "var(--fz-green)", opacity: areaOp(t80, 0.16) },
        { offset: "100%", color: "var(--fz-green)", opacity: 0 },
      );
    } else {
      areaStops.push({ offset: "100%", color: "var(--fz-orange)", opacity: 0 });
    }
  }

  return { strokeStops, areaStops };
}

interface DisplayBin {
  t: number;
  rawMs: number;
  rawLoss: number;
  rawOk: boolean;
  plotMs: number | null;
}

const MAX_VISUAL_BINS = 64;

/** 隧道 / 转发卡片底部 24h 健康与延迟展示栏：最快 / 平均 / 最慢 / 丢包率 + 分色平滑交互波形 */
export const TunnelLatencyBar: React.FC<TunnelLatencyBarProps> = ({
  summary,
  probing = false,
  onProbe,
  title = "24h 延迟",
  compact = false,
}) => {
  const gradId = useId().replace(/:/g, "");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const points = summary?.points ?? [];
  const hasData = points.length > 0;
  const latestPt = hasData ? points[points.length - 1] : null;

  // 状态灯反映整体健康等级（严格对齐：延迟 <80 绿 / 80-150 黄 / >150 红；丢包 <2% 绿 / 2-10% 黄 / >10% 红）
  const health = useMemo(() => {
    if (!hasData || !summary) {
      return { color: "var(--fz-muted)", dotClass: "bg-default-400", label: "待采集" };
    }
    const loss = summary.packetLoss ?? 0;
    const avg = summary.avgLatency;
    const recentOutage =
      points.length >= 2
        ? !points[points.length - 1].ok && !points[points.length - 2].ok
        : Boolean(latestPt && !latestPt.ok);
    if (avg === null || recentOutage || loss > 10 || avg > 150) {
      return { color: "var(--fz-red)", dotClass: "bg-danger-500", label: "波动/异常" };
    }
    if (loss >= 2 || avg >= 80) {
      return { color: "var(--fz-orange)", dotClass: "bg-warning-500", label: "偏高" };
    }
    return { color: "var(--fz-green)", dotClass: "bg-success-500", label: "健康" };
  }, [hasData, summary, latestPt, points]);

  // 降采样 + Hampel 滤波 + 零相位平滑 + 单调三次样条 + 按延迟阈值垂直分色渐变（viewBox: 240 x 42）
  const chart = useMemo(() => {
    const W = 240;
    const H = 42;
    const padTop = 5;
    const padBottom = 5;
    const usableH = H - padTop - padBottom;
    const defaultGrads = buildLatencyGradients(0, 100, padTop, usableH, H);

    if (points.length === 0) {
      return {
        W,
        H,
        bins: [] as DisplayBin[],
        segments: [] as string[],
        areaPaths: [] as string[],
        coords: [] as Array<{ x: number; y: number; ok: boolean; hasPlot: boolean; plotMs: number | null }>,
        avgY: null as number | null,
        lastValidCoord: null as { x: number; y: number; color: string } | null,
        strokeStops: defaultGrads.strokeStops,
        areaStops: defaultGrads.areaStops,
      };
    }

    // 1. 像素友好分箱降采样（防止 288 点挤在 240px 内产生高频锯齿）
    let bins: DisplayBin[];
    if (points.length <= MAX_VISUAL_BINS) {
      bins = points.map((p) => ({
        t: p.t,
        rawMs: p.ms,
        rawLoss: p.loss,
        rawOk: p.ok,
        plotMs: p.ok ? p.ms : null,
      }));
    } else {
      bins = [];
      const n = points.length;
      for (let b = 0; b < MAX_VISUAL_BINS; b++) {
        const start = Math.floor((b * n) / MAX_VISUAL_BINS);
        const end = Math.max(start + 1, Math.floor(((b + 1) * n) / MAX_VISUAL_BINS));
        let okSum = 0;
        let okCnt = 0;
        let lossSum = 0;
        const cnt = end - start;
        for (let i = start; i < end; i++) {
          const p = points[i];
          lossSum += p.loss;
          if (p.ok && p.ms >= 0) {
            okSum += p.ms;
            okCnt += 1;
          }
        }
        const okFlag = okCnt > 0;
        const rawMs = okFlag ? Math.round((okSum / okCnt) * 10) / 10 : -1;
        const rawLoss = Math.round((lossSum / cnt) * 10) / 10;
        bins.push({
          t: points[end - 1].t,
          rawMs,
          rawLoss,
          rawOk: okFlag,
          plotMs: okFlag ? rawMs : null,
        });
      }
    }

    // 2. 24h 丢包在正常容错内（0%）时，桥接孤立单点抖动断口，避免无谓的折断与红杠；悬停仍显示真实原始状态
    const toleratedZeroLoss = (summary?.packetLoss ?? 0) === 0;
    if (toleratedZeroLoss && bins.length >= 3) {
      for (let i = 1; i < bins.length - 1; i++) {
        if (!bins[i].rawOk && bins[i - 1].rawOk && bins[i + 1].rawOk) {
          bins[i].plotMs = (bins[i - 1].rawMs + bins[i + 1].rawMs) / 2;
        }
      }
    }

    // 3. 按连续有效段执行 Hampel 限幅与轻度零相位平滑
    const smoothedPlot: Array<number | null> = new Array(bins.length).fill(null);
    let segStart = -1;
    const flushSmooth = (segEnd: number) => {
      if (segStart < 0) return;
      const vals: number[] = [];
      for (let i = segStart; i < segEnd; i++) {
        vals.push(bins[i].plotMs as number);
      }
      const smoothed = smoothSegmentValues(vals);
      for (let i = 0; i < smoothed.length; i++) {
        smoothedPlot[segStart + i] = smoothed[i];
      }
      segStart = -1;
    };
    for (let i = 0; i < bins.length; i++) {
      if (bins[i].plotMs !== null) {
        if (segStart < 0) segStart = i;
      } else {
        flushSmooth(i);
      }
    }
    flushSmooth(bins.length);

    const validVals = smoothedPlot.filter((v): v is number => v !== null);
    if (validVals.length === 0) {
      const m = bins.length;
      return {
        W,
        H,
        bins,
        segments: [] as string[],
        areaPaths: [] as string[],
        coords: bins.map((_, idx) => ({
          x: m === 1 ? W / 2 : (idx / (m - 1)) * W,
          y: H - 2,
          ok: false,
          hasPlot: false,
          plotMs: null,
        })),
        avgY: null as number | null,
        lastValidCoord: null as { x: number; y: number; color: string } | null,
        strokeStops: defaultGrads.strokeStops,
        areaStops: defaultGrads.areaStops,
      };
    }

    // 4. 自适应 Y 轴范围：超稳线路居中不放大噪声；高低落差大时顶部仅留适度呼吸空间
    const lo = Math.min(...validVals);
    const hi = Math.max(...validVals);
    const med = medianOf(validVals);
    const minSpan = Math.max(8, med * 0.22);
    let yMin: number;
    let yMax: number;
    if (hi - lo < minSpan) {
      const mid = (lo + hi) / 2;
      yMin = Math.max(0, mid - minSpan * 0.65);
      yMax = yMin + minSpan * 1.3;
    } else {
      const pad = (hi - lo) * 0.14;
      yMin = Math.max(0, lo - pad * 0.7);
      yMax = hi + pad;
    }

    const { strokeStops, areaStops } = buildLatencyGradients(yMin, yMax, padTop, usableH, H);

    const mapY = (ms: number) => {
      if (yMax <= yMin) return padTop + usableH * 0.5;
      const clamped = Math.max(yMin, Math.min(yMax, ms));
      return padTop + usableH * (1 - (clamped - yMin) / (yMax - yMin));
    };

    const m = bins.length;
    const coords = bins.map((b, idx) => {
      const pv = smoothedPlot[idx];
      const hasPlot = pv !== null;
      return {
        x: m === 1 ? W / 2 : (idx / (m - 1)) * W,
        y: hasPlot ? mapY(pv as number) : H - 2,
        ok: b.rawOk,
        hasPlot,
        plotMs: pv,
      };
    });

    // 5. 生成平滑单调三次样条曲线 + 底部柔和面积填充
    const segments: string[] = [];
    const areaPaths: string[] = [];
    let cur: Array<{ x: number; y: number }> = [];
    const flushPath = () => {
      if (cur.length >= 2) {
        const line = buildMonotoneSplinePath(cur);
        segments.push(line);
        areaPaths.push(`${line} L${cur[cur.length - 1].x.toFixed(1)},${H} L${cur[0].x.toFixed(1)},${H} Z`);
      }
      cur = [];
    };
    for (const c of coords) {
      if (c.hasPlot) cur.push({ x: c.x, y: c.y });
      else flushPath();
    }
    flushPath();

    let lastValidCoord: { x: number; y: number; color: string } | null = null;
    for (let i = coords.length - 1; i >= 0; i--) {
      if (coords[i].hasPlot) {
        lastValidCoord = {
          x: coords[i].x,
          y: coords[i].y,
          color: latencyStrokeColor(bins[i].rawOk ? bins[i].rawMs : coords[i].plotMs),
        };
        break;
      }
    }

    const avgY =
      summary?.avgLatency !== null && summary?.avgLatency !== undefined ? mapY(summary.avgLatency) : null;
    return { W, H, bins, segments, areaPaths, coords, avgY, lastValidCoord, strokeStops, areaStops };
  }, [points, summary?.avgLatency, summary?.packetLoss]);

  const activeBin = hoverIdx !== null && chart.bins[hoverIdx] ? chart.bins[hoverIdx] : null;

  const pickIndexFromClientX = (clientX: number, rect: DOMRect) => {
    if (chart.bins.length === 0 || rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const idx = Math.round(ratio * (chart.bins.length - 1));
    setHoverIdx(idx);
  };

  const minColor = latencyColorClass(summary?.minLatency);
  const avgColor = latencyColorClass(summary?.avgLatency);
  const maxColor = latencyColorClass(summary?.maxLatency);
  const lossColor = lossColorClass(summary?.packetLoss);

  return (
    <div className={`fz-cell ${compact ? "px-2 py-1.5 mt-2.5 space-y-1.5" : "px-2.5 py-2 mt-3 space-y-2"}`}>
      {/* 顶栏：健康灯 + 标题 + 动态读数/悬停详情 + 一键检测按钮 */}
      <div className="flex items-center justify-between gap-1.5 min-h-[18px]">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className={`inline-block w-1.5 h-1.5 rounded-full flex-shrink-0 ${health.dotClass}`} />
          <span className="text-[11px] font-medium text-default-600 whitespace-nowrap">{title}</span>
          <span className="text-[11px] text-default-500 tabular-nums truncate">
            {activeBin ? (
              <>
                {fmtClock(activeBin.t)} ·{" "}
                <span className={activeBin.rawOk ? latencyColorClass(activeBin.rawMs) : "text-danger"}>
                  {activeBin.rawOk ? fmtMs(activeBin.rawMs) : "超时"}
                </span>{" "}
                · 丢包{" "}
                <span className={lossColorClass(activeBin.rawLoss)}>{fmtLoss(activeBin.rawLoss)}</span>
              </>
            ) : hasData ? (
              latestPt?.ok ? (
                `最新 ${fmtMs(latestPt.ms)}`
              ) : (
                "最近探测超时"
              )
            ) : compact ? (
              "自动采集"
            ) : (
              "自动定时采集"
            )}
          </span>
        </div>

        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={onProbe}
          disabled={probing}
          title="立即探测一次延迟"
          aria-label={`立即探测${title}`}
          className="inline-flex items-center gap-1 min-h-[28px] px-2 py-1 text-[11px] text-default-500 hover:text-foreground hover:bg-[var(--fz-fill)] transition-colors cursor-pointer flex-shrink-0 disabled:opacity-50"
          style={{ borderRadius: "calc(var(--fz-r-cell) - 2px)" }}
        >
          <svg
            className={`w-3 h-3 ${probing ? "animate-spin text-primary" : ""}`}
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            viewBox="0 0 24 24"
          >
            <path d="M21 12a9 9 0 1 1-2.64-6.36" />
            <path d="M21 3v6h-6" />
          </svg>
          <span>{probing ? "测速中" : "测速"}</span>
        </button>
      </div>

      {/* 四格核心指标：最快 / 平均 / 最慢 / 丢包率（严格按阈值动态着色） */}
      <div className="grid grid-cols-4 gap-1 text-center">
        <div className={`flex flex-col items-center justify-center ${compact ? "px-0.5" : "px-1"} py-1 rounded bg-[var(--fz-card-bg)]/60 border border-[var(--fz-hairline)] min-w-0`}>
          <div className="text-[11px] text-default-500 leading-tight whitespace-nowrap">最快</div>
          <div className={`${compact ? "text-[11.5px]" : "text-xs"} font-bold tabular-nums mt-0.5 leading-tight whitespace-nowrap ${minColor}`}>
            {fmtMs(summary?.minLatency ?? null)}
          </div>
        </div>
        <div className={`flex flex-col items-center justify-center ${compact ? "px-0.5" : "px-1"} py-1 rounded bg-[var(--fz-card-bg)]/60 border border-[var(--fz-hairline)] min-w-0`}>
          <div className="text-[11px] text-default-500 leading-tight whitespace-nowrap">平均</div>
          <div className={`${compact ? "text-[11.5px]" : "text-xs"} font-bold tabular-nums mt-0.5 leading-tight whitespace-nowrap ${avgColor}`}>
            {fmtMs(summary?.avgLatency ?? null)}
          </div>
        </div>
        <div className={`flex flex-col items-center justify-center ${compact ? "px-0.5" : "px-1"} py-1 rounded bg-[var(--fz-card-bg)]/60 border border-[var(--fz-hairline)] min-w-0`}>
          <div className="text-[11px] text-default-500 leading-tight whitespace-nowrap">最慢</div>
          <div className={`${compact ? "text-[11.5px]" : "text-xs"} font-bold tabular-nums mt-0.5 leading-tight whitespace-nowrap ${maxColor}`}>
            {fmtMs(summary?.maxLatency ?? null)}
          </div>
        </div>
        <div className={`flex flex-col items-center justify-center ${compact ? "px-0.5" : "px-1"} py-1 rounded bg-[var(--fz-card-bg)]/60 border border-[var(--fz-hairline)] min-w-0`}>
          <div className="text-[11px] text-default-500 leading-tight whitespace-nowrap">丢包率</div>
          <div className={`${compact ? "text-[11.5px]" : "text-xs"} font-bold tabular-nums mt-0.5 leading-tight whitespace-nowrap ${lossColor}`}>
            {fmtLoss(summary?.packetLoss ?? null)}
          </div>
        </div>
      </div>

      {/* 24 小时按延迟阈值分色平滑波形图 */}
      <div
        className={`relative ${compact ? "h-9" : "h-10"} w-full select-none touch-pan-y`}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseMove={(e) => pickIndexFromClientX(e.clientX, e.currentTarget.getBoundingClientRect())}
        onMouseLeave={() => setHoverIdx(null)}
        onTouchMove={(e) => {
          if (e.touches[0]) pickIndexFromClientX(e.touches[0].clientX, e.currentTarget.getBoundingClientRect());
        }}
        onTouchEnd={() => setHoverIdx(null)}
      >
        {!hasData ? (
          <div className="h-full w-full flex items-center justify-center border border-dashed border-[var(--fz-hairline)] rounded text-[11px] text-default-400 px-1 truncate">
            {compact ? "点「测速」或等待自动采集" : "暂无 24h 波形，点击右上角「测速」或等待自动采集"}
          </div>
        ) : (
          <svg
            role="img"
            aria-label={`${title} 24小时趋势图：当前状态${health.label}，最快 ${fmtMs(summary?.minLatency ?? null)}，平均 ${fmtMs(summary?.avgLatency ?? null)}，最慢 ${fmtMs(summary?.maxLatency ?? null)}，丢包率 ${fmtLoss(summary?.packetLoss ?? null)}`}
            viewBox={`0 0 ${chart.W} ${chart.H}`}
            preserveAspectRatio="none"
            className="w-full h-full overflow-visible"
          >
            <defs>
              <linearGradient
                id={`fzStrokeGrad-${gradId}`}
                gradientUnits="userSpaceOnUse"
                x1={0}
                y1={0}
                x2={0}
                y2={chart.H}
              >
                {chart.strokeStops.map((s, i) => (
                  <stop key={i} offset={s.offset} stopColor={s.color} />
                ))}
              </linearGradient>
              <linearGradient
                id={`fzAreaGrad-${gradId}`}
                gradientUnits="userSpaceOnUse"
                x1={0}
                y1={0}
                x2={0}
                y2={chart.H}
              >
                {chart.areaStops.map((s, i) => (
                  <stop key={i} offset={s.offset} stopColor={s.color} stopOpacity={s.opacity} />
                ))}
              </linearGradient>
            </defs>

            {/* 平均延迟虚线参考基线 */}
            {chart.avgY !== null && (
              <line
                x1={0}
                y1={chart.avgY}
                x2={chart.W}
                y2={chart.avgY}
                stroke="var(--fz-hairline-strong)"
                strokeOpacity={0.75}
                strokeWidth={0.8}
                strokeDasharray="3 3"
                vectorEffect="non-scaling-stroke"
              />
            )}

            {/* 阈值分色面积渐变 */}
            {chart.areaPaths.map((d, i) => (
              <path key={`a-${i}`} d={d} fill={`url(#fzAreaGrad-${gradId})`} />
            ))}

            {/* 阈值分色平滑单调三次样条波形 */}
            {chart.segments.map((d, i) => (
              <path
                key={`l-${i}`}
                d={d}
                fill="none"
                stroke={`url(#fzStrokeGrad-${gradId})`}
                strokeWidth={1.75}
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            ))}

            {/* 仅有 1 个有效点时画中轴基线 */}
            {chart.bins.length === 1 && chart.coords[0]?.hasPlot && (
              <line
                x1={0}
                y1={chart.coords[0].y}
                x2={chart.W}
                y2={chart.coords[0].y}
                stroke={latencyStrokeColor(chart.bins[0].rawMs)}
                strokeOpacity={0.35}
                strokeWidth={1.2}
                strokeDasharray="2 3"
                vectorEffect="non-scaling-stroke"
              />
            )}

            {/* 实际断连采样点底部红标（仅未桥接的真实异常段显示） */}
            {chart.coords.map((c, idx) =>
              !c.hasPlot ? (
                <line
                  key={`f-${idx}`}
                  x1={c.x}
                  y1={chart.H - 7}
                  x2={c.x}
                  y2={chart.H - 1}
                  stroke="var(--fz-red)"
                  strokeWidth={1.8}
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null,
            )}

            {/* 悬停垂线 */}
            {hoverIdx !== null && chart.coords[hoverIdx] && (
              <line
                x1={chart.coords[hoverIdx].x}
                y1={0}
                x2={chart.coords[hoverIdx].x}
                y2={chart.H}
                stroke="var(--fz-muted)"
                strokeWidth={1}
                strokeDasharray="2 2"
                vectorEffect="non-scaling-stroke"
              />
            )}
          </svg>
        )}

        {/* 单有效点 / 最新端点 / 悬停点采用百分比定位纯圆节点，颜色同步该点实际延迟等级 */}
        {hasData && hoverIdx === null && chart.bins.length === 1 && chart.coords[0]?.hasPlot && (
          <span
            className="pointer-events-none absolute w-2 h-2 rounded-full -translate-x-1/2 -translate-y-1/2 ring-2 ring-[var(--fz-surface)]"
            style={{
              left: `${(chart.coords[0].x / chart.W) * 100}%`,
              top: `${(chart.coords[0].y / chart.H) * 100}%`,
              backgroundColor: latencyStrokeColor(chart.bins[0].rawMs),
            }}
          />
        )}
        {hasData && hoverIdx === null && chart.bins.length > 1 && chart.lastValidCoord && (
          <span
            className="pointer-events-none absolute w-1.5 h-1.5 rounded-full -translate-x-1/2 -translate-y-1/2 ring-[1.5px] ring-[var(--fz-surface)]"
            style={{
              left: `${(chart.lastValidCoord.x / chart.W) * 100}%`,
              top: `${(chart.lastValidCoord.y / chart.H) * 100}%`,
              backgroundColor: chart.lastValidCoord.color,
            }}
          />
        )}
        {hasData && hoverIdx !== null && chart.coords[hoverIdx] && activeBin && (
          <span
            className="pointer-events-none absolute w-2 h-2 rounded-full -translate-x-1/2 -translate-y-1/2 ring-2 ring-[var(--fz-surface)]"
            style={{
              left: `${(chart.coords[hoverIdx].x / chart.W) * 100}%`,
              top: `${(chart.coords[hoverIdx].y / chart.H) * 100}%`,
              backgroundColor: activeBin.rawOk ? latencyStrokeColor(activeBin.rawMs) : "var(--fz-red)",
            }}
          />
        )}
      </div>
    </div>
  );
};

export default TunnelLatencyBar;

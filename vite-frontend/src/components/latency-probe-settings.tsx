import { useEffect, useState } from "react";
import { Button } from "@heroui/button";
import { Card, CardBody, CardHeader } from "@heroui/card";
import { Divider } from "@heroui/divider";
import toast from "react-hot-toast";

import { getLatencyPolicy, saveLatencyPolicy } from "@/api";

const DEFAULT_INTERVAL_SEC = 60;

const PRESETS: Array<{ value: number; label: string; tag: string }> = [
  { value: 10, label: "10 秒", tag: "超高频" },
  { value: 20, label: "20 秒", tag: "高频" },
  { value: 30, label: "30 秒", tag: "较快" },
  { value: 60, label: "1 分钟", tag: "默认" },
  { value: 180, label: "3 分钟", tag: "均衡" },
  { value: 600, label: "10 分钟", tag: "节能" },
  { value: 1800, label: "30 分钟", tag: "省电" },
  { value: 3600, label: "60 分钟", tag: "极省" },
  { value: 0, label: "关闭自动", tag: "仅手动" },
];

const formatIntervalLabel = (sec: number): string => {
  if (sec <= 0) return "已关闭自动";
  if (sec < 60) return `每 ${sec} 秒`;
  if (sec % 60 === 0) return `每 ${sec / 60} 分钟`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `每 ${m} 分 ${s} 秒`;
};

/** 隧道与转发 24h 延迟自动探测间隔配置：支持 10s–60m 预设档位与关闭 */
export default function LatencyProbeSettings() {
  const [intervalSec, setIntervalSec] = useState<number>(DEFAULT_INTERVAL_SEC);
  const [original, setOriginal] = useState<number>(DEFAULT_INTERVAL_SEC);
  const [supported, setSupported] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);

  const load = async () => {
    try {
      const res = await getLatencyPolicy();
      if (res.code === 0 && res.data) {
        const v =
          res.data.intervalSec !== undefined && res.data.intervalSec !== null
            ? Number(res.data.intervalSec)
            : Number(res.data.intervalMin ?? 1) * 60;
        const safeV = Number.isFinite(v) ? v : DEFAULT_INTERVAL_SEC;
        setIntervalSec(safeV);
        setOriginal(safeV);
      } else {
        setSupported(false);
      }
    } catch {
      setSupported(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  if (!supported) return null;

  const valid =
    intervalSec === 0 || (Number.isInteger(intervalSec) && intervalSec >= 10 && intervalSec <= 3600);
  const changed = intervalSec !== original;

  const handleSave = async () => {
    if (!valid) return;
    setSaving(true);
    try {
      const res = await saveLatencyPolicy({ intervalSec });
      if (res.code === 0 && res.data) {
        const next = Number(res.data.intervalSec ?? intervalSec);
        setIntervalSec(next);
        setOriginal(next);
        toast.success(
          next === 0
            ? "已关闭自动探测，仅保留卡片手动「测速」与「诊断」采样"
            : `探测间隔已保存为${formatIntervalLabel(next)}`,
        );
      } else {
        toast.error(res.msg || "保存失败");
      }
    } catch {
      toast.error("保存失败，请重试");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="fz-card">
      <CardHeader className="px-5 py-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 w-full">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-[16px] font-semibold text-foreground">延迟自动探测间隔</h2>
              <span className="fz-cell !rounded-[calc(var(--fz-r-btn)-2px)] px-2 py-0.5 text-[11px] font-medium text-default-500 tabular-nums">
                当前{formatIntervalLabel(original)}
              </span>
            </div>
            <p className="text-xs text-default-500 mt-0.5">
              控制隧道链路与转发落地 24h 延迟波形图的自动采样频率（默认 1 分钟），支持 10 秒高频监控，保存后即时生效
            </p>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0 self-end sm:self-center">
            <Button
              size="sm"
              color="primary"
              className="whitespace-nowrap"
              onPress={handleSave}
              isLoading={saving}
              isDisabled={!valid || !changed || saving}
            >
              {saving ? "保存中..." : "保存间隔"}
            </Button>
          </div>
        </div>
      </CardHeader>
      <Divider />
      <CardBody className="px-5 py-5">
        <div className="grid grid-cols-3 md:grid-cols-9 gap-2">
          {PRESETS.map((p) => {
            const active = intervalSec === p.value;
            return (
              <button
                key={p.value}
                type="button"
                onClick={() => setIntervalSec(p.value)}
                className={`px-2 py-2 text-center border transition-colors cursor-pointer ${
                  active
                    ? "bg-primary/15 border-primary text-primary font-semibold"
                    : "fz-cell hover:bg-[var(--fz-fill)] text-foreground"
                }`}
                style={{ borderRadius: "var(--fz-r-cell)" }}
              >
                <div className="text-xs leading-tight whitespace-nowrap">{p.label}</div>
                <div className={`text-[10px] mt-0.5 leading-tight ${active ? "text-primary/80" : "text-default-400"}`}>
                  {p.tag}
                </div>
              </button>
            );
          })}
        </div>
      </CardBody>
    </Card>
  );
}

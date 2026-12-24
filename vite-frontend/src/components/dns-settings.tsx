import { useEffect, useState } from "react";
import { Button } from "@heroui/button";
import { Card, CardBody, CardHeader } from "@heroui/card";
import { Chip } from "@heroui/chip";
import { Divider } from "@heroui/divider";
import { Input } from "@heroui/input";
import { Select, SelectItem } from "@heroui/select";
import toast from "react-hot-toast";

import {
  type CfZoneItem,
  getDnsConfig,
  saveDnsConfig,
  syncDnsZones,
} from "@/api";
import { formatBeijingDateTime } from "@/utils/beijing-time";

const fmtTime = (ms?: number | null) => formatBeijingDateTime(ms, true);

/**
 * 策略 DNS（Cloudflare）账号凭证与域名同步配置卡片。
 * 凭证存入面板内部 system_setting，支持 API Token 与 Global API Key 双模式。
 */
export default function DnsSettings() {
  const [authMode, setAuthMode] = useState<"token" | "global">("token");
  const [email, setEmail] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [hasApiKey, setHasApiKey] = useState(false);
  const [apiKeyMask, setApiKeyMask] = useState("");
  const [zones, setZones] = useState<CfZoneItem[]>([]);
  const [updatedAt, setUpdatedAt] = useState(0);
  const [busy, setBusy] = useState<"" | "save" | "sync" | "clear">("");

  const applyResponse = (data: any) => {
    if (!data) return;
    setAuthMode(data.authMode === "global" ? "global" : "token");
    setEmail(data.email || "");
    setApiKey("");
    setHasApiKey(Boolean(data.hasApiKey));
    setApiKeyMask(data.apiKeyMask || "");
    setZones(Array.isArray(data.zones) ? data.zones : []);
    setUpdatedAt(Number(data.updatedAt) || 0);
  };

  const load = async () => {
    try {
      const res = await getDnsConfig();
      if (res.code === 0 && res.data) {
        applyResponse(res.data);
      }
    } catch {
      // 忽略加载失败
    }
  };

  useEffect(() => {
    load();
  }, []);

  const hasCredential = apiKey.trim().length > 0 || hasApiKey;
  const canSubmit =
    hasCredential && (authMode === "token" || email.trim().length > 0);

  const handleSave = async () => {
    if (!canSubmit) {
      toast.error(
        authMode === "global"
          ? "请填写 Cloudflare 账号邮箱和 Global API Key"
          : "请填写 Cloudflare API Token",
      );
      return;
    }
    setBusy("save");
    try {
      const res = await saveDnsConfig({
        authMode,
        email: email.trim(),
        apiKey: apiKey.trim() || undefined,
        syncZones: true,
      });
      if (res.code === 0 && res.data) {
        applyResponse(res.data);
        toast.success(`保存成功，已同步 ${res.data.zones?.length ?? 0} 个 Cloudflare 域名`);
      } else {
        toast.error(res.msg || "保存失败");
      }
    } catch {
      toast.error("保存失败，请检查网络连接");
    } finally {
      setBusy("");
    }
  };

  const handleSync = async () => {
    if (!canSubmit) {
      toast.error("请先输入 Cloudflare API 凭证");
      return;
    }
    setBusy("sync");
    try {
      const res = await syncDnsZones({
        authMode,
        email: email.trim(),
        apiKey: apiKey.trim() || undefined,
        save: true,
      });
      if (res.code === 0 && res.data) {
        applyResponse(res.data);
        toast.success(`已获取当前账号下 ${res.data.zones?.length ?? 0} 个域名`);
      } else {
        toast.error(res.msg || "获取域名列表失败");
      }
    } catch {
      toast.error("获取域名列表失败，请重试");
    } finally {
      setBusy("");
    }
  };

  const handleClear = async () => {
    setBusy("clear");
    try {
      const res = await saveDnsConfig({ clear: true });
      if (res.code === 0 && res.data) {
        applyResponse(res.data);
        toast.success("已清空 Cloudflare DNS 配置");
      } else {
        toast.error(res.msg || "清空失败");
      }
    } catch {
      toast.error("清空失败");
    } finally {
      setBusy("");
    }
  };

  return (
    <Card className="fz-card">
      <CardHeader className="px-5 py-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 w-full">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-[16px] font-semibold text-foreground">
                策略 DNS (Cloudflare)
              </h2>
              <span className="fz-cell !rounded-[calc(var(--fz-r-btn)-2px)] px-2 py-0.5 text-[11px] font-medium text-default-500 tabular-nums">
                {zones.length > 0 ? `已同步 ${zones.length} 个域名` : hasApiKey ? "已配置凭证" : "未配置"}
              </span>
            </div>
            <p className="text-xs text-default-500 mt-0.5">
              绑定 Cloudflare 账号获取全部域名，供多入口隧道配置域名入口及峰值带宽/累计流量自动切换（仅管理 A 记录）
            </p>
          </div>

          <div className="flex items-center gap-2 flex-shrink-0 self-end sm:self-center">
            <Button
              size="sm"
              variant="flat"
              color="primary"
              isLoading={busy === "sync"}
              isDisabled={busy !== "" || !canSubmit}
              onPress={handleSync}
              className="whitespace-nowrap"
            >
              获取域名
            </Button>
            <Button
              size="sm"
              color="primary"
              isLoading={busy === "save"}
              isDisabled={busy !== "" || !canSubmit}
              onPress={handleSave}
              className="whitespace-nowrap"
            >
              保存并同步
            </Button>
          </div>
        </div>
      </CardHeader>

      <Divider />

      <CardBody className="px-5 py-5 space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          <Select
            label="Cloudflare 认证方式"
            selectedKeys={[authMode]}
            onSelectionChange={(keys) => {
              const v = Array.from(keys)[0] as string;
              if (v === "token" || v === "global") setAuthMode(v);
            }}
            variant="bordered"
            size="sm"
            description={
              authMode === "token"
                ? "推荐：在 CF 控制台创建 API Token，授予「区域:读取」+「DNS:编辑」权限"
                : "使用账号邮箱 + Cloudflare Global API Key 认证"
            }
          >
            <SelectItem key="token">API Token（推荐）</SelectItem>
            <SelectItem key="global">Global API Key（邮箱 + 全局密钥）</SelectItem>
          </Select>

          {authMode === "global" ? (
            <Input
              label="Cloudflare 账号邮箱"
              placeholder="例如 user@example.com"
              value={email}
              onValueChange={setEmail}
              variant="bordered"
              size="sm"
            />
          ) : (
            <Input
              label="API Token"
              type="password"
              placeholder={
                hasApiKey
                  ? `已保存 (${apiKeyMask})，留空则保持不变`
                  : "输入具有 Zone:Read 和 DNS:Edit 权限的 Token"
              }
              value={apiKey}
              onValueChange={setApiKey}
              variant="bordered"
              size="sm"
            />
          )}
        </div>

        {authMode === "global" && (
          <Input
            label="Global API Key"
            type="password"
            placeholder={
              hasApiKey
                ? `已保存 (${apiKeyMask})，留空则保持不变`
                : "输入 Cloudflare Global API Key"
            }
            value={apiKey}
            onValueChange={setApiKey}
            variant="bordered"
            size="sm"
          />
        )}

        {/* 已同步账号域名展示 */}
        <div className="fz-cell p-3.5 space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="text-xs font-semibold text-foreground">
              当前账号可用域名
              {zones.length > 0 && (
                <span className="ml-1.5 text-default-500 font-normal tabular-nums">
                  ({zones.length})
                </span>
              )}
            </div>
            <div className="flex items-center gap-3 text-[11px] text-default-500">
              {updatedAt > 0 && <span>同步时间：{fmtTime(updatedAt)}</span>}
              {hasApiKey && (
                <button
                  type="button"
                  disabled={busy !== ""}
                  onClick={handleClear}
                  className="text-danger hover:underline cursor-pointer disabled:opacity-50"
                >
                  {busy === "clear" ? "清空中..." : "清空凭证"}
                </button>
              )}
            </div>
          </div>

          {zones.length === 0 ? (
            <p className="text-xs text-default-500 leading-relaxed">
              暂无已同步域名。填写上方 Cloudflare 参数后点击「获取域名」或「保存并同步」，即可拉取该账号下所有托管根域名；之后在「隧道管理」新建或编辑隧道时即可直接输入子域名绑定入口机。
            </p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {zones.map((z) => (
                <div
                  key={z.id}
                  className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-[var(--fz-surface)] border border-[var(--fz-hairline)] min-w-0"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-foreground truncate" title={z.name}>
                      {z.name}
                    </div>
                    <div className="text-[10px] font-mono text-default-400 truncate" title={z.id}>
                      Zone: {z.id.slice(0, 10)}…
                    </div>
                  </div>
                  <Chip
                    size="sm"
                    variant="flat"
                    color={z.status === "active" || !z.status ? "success" : "warning"}
                    className="text-[10px] h-5 flex-shrink-0"
                  >
                    {z.status === "active" || !z.status ? "正常" : z.status}
                  </Chip>
                </div>
              ))}
            </div>
          )}
        </div>
      </CardBody>
    </Card>
  );
}

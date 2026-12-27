import { isNodePaused, loadNodePauseMap } from "../agent/node-pause";
import type { PanelDB } from "../db/queries";
import type { NodeTelemetrySnapshot } from "./node";
import { fail, ok, type R } from "../utils/validation";

export const CF_DNS_CONFIG_KEY = "cf_dns_config";
export const TUNNEL_DNS_POLICIES_KEY = "tunnel_dns_policies";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const DEFAULT_TTL = 60;
const DEFAULT_COOLDOWN_SEC = 180; // 3 分钟
const DEFAULT_PEAK_DURATION_SEC = 30;
const TTL_PROPAGATION_BUFFER_SEC = 30; // TTL(60s) + 30s 缓存尾流缓冲 = 90s 稳定保护期
const TTL_TAIL_MARGIN_MAX_RATIO = 0.15; // 累计流量 TTL 尾流预留上限（最多提前 15%）
const LARGE_DL_ACTIVE_MBPS = 16; // 持续 ≥ 16 Mbps (2 MB/s) 视为高速传输中
const LARGE_DL_IDLE_MBPS = 8; // 回落至 < 8 Mbps (1 MB/s) 视为大文件传输结束
const LARGE_DL_SUSTAINED_MS = 20_000; // 连续高速传输 ≥ 20 秒认定为大文件下载

function ttlGraceDurationMs(ttl: number): number {
  const effectiveTtl = ttl === 1 ? 300 : Math.max(60, ttl || DEFAULT_TTL);
  return (effectiveTtl + TTL_PROPAGATION_BUFFER_SEC) * 1000;
}
const IPV4_RE =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const DOMAIN_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export interface CfZoneItem {
  id: string;
  name: string;
  status?: string;
}

export interface CfDnsConfig {
  authMode: "token" | "global";
  email: string;
  apiKey: string;
  zones: CfZoneItem[];
  updatedAt: number;
}

export interface TunnelDnsPolicy {
  enabled: boolean;
  domain: string;
  zoneId: string;
  zoneName: string;
  recordId: string;
  ttl: number;
  syncInIp: boolean;
  peakBandwidthMbps: number;
  peakDurationSec: number;
  trafficLimitMb: number;
  cooldownSec: number;
  deferOnLargeDownload: boolean;
  activeNodeId: number;
  activeIp: string;
  activeSinceMs: number;
  activeTrafficBytes: number;
  lastSampleUpBytes: number;
  lastSampleDownBytes: number;
  highBwSinceMs: number;
  sustainedTransferSinceMs: number;
  pendingSwitchReason: string;
  propagationUntil: number; // TTL 传播与旧入口排空稳定截止时间戳（期间禁止自动再次切出，防 DNS 震荡）
  drainingNodeId: number; // 刚切出、正在等待 TTL 缓存排空的旧入口 ID
  currentBandwidthMbps: number;
  cooldownUntil: Record<string, number>;
  lastSwitchAt: number;
  lastSwitchReason: string;
  lastError: string;
}

export interface TunnelDnsPolicyInput {
  enabled?: boolean;
  domain?: string;
  preferredNodeId?: number;
  peakBandwidthMbps?: number;
  peakDurationSec?: number;
  trafficLimitMb?: number;
  cooldownSec?: number;
  deferOnLargeDownload?: boolean;
  ttl?: number;
  syncInIp?: boolean;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface CfApiResponse<T> {
  success: boolean;
  result: T;
  result_info?: {
    page?: number;
    per_page?: number;
    total_count?: number;
    total_pages?: number;
  };
  errors?: Array<{ code?: number; message?: string }>;
}

interface CfDnsRecord {
  id: string;
  name: string;
  type: string;
  content: string;
  ttl?: number;
  proxied?: boolean;
}

export function isValidIpv4(ip: string): boolean {
  return IPV4_RE.test(ip.trim());
}

export function normalizeDomain(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

export function isValidDomain(domain: string): boolean {
  return DOMAIN_RE.test(normalizeDomain(domain));
}

function maskSecret(s: string): string {
  const v = s.trim();
  if (!v) return "";
  if (v.length <= 8) return "****";
  return `${v.slice(0, 4)}****${v.slice(-4)}`;
}

function detectAuthMode(authMode: unknown, email: string, apiKey: string): "token" | "global" {
  if (authMode === "global" || authMode === "0" || authMode === 0) return "global";
  if (authMode === "token" || authMode === "1" || authMode === 1) return "token";
  // 参考 dnsmgr-cf：纯 32-40 位 hex 且填写邮箱自动识别为 Global API Key，否则为 API Token
  return /^[0-9a-f]{32,40}$/i.test(apiKey) && email !== "" ? "global" : "token";
}

export function loadCfDnsConfig(db: PanelDB): CfDnsConfig {
  const raw = db.getSetting(CF_DNS_CONFIG_KEY).trim();
  if (!raw) {
    return { authMode: "token", email: "", apiKey: "", zones: [], updatedAt: 0 };
  }
  try {
    const obj = JSON.parse(raw) as Partial<CfDnsConfig>;
    const email = typeof obj.email === "string" ? obj.email.trim() : "";
    const apiKey = typeof obj.apiKey === "string" ? obj.apiKey.trim() : "";
    const zones: CfZoneItem[] = Array.isArray(obj.zones)
      ? obj.zones
          .filter((z) => z && typeof z.id === "string" && typeof z.name === "string")
          .map((z) => ({
            id: z.id.trim(),
            name: normalizeDomain(z.name),
            status: typeof z.status === "string" ? z.status : "active",
          }))
          .filter((z) => z.id !== "" && z.name !== "")
      : [];
    return {
      authMode: detectAuthMode(obj.authMode, email, apiKey),
      email,
      apiKey,
      zones,
      updatedAt: Number.isFinite(Number(obj.updatedAt)) ? Math.trunc(Number(obj.updatedAt)) : 0,
    };
  } catch {
    return { authMode: "token", email: "", apiKey: "", zones: [], updatedAt: 0 };
  }
}

export function saveCfDnsConfig(db: PanelDB, cfg: CfDnsConfig): void {
  db.setSetting(CF_DNS_CONFIG_KEY, JSON.stringify(cfg));
}

export function publicCfDnsConfig(cfg: CfDnsConfig) {
  return {
    authMode: cfg.authMode,
    email: cfg.email,
    hasApiKey: cfg.apiKey.length > 0,
    apiKeyMask: maskSecret(cfg.apiKey),
    zones: cfg.zones,
    updatedAt: cfg.updatedAt,
  };
}

function normalizePolicy(raw: Partial<TunnelDnsPolicy>): TunnelDnsPolicy {
  const cooldownUntil: Record<string, number> = {};
  if (raw.cooldownUntil && typeof raw.cooldownUntil === "object") {
    for (const [k, v] of Object.entries(raw.cooldownUntil)) {
      const ts = Number(v);
      if (/^\d+$/.test(k) && Number.isFinite(ts) && ts > 0) {
        cooldownUntil[k] = Math.trunc(ts);
      }
    }
  }
  const numNonNeg = (v: unknown, def = 0): number => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : def;
  };
  const intNonNeg = (v: unknown, def = 0): number => Math.trunc(numNonNeg(v, def));
  const ttlRaw = intNonNeg(raw.ttl, DEFAULT_TTL);
  return {
    enabled: Boolean(raw.enabled),
    domain: typeof raw.domain === "string" ? normalizeDomain(raw.domain) : "",
    zoneId: typeof raw.zoneId === "string" ? raw.zoneId.trim() : "",
    zoneName: typeof raw.zoneName === "string" ? normalizeDomain(raw.zoneName) : "",
    recordId: typeof raw.recordId === "string" ? raw.recordId.trim() : "",
    ttl: ttlRaw === 1 || ttlRaw >= 60 ? ttlRaw : DEFAULT_TTL,
    syncInIp: raw.syncInIp !== false,
    peakBandwidthMbps: Math.round(numNonNeg(raw.peakBandwidthMbps, 0) * 100) / 100,
    peakDurationSec: Math.max(5, intNonNeg(raw.peakDurationSec, DEFAULT_PEAK_DURATION_SEC) || DEFAULT_PEAK_DURATION_SEC),
    trafficLimitMb: Math.round(numNonNeg(raw.trafficLimitMb, 0) * 100) / 100,
    cooldownSec: intNonNeg(raw.cooldownSec, DEFAULT_COOLDOWN_SEC),
    deferOnLargeDownload: raw.deferOnLargeDownload !== false,
    activeNodeId: intNonNeg(raw.activeNodeId, 0),
    activeIp: typeof raw.activeIp === "string" ? raw.activeIp.trim() : "",
    activeSinceMs: intNonNeg(raw.activeSinceMs, 0),
    activeTrafficBytes: intNonNeg(raw.activeTrafficBytes, 0),
    lastSampleUpBytes: intNonNeg(raw.lastSampleUpBytes, 0),
    lastSampleDownBytes: intNonNeg(raw.lastSampleDownBytes, 0),
    highBwSinceMs: intNonNeg(raw.highBwSinceMs, 0),
    sustainedTransferSinceMs: intNonNeg(raw.sustainedTransferSinceMs, 0),
    pendingSwitchReason: typeof raw.pendingSwitchReason === "string" ? raw.pendingSwitchReason : "",
    propagationUntil: intNonNeg(raw.propagationUntil, 0),
    drainingNodeId: intNonNeg(raw.drainingNodeId, 0),
    currentBandwidthMbps: Math.round(numNonNeg(raw.currentBandwidthMbps, 0) * 100) / 100,
    cooldownUntil,
    lastSwitchAt: intNonNeg(raw.lastSwitchAt, 0),
    lastSwitchReason: typeof raw.lastSwitchReason === "string" ? raw.lastSwitchReason : "",
    lastError: typeof raw.lastError === "string" ? raw.lastError : "",
  };
}

export function loadTunnelDnsPolicies(db: PanelDB): Map<number, TunnelDnsPolicy> {
  const out = new Map<number, TunnelDnsPolicy>();
  const raw = db.getSetting(TUNNEL_DNS_POLICIES_KEY).trim();
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as Record<string, Partial<TunnelDnsPolicy>>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    for (const [k, v] of Object.entries(parsed)) {
      const id = parseInt(k, 10);
      if (Number.isInteger(id) && id > 0 && v && typeof v === "object") {
        out.set(id, normalizePolicy(v));
      }
    }
  } catch {
    // 忽略损坏数据
  }
  return out;
}

export function saveTunnelDnsPolicies(db: PanelDB, map: Map<number, TunnelDnsPolicy>): void {
  const obj: Record<string, TunnelDnsPolicy> = {};
  for (const [id, p] of map.entries()) {
    if (Number.isInteger(id) && id > 0) {
      obj[String(id)] = p;
    }
  }
  db.setSetting(TUNNEL_DNS_POLICIES_KEY, JSON.stringify(obj));
}

export function matchZoneForDomain(domain: string, zones: CfZoneItem[]): CfZoneItem | null {
  const norm = normalizeDomain(domain);
  if (!norm) return null;
  let best: CfZoneItem | null = null;
  for (const z of zones) {
    const zn = normalizeDomain(z.name);
    if (!zn) continue;
    if (norm === zn || norm.endsWith(`.${zn}`)) {
      if (!best || zn.length > best.name.length) {
        best = { ...z, name: zn };
      }
    }
  }
  return best;
}

// ---------- Cloudflare DNS API v4 客户端（参考 dnsmgr-cf） ----------

async function cfRequest<T>(
  cfg: CfDnsConfig,
  method: string,
  path: string,
  params?: Record<string, unknown>,
  fetchImpl: FetchLike = fetch,
): Promise<CfApiResponse<T>> {
  if (!cfg.apiKey) {
    throw new Error("请先在系统设置中配置 Cloudflare API 凭证");
  }
  if (cfg.authMode === "global" && !cfg.email) {
    throw new Error("Global API Key 模式必须填写 Cloudflare 账号邮箱");
  }

  let url = `${CF_API_BASE}${path}`;
  const headers: Record<string, string> =
    cfg.authMode === "global"
      ? { "X-Auth-Email": cfg.email, "X-Auth-Key": cfg.apiKey }
      : { Authorization: `Bearer ${cfg.apiKey}` };

  let body: string | undefined;
  if (method === "GET" || method === "DELETE") {
    if (params) {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) {
        if (v !== null && v !== undefined && v !== "") {
          sp.set(k, String(v));
        }
      }
      const qs = sp.toString();
      if (qs) url += `?${qs}`;
    }
  } else if (params) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(params);
  }

  const resp = await fetchImpl(url, { method, headers, body });
  let data: CfApiResponse<T> | null = null;
  try {
    data = (await resp.json()) as CfApiResponse<T>;
  } catch {
    throw new Error(`Cloudflare 接口返回异常 (HTTP ${resp.status})`);
  }
  if (!data || !data.success) {
    const msg = data?.errors?.[0]?.message || `Cloudflare API 错误 (HTTP ${resp.status})`;
    throw new Error(msg);
  }
  return data;
}

export async function listCfZones(
  cfg: CfDnsConfig,
  fetchImpl: FetchLike = fetch,
): Promise<CfZoneItem[]> {
  const all: CfZoneItem[] = [];
  for (let page = 1; page <= 20; page++) {
    const res = await cfRequest<Array<{ id: string; name: string; status?: string }>>(
      cfg,
      "GET",
      "/zones",
      { page, per_page: 50 },
      fetchImpl,
    );
    for (const z of res.result || []) {
      if (z?.id && z?.name) {
        all.push({ id: z.id, name: normalizeDomain(z.name), status: z.status || "active" });
      }
    }
    const totalPages = res.result_info?.total_pages ?? 1;
    if (page >= totalPages || !res.result || res.result.length === 0) break;
  }
  all.sort((a, b) => a.name.localeCompare(b.name));
  return all;
}

/**
 * 新建/修改隧道域名入口：查询该完整域名下所有同名旧记录（A / AAAA / CNAME 等），
 * 若被占用则全部删除后新建干净的 A 记录（仅 DNS，不开启小黄云）。
 */
export async function replaceCfARecord(
  cfg: CfDnsConfig,
  zoneId: string,
  domain: string,
  ipv4: string,
  ttl = DEFAULT_TTL,
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const normDomain = normalizeDomain(domain);
  const ip = ipv4.trim();
  if (!isValidDomain(normDomain)) {
    throw new Error(`策略域名格式无效: ${domain}`);
  }
  if (!isValidIpv4(ip)) {
    throw new Error(`入口节点 IP (${ipv4}) 不是有效的 IPv4 地址，无法创建 A 记录`);
  }

  const existing = await cfRequest<CfDnsRecord[]>(
    cfg,
    "GET",
    `/zones/${zoneId}/dns_records`,
    { name: normDomain, per_page: 100 },
    fetchImpl,
  );
  for (const rec of existing.result || []) {
    if (rec?.id && normalizeDomain(rec.name) === normDomain) {
      await cfRequest(cfg, "DELETE", `/zones/${zoneId}/dns_records/${rec.id}`, undefined, fetchImpl);
    }
  }

  const created = await cfRequest<CfDnsRecord>(
    cfg,
    "POST",
    `/zones/${zoneId}/dns_records`,
    {
      type: "A",
      name: normDomain,
      content: ip,
      ttl: ttl === 1 || ttl >= 60 ? ttl : DEFAULT_TTL,
      proxied: false,
      comment: "ForwardZ Strategy DNS",
    },
    fetchImpl,
  );
  return created.result.id;
}

/**
 * 运行时无缝切换入口：优先 PATCH 原 A 记录（单次原子更新、零解析空窗），
 * 若原记录在 CF 侧被手动删除/失效则自动回退到删旧建新流程。
 */
export async function updateOrReplaceCfARecord(
  cfg: CfDnsConfig,
  zoneId: string,
  recordId: string,
  domain: string,
  ipv4: string,
  ttl = DEFAULT_TTL,
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const normDomain = normalizeDomain(domain);
  const ip = ipv4.trim();
  if (!isValidIpv4(ip)) {
    throw new Error(`目标入口节点 IP (${ipv4}) 不是有效的 IPv4 地址`);
  }
  if (recordId) {
    try {
      const updated = await cfRequest<CfDnsRecord>(
        cfg,
        "PATCH",
        `/zones/${zoneId}/dns_records/${recordId}`,
        {
          type: "A",
          name: normDomain,
          content: ip,
          ttl: ttl === 1 || ttl >= 60 ? ttl : DEFAULT_TTL,
          proxied: false,
          comment: "ForwardZ Strategy DNS",
        },
        fetchImpl,
      );
      return updated.result?.id || recordId;
    } catch {
      // 原记录可能被外部删除，回退到先删同名再新建
    }
  }
  return replaceCfARecord(cfg, zoneId, normDomain, ip, ttl, fetchImpl);
}

export async function deleteCfRecordBestEffort(
  cfg: CfDnsConfig,
  zoneId: string,
  recordId: string,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  if (!cfg.apiKey || !zoneId || !recordId) return;
  try {
    await cfRequest(cfg, "DELETE", `/zones/${zoneId}/dns_records/${recordId}`, undefined, fetchImpl);
  } catch {
    // 忽略 404 或外部已手动清理的记录
  }
}

// ---------- 系统设置接口处理（CF 凭证与账号域名列表） ----------

export function handleDnsConfigGet(db: PanelDB): R {
  return ok(publicCfDnsConfig(loadCfDnsConfig(db)));
}

export async function handleDnsConfigSave(
  db: PanelDB,
  body: Record<string, unknown>,
  fetchImpl: FetchLike = fetch,
): Promise<R> {
  if (body.clear === true) {
    const empty: CfDnsConfig = {
      authMode: "token",
      email: "",
      apiKey: "",
      zones: [],
      updatedAt: Date.now(),
    };
    saveCfDnsConfig(db, empty);
    return ok(publicCfDnsConfig(empty));
  }

  const prev = loadCfDnsConfig(db);
  const email =
    typeof body.email === "string" ? body.email.trim() : prev.email;
  const rawKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  const apiKey = rawKey && !rawKey.includes("****") ? rawKey : prev.apiKey;
  const authMode = detectAuthMode(body.authMode ?? prev.authMode, email, apiKey);

  if (!apiKey) {
    return fail("请输入 Cloudflare API Token 或 Global API Key");
  }
  if (authMode === "global" && !email) {
    return fail("Global API Key 模式需要填写 Cloudflare 账号邮箱");
  }

  const next: CfDnsConfig = {
    authMode,
    email,
    apiKey,
    zones: prev.zones,
    updatedAt: Date.now(),
  };

  const shouldSync = body.syncZones !== false;
  if (shouldSync) {
    try {
      next.zones = await listCfZones(next, fetchImpl);
    } catch (e) {
      return fail(`连接 Cloudflare 获取域名失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  saveCfDnsConfig(db, next);
  return ok(publicCfDnsConfig(next));
}

export async function handleDnsZonesSync(
  db: PanelDB,
  body: Record<string, unknown>,
  fetchImpl: FetchLike = fetch,
): Promise<R> {
  const prev = loadCfDnsConfig(db);
  const email = typeof body.email === "string" ? body.email.trim() : prev.email;
  const rawKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  const apiKey = rawKey && !rawKey.includes("****") ? rawKey : prev.apiKey;
  const authMode = detectAuthMode(body.authMode ?? prev.authMode, email, apiKey);

  if (!apiKey) {
    return fail("请先输入 Cloudflare API 凭证");
  }
  if (authMode === "global" && !email) {
    return fail("Global API Key 模式需要填写 Cloudflare 账号邮箱");
  }

  const next: CfDnsConfig = {
    authMode,
    email,
    apiKey,
    zones: prev.zones,
    updatedAt: Date.now(),
  };

  try {
    next.zones = await listCfZones(next, fetchImpl);
  } catch (e) {
    return fail(`获取 Cloudflare 域名失败: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (body.save !== false) {
    saveCfDnsConfig(db, next);
  }
  return ok(publicCfDnsConfig(next));
}

// ---------- 隧道绑定、入口挑选与运行时达量切换 ----------

export function parseTunnelDnsPolicyInput(raw: unknown): TunnelDnsPolicyInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const numOpt = (v: unknown): number | undefined => {
    if (v === null || v === undefined || v === "") return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  return {
    enabled: Boolean(m.enabled),
    domain: typeof m.domain === "string" ? m.domain : undefined,
    preferredNodeId: numOpt(m.preferredNodeId ?? m.activeNodeId),
    peakBandwidthMbps: numOpt(m.peakBandwidthMbps),
    peakDurationSec: numOpt(m.peakDurationSec),
    trafficLimitMb: numOpt(m.trafficLimitMb),
    cooldownSec: numOpt(m.cooldownSec),
    deferOnLargeDownload: m.deferOnLargeDownload === undefined ? undefined : Boolean(m.deferOnLargeDownload),
    ttl: numOpt(m.ttl),
    syncInIp: m.syncInIp === undefined ? true : Boolean(m.syncInIp),
  };
}

function getEntranceNodeIds(db: PanelDB, tunnelId: number): number[] {
  if (typeof db.entryChains === "function") {
    return db.entryChains(tunnelId).map((c) => c.nodeId);
  }
  return db
    .listChains("WHERE tunnel_id = ? AND CAST(chain_type AS INTEGER) = 1 ORDER BY id", tunnelId)
    .map((c) => c.nodeId);
}

/**
 * 按循环顺序从当前入口之后的节点挑选下一个可用入口：
 * - 在线（status === 1）
 * - 未暂停（!isNodePaused）
 * - 有效 IPv4
 * - 优先选择未处于冷却期（cooldownUntil <= now）的节点；
 *   若 ignoreCooldownOnForce 为 true（原入口离线/暂停或手动切换），全部冷却时兜底选冷却最早结束的在线节点。
 */
export function pickNextEntranceNode(
  db: PanelDB,
  entranceNodeIds: number[],
  currentNodeId: number,
  cooldownUntil: Record<string, number>,
  nowMs: number,
  ignoreCooldownOnForce: boolean,
  bypassCooldownCompletely = false,
): { nodeId: number; ip: string; name: string } | null {
  if (entranceNodeIds.length <= 1) return null;
  const pausedMap = loadNodePauseMap(db);
  const curIdx = entranceNodeIds.indexOf(currentNodeId);
  const startOffset = curIdx >= 0 ? curIdx + 1 : 0;

  let fallbackCooling: { nodeId: number; ip: string; name: string; until: number } | null = null;

  for (let step = 0; step < entranceNodeIds.length; step++) {
    const nid = entranceNodeIds[(startOffset + step) % entranceNodeIds.length];
    if (nid === currentNodeId) continue;
    const node = db.getNode(nid);
    if (!node || node.status !== 1) continue;
    if (isNodePaused(pausedMap, nid, nowMs)) continue;
    const ip = node.serverIp.trim();
    if (!isValidIpv4(ip)) continue;

    if (bypassCooldownCompletely) {
      return { nodeId: nid, ip, name: node.name };
    }
    const until = cooldownUntil[String(nid)] ?? 0;
    if (until <= nowMs) {
      return { nodeId: nid, ip, name: node.name };
    }
    if (ignoreCooldownOnForce && (!fallbackCooling || until < fallbackCooling.until)) {
      fallbackCooling = { nodeId: nid, ip, name: node.name, until };
    }
  }

  if (fallbackCooling) {
    return {
      nodeId: fallbackCooling.nodeId,
      ip: fallbackCooling.ip,
      name: fallbackCooling.name,
    };
  }
  return null;
}

/**
 * 新建或编辑隧道时应用策略 DNS：
 * - 若禁用：若原本启用则清理旧 CF A 记录并删除策略；
 * - 若启用：自动匹配已同步的 CF Zone（必要时自动拉取一次），删除同名占用记录并创建指向当前/优先入口机 IPv4 的 A 记录。
 */
export async function applyTunnelDnsPolicyOnSave(
  db: PanelDB,
  tunnelId: number,
  entranceNodeIds: number[],
  input: TunnelDnsPolicyInput,
  telemetryMap?: Map<number, NodeTelemetrySnapshot>,
  fetchImpl: FetchLike = fetch,
): Promise<{ ok: true; policy: TunnelDnsPolicy | null } | { ok: false; msg: string }> {
  const policies = loadTunnelDnsPolicies(db);
  const prev = policies.get(tunnelId);
  const cfCfg = loadCfDnsConfig(db);

  if (!input.enabled) {
    if (prev) {
      await deleteCfRecordBestEffort(cfCfg, prev.zoneId, prev.recordId, fetchImpl);
      policies.delete(tunnelId);
      saveTunnelDnsPolicies(db, policies);
    }
    return { ok: true, policy: null };
  }

  const domain = normalizeDomain(input.domain ?? prev?.domain ?? "");
  if (!isValidDomain(domain)) {
    return { ok: false, msg: "请输入有效的策略域名（例如 entry.example.com）" };
  }
  if (!cfCfg.apiKey) {
    return { ok: false, msg: "请先在「系统设置 → 策略 DNS (Cloudflare)」配置 Cloudflare 凭证并获取域名" };
  }

  let zone = matchZoneForDomain(domain, cfCfg.zones);
  if (!zone) {
    // 尝试在线同步一次最新域名列表，避免刚在 CF 添加的域名未刷新缓存
    try {
      const freshZones = await listCfZones(cfCfg, fetchImpl);
      cfCfg.zones = freshZones;
      cfCfg.updatedAt = Date.now();
      saveCfDnsConfig(db, cfCfg);
      zone = matchZoneForDomain(domain, freshZones);
    } catch (e) {
      return {
        ok: false,
        msg: `无法匹配域名所属 Cloudflare Zone，且同步域名列表失败: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }
  if (!zone) {
    return {
      ok: false,
      msg: `域名 ${domain} 未匹配到当前 Cloudflare 账号下的任何根域名，请先在系统设置同步域名`,
    };
  }

  // 检查是否与其他隧道策略域名冲突
  for (const [otherTid, otherPol] of policies.entries()) {
    if (otherTid !== tunnelId && otherPol.enabled && otherPol.domain === domain) {
      return { ok: false, msg: `策略域名 ${domain} 已被隧道 #${otherTid} 使用，请更换子域名` };
    }
  }

  if (entranceNodeIds.length === 0) {
    return { ok: false, msg: "隧道至少需要 1 个入口节点才能配置策略 DNS" };
  }

  const pausedMap = loadNodePauseMap(db);
  const now = Date.now();
  const preferred = input.preferredNodeId && entranceNodeIds.includes(input.preferredNodeId)
    ? input.preferredNodeId
    : prev?.activeNodeId && entranceNodeIds.includes(prev.activeNodeId)
      ? prev.activeNodeId
      : 0;

  let chosenNodeId = preferred;
  if (!chosenNodeId) {
    const firstHealthy = entranceNodeIds.find((nid) => {
      const n = db.getNode(nid);
      return n && n.status === 1 && !isNodePaused(pausedMap, nid, now) && isValidIpv4(n.serverIp);
    });
    chosenNodeId = firstHealthy ?? entranceNodeIds[0];
  }

  const chosenNode = db.getNode(chosenNodeId);
  if (!chosenNode) {
    return { ok: false, msg: "选中的入口节点不存在" };
  }
  const targetIp = chosenNode.serverIp.trim();
  if (!isValidIpv4(targetIp)) {
    return { ok: false, msg: `入口节点「${chosenNode.name}」的 IP (${targetIp}) 不是有效 IPv4，无法创建 A 记录` };
  }

  const ttl =
    input.ttl !== undefined && (input.ttl === 1 || input.ttl >= 60)
      ? Math.trunc(input.ttl)
      : prev?.ttl ?? DEFAULT_TTL;

  const sameManagedDomain = Boolean(
    prev && prev.recordId && prev.domain === domain && prev.zoneId === zone.id,
  );
  // 若域名变更，清理之前由 ForwardZ 管理的旧域名记录
  if (prev && prev.recordId && !sameManagedDomain) {
    await deleteCfRecordBestEffort(cfCfg, prev.zoneId, prev.recordId, fetchImpl);
  }

  let recordId = "";
  try {
    // 同域名已有受管记录时优先 PATCH 原子更新（零 NXDOMAIN 负缓存空窗）；
    // 新建或更换域名时按需先删除同名旧记录再新建干净 A 记录。
    recordId =
      sameManagedDomain && prev
        ? await updateOrReplaceCfARecord(cfCfg, zone.id, prev.recordId, domain, targetIp, ttl, fetchImpl)
        : await replaceCfARecord(cfCfg, zone.id, domain, targetIp, ttl, fetchImpl);
  } catch (e) {
    return {
      ok: false,
      msg: `Cloudflare 创建/更新 A 记录失败: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  const sameActiveNode = Boolean(prev && prev.activeNodeId === chosenNodeId);
  const switchedSameDomain = Boolean(sameManagedDomain && prev && prev.activeNodeId > 0 && !sameActiveNode);
  const graceMs = ttlGraceDurationMs(ttl);
  const snap = telemetryMap?.get(chosenNodeId);
  const nextPolicy = normalizePolicy({
    enabled: true,
    domain,
    zoneId: zone.id,
    zoneName: zone.name,
    recordId,
    ttl,
    syncInIp: input.syncInIp !== false,
    peakBandwidthMbps: input.peakBandwidthMbps ?? prev?.peakBandwidthMbps ?? 0,
    peakDurationSec: input.peakDurationSec ?? prev?.peakDurationSec ?? DEFAULT_PEAK_DURATION_SEC,
    trafficLimitMb: input.trafficLimitMb ?? prev?.trafficLimitMb ?? 0,
    cooldownSec: input.cooldownSec ?? prev?.cooldownSec ?? DEFAULT_COOLDOWN_SEC,
    deferOnLargeDownload: input.deferOnLargeDownload ?? prev?.deferOnLargeDownload ?? true,
    activeNodeId: chosenNodeId,
    activeIp: targetIp,
    activeSinceMs: sameActiveNode ? prev!.activeSinceMs || now : now,
    activeTrafficBytes: sameActiveNode ? prev!.activeTrafficBytes : 0,
    lastSampleUpBytes: sameActiveNode ? prev!.lastSampleUpBytes : snap?.uploadTraffic ?? 0,
    lastSampleDownBytes: sameActiveNode ? prev!.lastSampleDownBytes : snap?.downloadTraffic ?? 0,
    highBwSinceMs: sameActiveNode ? prev!.highBwSinceMs : 0,
    sustainedTransferSinceMs: sameActiveNode ? prev!.sustainedTransferSinceMs : 0,
    pendingSwitchReason: sameActiveNode ? prev!.pendingSwitchReason : "",
    propagationUntil: sameActiveNode
      ? prev!.propagationUntil
      : switchedSameDomain
        ? now + graceMs
        : 0,
    drainingNodeId: sameActiveNode
      ? prev!.drainingNodeId
      : switchedSameDomain
        ? prev!.activeNodeId
        : 0,
    currentBandwidthMbps: sameActiveNode ? prev!.currentBandwidthMbps : 0,
    cooldownUntil: prev?.cooldownUntil ?? {},
    lastSwitchAt: sameActiveNode ? prev!.lastSwitchAt : now,
    lastSwitchReason: sameActiveNode ? prev!.lastSwitchReason : `初始化指向 ${chosenNode.name}`,
    lastError: "",
  });

  // 清除不再属于该隧道入口的冷却记录
  const validEntranceSet = new Set(entranceNodeIds.map(String));
  for (const k of Object.keys(nextPolicy.cooldownUntil)) {
    if (!validEntranceSet.has(k) || nextPolicy.cooldownUntil[k] <= now) {
      delete nextPolicy.cooldownUntil[k];
    }
  }

  policies.set(tunnelId, nextPolicy);
  saveTunnelDnsPolicies(db, policies);
  return { ok: true, policy: nextPolicy };
}

export async function cleanupTunnelDnsPolicyOnDelete(
  db: PanelDB,
  tunnelId: number,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const policies = loadTunnelDnsPolicies(db);
  const prev = policies.get(tunnelId);
  if (!prev) return;
  const cfCfg = loadCfDnsConfig(db);
  await deleteCfRecordBestEffort(cfCfg, prev.zoneId, prev.recordId, fetchImpl);
  policies.delete(tunnelId);
  saveTunnelDnsPolicies(db, policies);
}

/**
 * 节点更换服务器 IP 时，联动同步所有以该节点为当前活跃入口的策略 DNS A 记录，避免解析卡在旧 IP。
 */
export async function syncStrategyDnsOnNodeIpChange(
  db: PanelDB,
  nodeId: number,
  newIp: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ updated: number; errs: string[] }> {
  const ip = newIp.trim();
  const policies = loadTunnelDnsPolicies(db);
  if (policies.size === 0) return { updated: 0, errs: [] };

  const targets: Array<[number, TunnelDnsPolicy]> = [];
  for (const [tid, pol] of policies.entries()) {
    if (pol.enabled && pol.activeNodeId === nodeId && pol.activeIp.trim() !== ip) {
      targets.push([tid, pol]);
    }
  }
  if (targets.length === 0) return { updated: 0, errs: [] };

  const errs: string[] = [];
  if (!isValidIpv4(ip)) {
    for (const [tid, pol] of targets) {
      const msg = `策略域名 ${pol.domain} 未同步：新 IP (${ip}) 不是有效 IPv4`;
      pol.lastError = msg;
      errs.push(`隧道#${tid} ${msg}`);
    }
    saveTunnelDnsPolicies(db, policies);
    return { updated: 0, errs };
  }

  const cfCfg = loadCfDnsConfig(db);
  let updated = 0;
  const now = Date.now();
  for (const [tid, pol] of targets) {
    try {
      const nextRecId = await updateOrReplaceCfARecord(
        cfCfg,
        pol.zoneId,
        pol.recordId,
        pol.domain,
        ip,
        pol.ttl,
        fetchImpl,
      );
      pol.recordId = nextRecId;
      pol.activeIp = ip;
      pol.lastSwitchAt = now;
      pol.lastSwitchReason = `入口节点更换 IP，自动更新解析 → ${ip}`;
      pol.lastError = "";
      updated++;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      pol.lastError = `入口换 IP 同步 CF 解析失败: ${msg}`;
      errs.push(`隧道#${tid} (${pol.domain}): ${msg}`);
    }
  }
  saveTunnelDnsPolicies(db, policies);
  return { updated, errs };
}

/** 返回当前所有需要轻量保活监控（10s 遥测）的活跃策略 DNS 入口节点集合 */
export function getActiveStrategyDnsNodeIds(db: PanelDB): Set<number> {
  const set = new Set<number>();
  const policies = loadTunnelDnsPolicies(db);
  for (const [tid, pol] of policies.entries()) {
    if (!pol.enabled || pol.activeNodeId <= 0) continue;
    // 只有配置了带宽或流量阈值、且至少 2 个入口节点时才需要后台 10s 采样
    if (pol.peakBandwidthMbps <= 0 && pol.trafficLimitMb <= 0) continue;
    const entries = getEntranceNodeIds(db, tid);
    if (entries.length >= 2) {
      set.add(pol.activeNodeId);
    }
  }
  return set;
}

export interface StrategyDnsRuntimeHost {
  db: PanelDB;
  getTelemetryMap(): Map<number, NodeTelemetrySnapshot>;
  onActiveNodeSwitched?(): void;
  fetchImpl?: FetchLike;
}

/**
 * 内存策略状态协调器：
 * - 在 DO 内存中维护最新带宽/流量累加，避免每 10 秒高频写 SQLite
 * - 达量/持续高带宽/节点离线暂停/手动触发时无缝切换 CF A 记录并立即落盘
 */
export class StrategyDnsEngine {
  private policiesCache: Map<number, TunnelDnsPolicy> | null = null;
  private dirty = false;
  private lastPersistMs = 0;
  private readonly switching = new Set<number>();

  reload(db: PanelDB): Map<number, TunnelDnsPolicy> {
    this.policiesCache = loadTunnelDnsPolicies(db);
    this.dirty = false;
    return this.policiesCache;
  }

  getPolicies(db: PanelDB): Map<number, TunnelDnsPolicy> {
    if (!this.policiesCache) {
      this.policiesCache = loadTunnelDnsPolicies(db);
    }
    return this.policiesCache;
  }

  flush(db: PanelDB): void {
    if (!this.dirty || !this.policiesCache) return;
    saveTunnelDnsPolicies(db, this.policiesCache);
    this.dirty = false;
    this.lastPersistMs = Date.now();
  }

  private persist(db: PanelDB, force: boolean): void {
    if (!this.policiesCache) return;
    const now = Date.now();
    if (force || now - this.lastPersistMs >= 30_000) {
      saveTunnelDnsPolicies(db, this.policiesCache);
      this.dirty = false;
      this.lastPersistMs = now;
    } else {
      this.dirty = true;
    }
  }

  /**
   * 收到节点遥测帧后实时评估该节点所承载的策略 DNS 隧道
   */
  async onTelemetrySample(
    host: StrategyDnsRuntimeHost,
    nodeId: number,
    snap: NodeTelemetrySnapshot,
    nowMs = Date.now(),
  ): Promise<void> {
    const policies = this.getPolicies(host.db);
    if (policies.size === 0) return;

    const bwMbps = (Math.max(snap.uploadSpeed, snap.downloadSpeed) * 8) / 1_000_000;

    for (const [tunnelId, pol] of policies.entries()) {
      if (!pol.enabled || pol.activeNodeId !== nodeId) continue;

      // 更新瞬时带宽与累计流量
      pol.currentBandwidthMbps = Math.round(bwMbps * 100) / 100;
      if (pol.lastSampleUpBytes === 0 && pol.lastSampleDownBytes === 0) {
        pol.lastSampleUpBytes = snap.uploadTraffic;
        pol.lastSampleDownBytes = snap.downloadTraffic;
      } else {
        const upDelta =
          snap.uploadTraffic >= pol.lastSampleUpBytes
            ? snap.uploadTraffic - pol.lastSampleUpBytes
            : snap.uploadTraffic;
        const downDelta =
          snap.downloadTraffic >= pol.lastSampleDownBytes
            ? snap.downloadTraffic - pol.lastSampleDownBytes
            : snap.downloadTraffic;
        pol.activeTrafficBytes += upDelta + downDelta;
        pol.lastSampleUpBytes = snap.uploadTraffic;
        pol.lastSampleDownBytes = snap.downloadTraffic;
      }

      // 清理过期冷却与已完成的 TTL 传播排空状态
      for (const [k, until] of Object.entries(pol.cooldownUntil)) {
        if (until <= nowMs) delete pol.cooldownUntil[k];
      }
      if (pol.propagationUntil > 0 && pol.propagationUntil <= nowMs) {
        pol.propagationUntil = 0;
        pol.drainingNodeId = 0;
      }

      // 跟踪是否正处于持续大文件传输（连续 ≥20s 速率 ≥16 Mbps；回落 <8 Mbps 视为传输结束）
      if (bwMbps >= LARGE_DL_ACTIVE_MBPS) {
        if (pol.sustainedTransferSinceMs === 0) {
          pol.sustainedTransferSinceMs = nowMs;
        }
      } else if (bwMbps < LARGE_DL_IDLE_MBPS) {
        pol.sustainedTransferSinceMs = 0;
      }

      // TTL 传播稳定期（默认 60s TTL + 30s 缓存尾流 = 90s）：
      // DNS 尚未全网生效且旧入口仍在排空期间，禁止触发自动再切换与高带宽计时，避免解析分裂与乒乓震荡
      if (pol.propagationUntil > nowMs) {
        pol.highBwSinceMs = 0;
        this.persist(host.db, false);
        continue;
      }

      const isLargeTransferActive =
        pol.deferOnLargeDownload &&
        pol.sustainedTransferSinceMs > 0 &&
        nowMs - pol.sustainedTransferSinceMs >= LARGE_DL_SUSTAINED_MS;

      let triggerReason = pol.pendingSwitchReason || "";

      // 1. 峰值带宽持续达标检测
      if (pol.peakBandwidthMbps > 0) {
        if (bwMbps >= pol.peakBandwidthMbps) {
          if (pol.highBwSinceMs === 0) {
            pol.highBwSinceMs = nowMs;
          }
          const sustainedMs = nowMs - pol.highBwSinceMs;
          if (!triggerReason && sustainedMs >= pol.peakDurationSec * 1000) {
            triggerReason = `峰值带宽持续 ${Math.max(1, Math.round(sustainedMs / 1000))}s 达标 (${bwMbps.toFixed(1)} ≥ ${pol.peakBandwidthMbps} Mbps)`;
          }
        } else {
          pol.highBwSinceMs = 0;
        }
      } else {
        pol.highBwSinceMs = 0;
      }

      // 2. 累计流量达标检测（含 TTL 60s 排空尾流动态预留，上限提前 15%，防止切换后尾流撑爆限速线）
      if (!triggerReason && pol.trafficLimitMb > 0) {
        const limitBytes = pol.trafficLimitMb * 1024 * 1024;
        const effectiveTtlSec = pol.ttl === 1 ? 300 : Math.max(60, pol.ttl || DEFAULT_TTL);
        const totalBytesPerSec = Math.max(0, snap.uploadSpeed) + Math.max(0, snap.downloadSpeed);
        const estimatedTailBytes = Math.min(
          limitBytes * TTL_TAIL_MARGIN_MAX_RATIO,
          totalBytesPerSec * (effectiveTtlSec * 0.5),
        );
        if (pol.activeTrafficBytes + estimatedTailBytes >= limitBytes) {
          const usedMb = pol.activeTrafficBytes / (1024 * 1024);
          if (pol.activeTrafficBytes >= limitBytes) {
            triggerReason = `累计流量达标 (${usedMb.toFixed(1)} ≥ ${pol.trafficLimitMb} MB)`;
          } else {
            const tailMb = estimatedTailBytes / (1024 * 1024);
            triggerReason = `累计流量预留 TTL 排空余量达标 (${usedMb.toFixed(1)} + 预计尾流 ${tailMb.toFixed(0)} ≥ ${pol.trafficLimitMb} MB)`;
          }
        }
      }

      if (triggerReason) {
        if (isLargeTransferActive) {
          // 大文件持续下载保护：暂不改 DNS，记录待切换原因，待传输回落空闲后立即无缝切换
          pol.pendingSwitchReason = triggerReason;
          this.persist(host.db, true);
        } else {
          await this.performSwitch(host, tunnelId, triggerReason, undefined, false, nowMs, false);
        }
      } else {
        // 高带宽或大文件传输计时中立即落盘，防止 CF Durable Object 休眠丢失计时起点
        this.persist(host.db, pol.highBwSinceMs > 0 || pol.sustainedTransferSinceMs > 0);
      }
    }
  }

  /**
   * 检查活跃入口是否离线/被暂停，若异常立即故障转移至下一个可用入口
   */
  async checkHealthAndFailover(
    host: StrategyDnsRuntimeHost,
    onlyNodeId?: number,
    nowMs = Date.now(),
  ): Promise<void> {
    const policies = this.getPolicies(host.db);
    if (policies.size === 0) return;
    const pausedMap = loadNodePauseMap(host.db);

    for (const [tunnelId, pol] of policies.entries()) {
      if (!pol.enabled) continue;
      if (onlyNodeId !== undefined && pol.activeNodeId !== onlyNodeId) continue;

      const curNode = host.db.getNode(pol.activeNodeId);
      const unhealthy =
        !curNode || curNode.status !== 1 || isNodePaused(pausedMap, pol.activeNodeId, nowMs);

      if (unhealthy) {
        const reason = !curNode
          ? "原入口节点已删除，自动切换"
          : isNodePaused(pausedMap, pol.activeNodeId, nowMs)
            ? `入口「${curNode.name}」已暂停，自动切换`
            : `入口「${curNode.name}」离线，自动切换`;
        await this.performSwitch(host, tunnelId, reason, undefined, true, nowMs);
      } else if (curNode.serverIp.trim() && curNode.serverIp.trim() !== pol.activeIp.trim()) {
        // 节点换 IP 后若首次 CF API 抖动未更新，巡检时自动兜底拉齐 A 记录
        const res = await syncStrategyDnsOnNodeIpChange(
          host.db,
          curNode.id,
          curNode.serverIp.trim(),
          host.fetchImpl,
        );
        if (res.updated > 0) {
          this.reload(host.db);
        }
      }
    }
  }

  /**
   * 执行单个隧道的入口切换（支持自动达量切换、故障切换与手动指定切换）
   */
  async performSwitch(
    host: StrategyDnsRuntimeHost,
    tunnelId: number,
    reason: string,
    targetNodeId?: number,
    forceIgnoreCooldown = false,
    nowMs = Date.now(),
    isManual = false,
  ): Promise<{ ok: true; policy: TunnelDnsPolicy } | { ok: false; msg: string }> {
    if (this.switching.has(tunnelId)) {
      return { ok: false, msg: "该隧道正在切换入口，请稍候" };
    }
    const policies = this.getPolicies(host.db);
    const pol = policies.get(tunnelId);
    if (!pol || !pol.enabled) {
      return { ok: false, msg: "该隧道未启用策略 DNS" };
    }
    const entranceNodeIds = getEntranceNodeIds(host.db, tunnelId);
    if (entranceNodeIds.length < 2) {
      return { ok: false, msg: "该隧道入口节点不足 2 个，无法切换" };
    }

    let nextTarget: { nodeId: number; ip: string; name: string } | null = null;
    if (targetNodeId && targetNodeId > 0) {
      if (!entranceNodeIds.includes(targetNodeId)) {
        return { ok: false, msg: "目标节点不是该隧道的入口节点" };
      }
      if (targetNodeId === pol.activeNodeId) {
        return { ok: false, msg: "目标节点已是当前入口" };
      }
      const n = host.db.getNode(targetNodeId);
      if (!n || !isValidIpv4(n.serverIp)) {
        return { ok: false, msg: "目标入口节点不存在或 IPv4 无效" };
      }
      nextTarget = { nodeId: n.id, ip: n.serverIp.trim(), name: n.name };
    } else {
      nextTarget = pickNextEntranceNode(
        host.db,
        entranceNodeIds,
        pol.activeNodeId,
        pol.cooldownUntil,
        nowMs,
        forceIgnoreCooldown,
        isManual,
      );
    }

    if (!nextTarget) {
      // 其他入口均在冷却中或不可用，暂不切换，等待下次机会
      return { ok: false, msg: "暂无可用备用入口（可能均在冷却期或离线/暂停）" };
    }

    const cfCfg = loadCfDnsConfig(host.db);
    this.switching.add(tunnelId);
    try {
      const nextRecordId = await updateOrReplaceCfARecord(
        cfCfg,
        pol.zoneId,
        pol.recordId,
        pol.domain,
        nextTarget.ip,
        pol.ttl,
        host.fetchImpl ?? fetch,
      );

      const oldNodeId = pol.activeNodeId;
      const oldNodeName = oldNodeId > 0 ? host.db.getNode(oldNodeId)?.name || `#${oldNodeId}` : "";
      const graceMs = ttlGraceDurationMs(pol.ttl);
      // 仅自动切换施加冷却期（下限自动覆盖 TTL+30s 排空期）；手动切换不受冷却限制，也不给切出入口加冷却
      if (!isManual && oldNodeId > 0 && oldNodeId !== nextTarget.nodeId && pol.cooldownSec > 0) {
        const effectiveCooldownMs = Math.max(pol.cooldownSec * 1000, graceMs);
        pol.cooldownUntil[String(oldNodeId)] = nowMs + effectiveCooldownMs;
      }
      // 被切换为当前活跃入口的节点清除冷却标记，避免同时显示为当前入口又在冷却中
      delete pol.cooldownUntil[String(nextTarget.nodeId)];
      // 清理过期冷却
      for (const [k, until] of Object.entries(pol.cooldownUntil)) {
        if (until <= nowMs) delete pol.cooldownUntil[k];
      }

      const nextSnap = host.getTelemetryMap().get(nextTarget.nodeId);
      pol.recordId = nextRecordId;
      pol.activeNodeId = nextTarget.nodeId;
      pol.activeIp = nextTarget.ip;
      pol.activeSinceMs = nowMs;
      pol.activeTrafficBytes = 0;
      pol.lastSampleUpBytes = nextSnap?.uploadTraffic ?? 0;
      pol.lastSampleDownBytes = nextSnap?.downloadTraffic ?? 0;
      pol.highBwSinceMs = 0;
      pol.sustainedTransferSinceMs = 0;
      pol.pendingSwitchReason = "";
      pol.propagationUntil = nowMs + graceMs;
      pol.drainingNodeId = oldNodeId > 0 && oldNodeId !== nextTarget.nodeId ? oldNodeId : 0;
      pol.currentBandwidthMbps = 0;
      pol.lastSwitchAt = nowMs;
      pol.lastSwitchReason = oldNodeName
        ? `${reason}：${oldNodeName} → ${nextTarget.name}`
        : `${reason} → ${nextTarget.name}`;
      pol.lastError = "";

      this.persist(host.db, true);
      host.onActiveNodeSwitched?.();
      return { ok: true, policy: pol };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      pol.lastError = msg;
      this.persist(host.db, true);
      return { ok: false, msg: `切换 Cloudflare DNS 失败: ${msg}` };
    } finally {
      this.switching.delete(tunnelId);
    }
  }
}

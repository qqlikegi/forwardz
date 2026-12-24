import Network from './network';

// 登陆相关接口
export interface LoginData {
  username: string;
  password: string;
  captchaId: string;
}

export interface LoginResponse {
  token: string;
  role_id: number;
  name: string;
  requirePasswordChange?: boolean;
}

export const login = (data: LoginData) => Network.post<LoginResponse>("/user/login", data);

// 用户CRUD操作 - 全部使用POST请求
export const createUser = (data: any) => Network.post("/user/create", data);
export const getAllUsers = (pageData: any = {}) => Network.post("/user/list", pageData);
export const updateUser = (data: any) => Network.post("/user/update", data);
export const deleteUser = (id: number) => Network.post("/user/delete", { id });
export const getUserPackageInfo = () => Network.post("/user/package");

// 节点CRUD操作 - 全部使用POST请求
export const createNode = (data: any) => Network.post("/node/create", data);
export const getNodeList = () => Network.post("/node/list");
export const updateNode = (data: any) => Network.post("/node/update", data);
export const deleteNode = (id: number) => Network.post("/node/delete", { id });
export const pauseNode = (data: { id: number; permanent: boolean; resumeAt?: number }) =>
  Network.post("/node/pause", data);
export const resumeNode = (id: number) => Network.post("/node/resume", { id });
export const saveNodeTrafficPause = (data: {
  id: number;
  enabled: boolean;
  cycleType: "natural_month" | "monthly_day" | "weekly" | "custom_days";
  resetDay?: number;
  cycleDays?: number;
  anchorDate?: string;
  resetHour: number;
  resetMinute: number;
  countMode: "both" | "up" | "down";
  limitGb: number;
  usedOffsetGb?: number;
  resetCounter?: boolean;
}) => Network.post("/node/traffic-pause/save", data);
export const getNodeInstallCommand = (id: number) => Network.post("/node/install", { id });
export const checkNodeStatus = (nodeId?: number) => {
  const params = nodeId ? { nodeId } : {};
  return Network.post("/node/check-status", params);
};

// 隧道CRUD操作 - 全部使用POST请求
export const createTunnel = (data: any) => Network.post("/tunnel/create", data);
export const getTunnelList = () => Network.post("/tunnel/list");
export const getTunnelById = (id: number) => Network.post("/tunnel/get", { id });
export const updateTunnel = (data: any) => Network.post("/tunnel/update", data);
export const deleteTunnel = (id: number) => Network.post("/tunnel/delete", { id });
export const diagnoseTunnel = (tunnelId: number) => Network.post("/tunnel/diagnose", { tunnelId });
export const getTunnelLatencyHistory = (hours = 24) => Network.post("/tunnel/latency-history", { hours });
export const probeTunnelLatencyNow = (tunnelId?: number) =>
  Network.post("/tunnel/probe-now", tunnelId ? { tunnelId } : {});

// 用户隧道权限管理操作 - 全部使用POST请求
export const assignUserTunnel = (data: any) => Network.post("/tunnel/user/assign", data);
export const getUserTunnelList = (queryData: any = {}) => Network.post("/tunnel/user/list", queryData);
export const removeUserTunnel = (params: any) => Network.post("/tunnel/user/remove", params);
export const updateUserTunnel = (data: any) => Network.post("/tunnel/user/update", data);
export const userTunnel = () => Network.post("/tunnel/user/tunnel");

// 转发CRUD操作 - 全部使用POST请求
export const createForward = (data: any) => Network.post("/forward/create", data);
export const getForwardList = () => Network.post("/forward/list");
export const updateForward = (data: any) => Network.post("/forward/update", data);
export const deleteForward = (id: number) => Network.post("/forward/delete", { id });
export const forceDeleteForward = (id: number) => Network.post("/forward/force-delete", { id });

// 转发服务控制操作 - 通过Java后端接口
export const pauseForwardService = (forwardId: number) => Network.post("/forward/pause", { id: forwardId });
export const resumeForwardService = (forwardId: number) => Network.post("/forward/resume", { id: forwardId });

// 转发诊断与 24h 落地延迟监控操作
export const diagnoseForward = (forwardId: number) => Network.post("/forward/diagnose", { forwardId });
export const getForwardLatencyHistory = (hours = 24) => Network.post("/forward/latency-history", { hours });
export const probeForwardLatencyNow = (forwardId?: number) =>
  Network.post("/forward/probe-now", forwardId ? { forwardId } : {});

// 转发排序操作
export const updateForwardOrder = (data: { forwards: Array<{ id: number; inx: number }> }) => Network.post("/forward/update-order", data);

// 隧道限速管理（每条隧道默认 1 张卡片，按用户配置限速与北京时间自动取消）
export const getSpeedLimitList = () => Network.post("/speed-limit/list");
export const getSpeedLimitUsers = () => Network.post("/speed-limit/users");
export const saveTunnelSpeedLimits = (data: {
  tunnelId: number;
  rules: Array<{ userId: number; speed: number; expireTime: number }>;
}) => Network.post("/speed-limit/tunnel/save", data);

// 修改密码接口
export const updatePassword = (data: any) => Network.post("/user/updatePassword", data);

// 重置流量接口
export const resetUserFlow = (data: { id: number; type: number }) => Network.post("/user/reset", data);

// 网站配置相关接口
export const getConfigs = () => Network.post("/config/list");
export const getConfigByName = (name: string) => Network.post("/config/get", { name });
export const updateConfigs = (configMap: Record<string, string>) => Network.post("/config/update", configMap);
export const updateConfig = (name: string, value: string) => Network.post("/config/update-single", { name, value });


// 验证码相关接口
export const checkCaptcha = () => Network.post("/captcha/check");
export const generateCaptcha = () => Network.post(`/captcha/generate`);
export const verifyCaptcha = (data: { captchaId: string; trackData: string }) => Network.post("/captcha/verify", data); 
// 首次部署：设置管理员账号
export const getSetupStatus = () => Network.post<{ needSetup: boolean }>("/setup/status");
export const initSetup = (data: { username: string; password: string }) => Network.post<LoginResponse>("/setup/init", data);

// 数据总览（管理员首页）
export const getDashboardOverview = () => Network.post("/dashboard/overview");

// 云存储备份（Cloudflare R2 / S3 兼容）
export const getBackupConfig = () => Network.post("/backup/get");
export const saveBackupConfig = (data: any) => Network.post("/backup/save", data);
export const testBackupConfig = (data: any) => Network.post("/backup/test", data);
export const runBackupNow = () => Network.post("/backup/run");
export const listBackups = () => Network.post("/backup/list");
export const getFingerprint = () => Network.post("/fingerprint/get");
export const saveFingerprint = (data: { fingerprint: string; regenerate: boolean }) => Network.post("/fingerprint/save", data);

// 节点流量上报策略、延迟探测频率与远程一键更新
export const getFlowPolicy = () => Network.post("/node/flow-policy/get");
export const saveFlowPolicy = (data: { intervalMin: number; thresholdMb: number; minKb: number }) =>
  Network.post("/node/flow-policy/save", data);
export const getLatencyPolicy = () => Network.post("/latency/policy/get");
export const saveLatencyPolicy = (data: { intervalSec: number }) =>
  Network.post("/latency/policy/save", data);
export const getAgentUpgradeInfo = (refresh = false) =>
  Network.post("/node/upgrade-info", { refresh });
export const upgradeAgents = (data: { nodeIds?: number[]; force?: boolean } = {}) =>
  Network.post("/node/upgrade-all", data);
export const syncNodesConfig = (data: { nodeIds?: number[] } = {}) =>
  Network.post("/node/sync-config", data);

// 策略 DNS（Cloudflare 域名管理与多入口自动切换）
export interface CfZoneItem {
  id: string;
  name: string;
  status?: string;
}

export interface CfDnsConfigResponse {
  authMode: 'token' | 'global';
  email: string;
  hasApiKey: boolean;
  apiKeyMask: string;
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
  deferOnLargeDownload?: boolean;
  activeNodeId: number;
  activeIp: string;
  activeSinceMs: number;
  activeTrafficBytes: number;
  highBwSinceMs: number;
  sustainedTransferSinceMs?: number;
  pendingSwitchReason?: string;
  propagationUntil?: number;
  drainingNodeId?: number;
  currentBandwidthMbps: number;
  cooldownUntil: Record<string, number>;
  lastSwitchAt: number;
  lastSwitchReason: string;
  lastError: string;
}

export const getDnsConfig = () => Network.post<CfDnsConfigResponse>("/dns/config/get");
export const saveDnsConfig = (data: {
  authMode?: 'token' | 'global';
  email?: string;
  apiKey?: string;
  syncZones?: boolean;
  clear?: boolean;
}) => Network.post<CfDnsConfigResponse>("/dns/config/save", data);
export const syncDnsZones = (data: {
  authMode?: 'token' | 'global';
  email?: string;
  apiKey?: string;
  save?: boolean;
} = {}) => Network.post<CfDnsConfigResponse>("/dns/zones/sync", data);
export const switchTunnelDns = (data: { tunnelId: number; targetNodeId?: number }) =>
  Network.post<TunnelDnsPolicy>("/tunnel/dns/switch", data);

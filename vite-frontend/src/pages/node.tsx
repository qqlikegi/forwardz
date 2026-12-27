import { useState, useEffect, useRef, useMemo } from "react";
import { Card, CardBody, CardHeader } from "@heroui/card";
import { Button } from "@heroui/button";
import { Input } from "@heroui/input";
import { NumberInput, isValidNumber } from "@/components/number-input";
import { Textarea } from "@heroui/input";
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter } from "@heroui/modal";
import { Chip } from "@heroui/chip";
import { Switch } from "@heroui/switch";
import { Spinner } from "@heroui/spinner";
import { Alert } from "@heroui/alert";
import { Progress } from "@heroui/progress";
import { Accordion, AccordionItem } from "@heroui/accordion";
import toast from 'react-hot-toast';
import axios from 'axios';


import { 
  createNode, 
  getNodeList, 
  updateNode, 
  deleteNode,
  pauseNode,
  resumeNode,
  saveNodeTrafficPause,
  getNodeInstallCommand
} from "@/api";
import {
  computeBeijingTrafficCycle,
  formatBeijingDate,
  formatBeijingShortDateTime,
} from "@/utils/beijing-time";

const CHINA_OFFSET_MS = 8 * 3600_000;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function chinaPartsFromUtc(utcMs: number): { date: string; hour: string; minute: string } {
  const d = new Date(utcMs + CHINA_OFFSET_MS);
  return {
    date: `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`,
    hour: pad2(d.getUTCHours()),
    minute: pad2(d.getUTCMinutes()),
  };
}

function formatChinaDateTime(utcMs: number): string {
  const p = chinaPartsFromUtc(utcMs);
  return `${p.date} ${p.hour}:${p.minute}`;
}

function formatChinaDateTimeCN(date: string, hour: string, minute: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (!m) return '';
  return `${m[1]}年${m[2]}月${m[3]}日 ${hour}:${minute}`;
}

function utcFromChinaParts(date: string, hour: string, minute: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const day = Number(m[3]);
  const h = Number(hour);
  const min = Number(minute);
  if (!Number.isInteger(h) || h < 0 || h > 23 || !Number.isInteger(min) || min < 0 || min > 59) {
    return null;
  }
  const ts = Date.UTC(y, mo - 1, day, h - 8, min, 0, 0);
  if (!Number.isFinite(ts) || chinaPartsFromUtc(ts).date !== date.trim()) {
    return null;
  }
  return ts;
}

type TrafficPauseCycleType = 'natural_month' | 'monthly_day' | 'weekly' | 'custom_days';
type TrafficPauseCountMode = 'both' | 'up' | 'down';

interface NodeTrafficPauseView {
  enabled: boolean;
  cycleType: TrafficPauseCycleType;
  resetDay: number;
  cycleDays: number;
  anchorDate: string;
  resetHour: number;
  resetMinute: number;
  countMode: TrafficPauseCountMode;
  limitGb: number;
  usedOffsetGb: number;
  cycleStartMs: number;
  cycleEndMs: number;
  usedUpBytes: number;
  usedDownBytes: number;
  usedBytes: number;
  limitBytes: number;
  triggered: boolean;
  bypassed: boolean;
}

interface Node {
  id: number;
  name: string;
  ip: string;
  serverIp: string;
  port: string;
  tcpListenAddr?: string;
  udpListenAddr?: string;
  version?: string;
  http?: number; // 0 关 1 开
  tls?: number;  // 0 关 1 开
  socks?: number; // 0 关 1 开
  status: number; // 1: 在线, 0: 离线
  paused?: boolean; // 是否已暂停
  pausedUntil?: number | null; // 0: 永久暂停, >0: 自动恢复 UTC 时间戳 ms, null: 未暂停
  pauseReason?: 'traffic' | 'timed' | 'permanent' | null;
  trafficPause?: NodeTrafficPauseView | null;
  connectionStatus: 'online' | 'offline';
  systemInfo?: {
    cpuUsage: number;
    memoryUsage: number;
    uploadTraffic: number;
    downloadTraffic: number;
    uploadSpeed: number;
    downloadSpeed: number;
    uptime: number;
  } | null;
  copyLoading?: boolean;
  pauseLoading?: boolean;
}

type NodeSystemInfoSnapshot = NonNullable<Node['systemInfo']>;

const NODE_TELEMETRY_CACHE_KEY = 'fz_node_telemetry_cache_v1';

function normalizeSystemInfo(raw: any): NodeSystemInfoSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const cpuUsage = Number(raw.cpuUsage ?? raw.cpu_usage);
  const memoryUsage = Number(raw.memoryUsage ?? raw.memory_usage);
  const uploadTraffic = Number(raw.uploadTraffic ?? raw.bytes_transmitted);
  const downloadTraffic = Number(raw.downloadTraffic ?? raw.bytes_received);
  const uploadSpeed = Number(raw.uploadSpeed ?? raw.upload_speed ?? 0);
  const downloadSpeed = Number(raw.downloadSpeed ?? raw.download_speed ?? 0);
  const uptime = Number(raw.uptime);

  if (
    !Number.isFinite(cpuUsage) &&
    !Number.isFinite(memoryUsage) &&
    !Number.isFinite(uploadTraffic) &&
    !Number.isFinite(downloadTraffic) &&
    !Number.isFinite(uptime)
  ) {
    return null;
  }

  const normalized: NodeSystemInfoSnapshot = {
    cpuUsage: Number.isFinite(cpuUsage) ? cpuUsage : 0,
    memoryUsage: Number.isFinite(memoryUsage) ? memoryUsage : 0,
    uploadTraffic: Number.isFinite(uploadTraffic) ? uploadTraffic : 0,
    downloadTraffic: Number.isFinite(downloadTraffic) ? downloadTraffic : 0,
    uploadSpeed: Number.isFinite(uploadSpeed) ? uploadSpeed : 0,
    downloadSpeed: Number.isFinite(downloadSpeed) ? downloadSpeed : 0,
    uptime: Number.isFinite(uptime) ? uptime : 0,
  };
  // 丢弃此前被非监控回包污染的全零缓存快照
  if (
    normalized.uptime <= 0 &&
    normalized.cpuUsage <= 0 &&
    normalized.memoryUsage <= 0 &&
    normalized.uploadTraffic <= 0 &&
    normalized.downloadTraffic <= 0
  ) {
    return null;
  }
  return normalized;
}

function loadTelemetryCache(): Record<number, NodeSystemInfoSnapshot> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(NODE_TELEMETRY_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const result: Record<number, NodeSystemInfoSnapshot> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const id = Number(k);
      const info = normalizeSystemInfo(v);
      if (Number.isInteger(id) && id > 0 && info) {
        result[id] = info;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writeTelemetryCache(cache: Record<number, NodeSystemInfoSnapshot>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(NODE_TELEMETRY_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // 忽略本地缓存写入受限
  }
}

function saveTelemetryEntry(nodeId: number, info: NodeSystemInfoSnapshot): void {
  const cache = loadTelemetryCache();
  cache[nodeId] = info;
  writeTelemetryCache(cache);
}

interface NodeForm {
  id: number | null;
  name: string;
  serverIp: string;
  port: string;
  tcpListenAddr: string;
  udpListenAddr: string;
  interfaceName: string;
  http: number; // 0 关 1 开
  tls: number;  // 0 关 1 开
  socks: number; // 0 关 1 开
}

export default function NodePage() {
  const [nodeList, setNodeList] = useState<Node[]>([]);
  const [loading, setLoading] = useState(false);
  const [dialogVisible, setDialogVisible] = useState(false);
  const [dialogTitle, setDialogTitle] = useState('');
  const [isEdit, setIsEdit] = useState(false);
  const [submitLoading, setSubmitLoading] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [nodeToDelete, setNodeToDelete] = useState<Node | null>(null);
  const [protocolDisabled, setProtocolDisabled] = useState(false);
  const [protocolDisabledReason, setProtocolDisabledReason] = useState('');
  const [form, setForm] = useState<NodeForm>({
    id: null,
    name: '',
    serverIp: '',
    port: '1000-65535',
    tcpListenAddr: '[::]',
    udpListenAddr: '[::]',
    interfaceName: '',
    http: 0,
    tls: 0,
    socks: 0
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  
  // 安装命令相关状态
  const [installCommandModal, setInstallCommandModal] = useState(false);
  const [installCommand, setInstallCommand] = useState('');
  const [currentNodeName, setCurrentNodeName] = useState('');

  // 节点暂停弹窗状态（统一按中国北京时间 UTC+8 计算）
  const [pauseModalOpen, setPauseModalOpen] = useState(false);
  const [nodeToPause, setNodeToPause] = useState<Node | null>(null);
  const [pauseMode, setPauseMode] = useState<'timed' | 'permanent' | 'traffic'>('timed');
  const [pauseDate, setPauseDate] = useState('');
  const [pauseHour, setPauseHour] = useState('00');
  const [pauseMinute, setPauseMinute] = useState('00');
  const [pauseSubmitting, setPauseSubmitting] = useState(false);

  // 流量周期暂停表单状态（全部按北京时间 UTC+8 计算）
  const [tpEnabled, setTpEnabled] = useState(true);
  const [tpCycleType, setTpCycleType] = useState<TrafficPauseCycleType>('natural_month');
  const [tpResetDay, setTpResetDay] = useState(1);
  const [tpCycleDays, setTpCycleDays] = useState(30);
  const [tpAnchorDate, setTpAnchorDate] = useState('');
  const [tpResetHour, setTpResetHour] = useState('06');
  const [tpResetMinute, setTpResetMinute] = useState('00');
  const [tpCountMode, setTpCountMode] = useState<TrafficPauseCountMode>('both');
  const [tpLimitGb, setTpLimitGb] = useState(1000);
  const [tpUsedOffsetGb, setTpUsedOffsetGb] = useState(0);
  const [tpResetCounter, setTpResetCounter] = useState(false);

  // 状态筛选
  const [statusFilter, setStatusFilter] = useState<'all' | 'online' | 'offline' | 'paused'>('all');
  
  const websocketRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const offlineTimersRef = useRef<Record<number, ReturnType<typeof setTimeout>>>({});
  const reconnectAttemptsRef = useRef(0);
  const isUnmountedRef = useRef(false);

  const OFFLINE_GRACE_MS = 10_000; // 瞬断宽限期：10 秒内重连则保持平滑显示，不闪烁离线

  const clearOfflineTimer = (nodeId: number) => {
    const t = offlineTimersRef.current[nodeId];
    if (t) {
      clearTimeout(t);
      delete offlineTimersRef.current[nodeId];
    }
  };

  useEffect(() => {
    isUnmountedRef.current = false;
    loadNodes();
    initWebSocket();

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        const ws = websocketRef.current;
        if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
          reconnectAttemptsRef.current = 0;
          initWebSocket();
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      isUnmountedRef.current = true;
      document.removeEventListener('visibilitychange', handleVisibility);
      closeWebSocket();
    };
  }, []);

  // 若存在定时暂停中的节点，到点后自动刷新列表，使按钮与状态自动切回正常
  useEffect(() => {
    const timedNodes = nodeList.filter((n) => n.paused && n.pausedUntil && n.pausedUntil > 0);
    if (timedNodes.length === 0) return;
    const timer = setInterval(() => {
      const now = Date.now();
      if (timedNodes.some((n) => n.pausedUntil! <= now)) {
        loadNodes();
      }
    }, 10_000);
    return () => clearInterval(timer);
  }, [nodeList]);

  // 加载节点列表
  const loadNodes = async () => {
    if (nodeList.length === 0) {
      setLoading(true);
    }
    try {
      const res = await getNodeList();
      if (res.code === 0) {
        const cachedTelemetry = loadTelemetryCache();
        setNodeList(prev => {
          const prevMap = new Map(prev.map(item => [item.id, item]));
          const nextCache: Record<number, NodeSystemInfoSnapshot> = {};
          const nextList: Node[] = res.data.map((node: any) => {
            const existing = prevMap.get(node.id);
            const backendInfo = normalizeSystemInfo(node.systemInfo);
            // 优先采用累计流量更新或开机时长更大的最新快照（VPS 重启后 uptime 变小但累计流量持续增长，需及时采纳）
            let resolvedSystemInfo =
              existing?.systemInfo ?? backendInfo ?? cachedTelemetry[node.id] ?? null;
            if (
              existing?.systemInfo &&
              backendInfo &&
              (backendInfo.uploadTraffic > existing.systemInfo.uploadTraffic ||
                backendInfo.downloadTraffic > existing.systemInfo.downloadTraffic ||
                backendInfo.uptime > existing.systemInfo.uptime)
            ) {
              resolvedSystemInfo = backendInfo;
            }
            if (resolvedSystemInfo) {
              nextCache[node.id] = resolvedSystemInfo;
            }
            return {
              ...node,
              paused: !!node.paused,
              pausedUntil: node.pausedUntil ?? null,
              connectionStatus: node.status === 1 ? 'online' : 'offline',
              systemInfo: resolvedSystemInfo,
              copyLoading: false,
              pauseLoading: false
            };
          });
          writeTelemetryCache(nextCache);
          return nextList;
        });
      } else {
        toast.error(res.msg || '加载节点列表失败');
      }
    } catch (error) {
      toast.error('网络错误，请重试');
    } finally {
      setLoading(false);
    }
  };

  // 初始化WebSocket连接
  const initWebSocket = () => {
    if (isUnmountedRef.current) return;
    if (websocketRef.current && 
        (websocketRef.current.readyState === WebSocket.OPEN || 
         websocketRef.current.readyState === WebSocket.CONNECTING)) {
      return;
    }
    
    if (websocketRef.current) {
      closeWebSocket();
    }
    
    // 构建完整的 WebSocket URL（HTTPS 下自动使用 wss://，兼容所有浏览器与 WebView）
    const baseUrl = axios.defaults.baseURL || (import.meta.env.VITE_API_BASE ? `${import.meta.env.VITE_API_BASE}/api/v1/` : '/api/v1/');
    const origin = /^https?:\/\//i.test(baseUrl)
      ? baseUrl.replace(/^http/i, 'ws').replace(/\/api\/v1\/?$/, '')
      : `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}`;
    const wsUrl = `${origin}/system-info?type=0&secret=${encodeURIComponent(localStorage.getItem('token') || '')}`;
    
    try {
      const ws = new WebSocket(wsUrl);
      websocketRef.current = ws;
      
      ws.onopen = () => {
        const wasReconnect = reconnectAttemptsRef.current > 0;
        reconnectAttemptsRef.current = 0;
        if (pingTimerRef.current) {
          clearInterval(pingTimerRef.current);
        }
        // 25 秒零开销 ping/pong 心跳保活，防止 Cloudflare/代理层因空闲断开管理端长连接
        pingTimerRef.current = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send('ping');
            } catch {
              // 忽略
            }
          }
        }, 25_000);
        if (wasReconnect) {
          loadNodes();
        }
      };
      
      ws.onmessage = (event) => {
        if (typeof event.data === 'string' && event.data.trim() === 'pong') {
          return;
        }
        try {
          const data = JSON.parse(event.data);
          handleWebSocketMessage(data);
        } catch {
          // 忽略非 JSON 消息
        }
      };
      
      ws.onerror = () => {
        // WebSocket 错误交由 onclose 静默退避重连，不清空界面数据
      };
      
      ws.onclose = () => {
        if (pingTimerRef.current) {
          clearInterval(pingTimerRef.current);
          pingTimerRef.current = null;
        }
        if (websocketRef.current === ws) {
          websocketRef.current = null;
        }
        if (!isUnmountedRef.current) {
          attemptReconnect();
        }
      };
    } catch {
      if (!isUnmountedRef.current) {
        attemptReconnect();
      }
    }
  };

  // 处理WebSocket消息（严格过滤非监控帧 + 瞬断平滑防抖，仅保持最新有效数据）
  const handleWebSocketMessage = (data: any) => {
    if (!data || typeof data !== 'object') return;
    const { id, type, data: messageData } = data;
    const nodeId = Number(id);
    if (!Number.isFinite(nodeId) || nodeId <= 0) return;
    
    if (type === 'status') {
      if (messageData === 1) {
        clearOfflineTimer(nodeId);
        setNodeList(prev => prev.map(node =>
          node.id === nodeId ? { ...node, connectionStatus: 'online' } : node
        ));
      } else {
        // 节点断开进入宽限期：保持最新监控状态不闪烁，持续离线超过 10 秒才平滑切为离线（且保留最新快照数据）
        if (!offlineTimersRef.current[nodeId]) {
          offlineTimersRef.current[nodeId] = setTimeout(() => {
            delete offlineTimersRef.current[nodeId];
            if (isUnmountedRef.current) return;
            setNodeList(prev => prev.map(node =>
              node.id === nodeId ? { ...node, connectionStatus: 'offline' } : node
            ));
          }, OFFLINE_GRACE_MS);
        }
      }
    } else if (type === 'info') {
      let systemInfo: any;
      try {
        systemInfo = typeof messageData === 'string' ? JSON.parse(messageData) : messageData;
      } catch {
        return;
      }
      // 严格校验：只接受包含真实系统监控字段的报文，彻底忽略 PingResponse/命令响应等杂帧，防止监控数值归零
      if (
        !systemInfo ||
        typeof systemInfo !== 'object' ||
        (systemInfo.memory_usage === undefined && systemInfo.cpu_usage === undefined)
      ) {
        return;
      }
      const rawCpu = Number(systemInfo.cpu_usage);
      const rawMem = Number(systemInfo.memory_usage);
      const rawUp = Number(systemInfo.bytes_transmitted);
      const rawDown = Number(systemInfo.bytes_received);
      const rawUptime = Number(systemInfo.uptime);
      if (!Number.isFinite(rawMem) && !Number.isFinite(rawCpu)) {
        return;
      }

      clearOfflineTimer(nodeId);
      setNodeList(prev => prev.map(node => {
        if (node.id !== nodeId) return node;
        const old = node.systemInfo;
        const currentUpload = Number.isFinite(rawUp) ? rawUp : (old?.uploadTraffic ?? 0);
        const currentDownload = Number.isFinite(rawDown) ? rawDown : (old?.downloadTraffic ?? 0);
        const currentUptime = Number.isFinite(rawUptime) ? rawUptime : (old?.uptime ?? 0);

        let uploadSpeed = old?.uploadSpeed ?? 0;
        let downloadSpeed = old?.downloadSpeed ?? 0;

        if (old && old.uptime > 0 && currentUptime > 0) {
          const timeDiff = currentUptime - old.uptime;
          if (timeDiff > 0 && timeDiff <= 120) {
            const uploadDiff = currentUpload - (old.uploadTraffic || 0);
            const downloadDiff = currentDownload - (old.downloadTraffic || 0);
            if (uploadDiff >= 0) {
              uploadSpeed = uploadDiff / timeDiff;
            }
            if (downloadDiff >= 0) {
              downloadSpeed = downloadDiff / timeDiff;
            }
          } else if (timeDiff > 120 || timeDiff < 0) {
            uploadSpeed = 0;
            downloadSpeed = 0;
          }
          // timeDiff === 0 时沿用上一帧速率，避免归零抖动
        }

        const nextInfo: NodeSystemInfoSnapshot = {
          cpuUsage: Number.isFinite(rawCpu) ? rawCpu : (old?.cpuUsage ?? 0),
          memoryUsage: Number.isFinite(rawMem) ? rawMem : (old?.memoryUsage ?? 0),
          uploadTraffic: currentUpload,
          downloadTraffic: currentDownload,
          uploadSpeed,
          downloadSpeed,
          uptime: currentUptime
        };
        saveTelemetryEntry(node.id, nextInfo);

        return {
          ...node,
          connectionStatus: 'online',
          systemInfo: nextInfo
        };
      }));
    }
  };

  // 有界指数退避静默重连（页面停留期间永不放弃，且不清空现有监控显示）
  const attemptReconnect = () => {
    if (isUnmountedRef.current) return;
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
    }
    reconnectAttemptsRef.current++;
    const delay = Math.min(15_000, 2_000 * reconnectAttemptsRef.current);
    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      initWebSocket();
    }, delay);
  };

  // 关闭WebSocket连接
  const closeWebSocket = () => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (pingTimerRef.current) {
      clearInterval(pingTimerRef.current);
      pingTimerRef.current = null;
    }
    for (const key of Object.keys(offlineTimersRef.current)) {
      clearTimeout(offlineTimersRef.current[Number(key)]);
    }
    offlineTimersRef.current = {};
    reconnectAttemptsRef.current = 0;
    
    if (websocketRef.current) {
      websocketRef.current.onopen = null;
      websocketRef.current.onmessage = null;
      websocketRef.current.onerror = null;
      websocketRef.current.onclose = null;
      
      if (websocketRef.current.readyState === WebSocket.OPEN || 
          websocketRef.current.readyState === WebSocket.CONNECTING) {
        websocketRef.current.close();
      }
      
      websocketRef.current = null;
    }
    
    // 关闭WS时不清空最近记录的监控数据，避免界面闪烁为 NULL
  };


  
  // 格式化速度
  const formatSpeed = (bytesPerSecond: number): string => {
    if (bytesPerSecond === 0) return '0 B/s';
    
    const k = 1024;
    const sizes = ['B/s', 'KB/s', 'MB/s', 'GB/s', 'TB/s'];
    const i = Math.floor(Math.log(bytesPerSecond) / Math.log(k));
    
    return parseFloat((bytesPerSecond / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  };

  // 格式化开机时间
  const formatUptime = (seconds: number): string => {
    if (seconds === 0) return '-';
    
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    
    if (days > 0) {
      return `${days}天${hours}小时`;
    } else if (hours > 0) {
      return `${hours}小时${minutes}分钟`;
    } else {
      return `${minutes}分钟`;
    }
  };

  // 格式化流量
  const formatTraffic = (bytes: number): string => {
    if (bytes === 0) return '0 B';
    
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  };

  // 获取进度条颜色
  const getProgressColor = (value: number, offline = false): "default" | "primary" | "secondary" | "success" | "warning" | "danger" => {
    if (offline) return "default";
    if (value <= 50) return "success";
    if (value <= 80) return "warning";
    return "danger";
  };

  // 验证IP地址格式
  const validateIp = (ip: string): boolean => {
    if (!ip || !ip.trim()) return false;
    
    const trimmedIp = ip.trim();
    
    // IPv4格式验证
    const ipv4Regex = /^(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;
    
    // IPv6格式验证
    const ipv6Regex = /^(([0-9a-fA-F]{1,4}:){7,7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))$/;
    
    if (ipv4Regex.test(trimmedIp) || ipv6Regex.test(trimmedIp) || trimmedIp === 'localhost') {
      return true;
    }
    
    // 验证域名格式
    if (/^\d+$/.test(trimmedIp)) return false;
    
    const domainRegex = /^[a-zA-Z0-9]([a-zA-Z0-9\-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9\-]{0,61}[a-zA-Z0-9])?)+$/;
    const singleLabelDomain = /^[a-zA-Z][a-zA-Z0-9\-]{0,62}$/;
    
    return domainRegex.test(trimmedIp) || singleLabelDomain.test(trimmedIp);
  };

  // 验证端口格式：支持 80,443,100-600
  const validatePort = (portStr: string): { valid: boolean; error?: string } => {
    if (!portStr || !portStr.trim()) {
      return { valid: false, error: '请输入端口' };
    }

    const trimmed = portStr.trim();
    const parts = trimmed.split(',').map(p => p.trim()).filter(p => p);
    
    if (parts.length === 0) {
      return { valid: false, error: '请输入有效的端口' };
    }

    for (const part of parts) {
      // 检查是否是端口范围 (如 100-600)
      if (part.includes('-')) {
        const range = part.split('-').map(p => p.trim());
        if (range.length !== 2) {
          return { valid: false, error: `端口范围格式错误: ${part}` };
        }
        
        const start = parseInt(range[0]);
        const end = parseInt(range[1]);
        
        if (isNaN(start) || isNaN(end)) {
          return { valid: false, error: `端口必须是数字: ${part}` };
        }
        
        if (start < 1 || start > 65535 || end < 1 || end > 65535) {
          return { valid: false, error: `端口范围必须在 1-65535 之间: ${part}` };
        }
        
        if (start >= end) {
          return { valid: false, error: `起始端口必须小于结束端口: ${part}` };
        }
      } else {
        // 单个端口
        const port = parseInt(part);
        if (isNaN(port)) {
          return { valid: false, error: `端口必须是数字: ${part}` };
        }
        
        if (port < 1 || port > 65535) {
          return { valid: false, error: `端口必须在 1-65535 之间: ${part}` };
        }
      }
    }

    return { valid: true };
  };

  // 表单验证
  const validateForm = (): boolean => {
    const newErrors: Record<string, string> = {};
    
    if (!form.name.trim()) {
      newErrors.name = '请输入节点名称';
    } else if (form.name.trim().length < 2) {
      newErrors.name = '节点名称长度至少2位';
    } else if (form.name.trim().length > 50) {
      newErrors.name = '节点名称长度不能超过50位';
    }
    
    if (!form.serverIp.trim()) {
      newErrors.serverIp = '请输入服务器IP地址';
    } else if (!validateIp(form.serverIp.trim())) {
      newErrors.serverIp = '请输入有效的IPv4、IPv6地址或域名';
    }
    
    const portValidation = validatePort(form.port);
    if (!portValidation.valid) {
      newErrors.port = portValidation.error || '端口格式错误';
    }
    
    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  // 新增节点
  const handleAdd = () => {
    setDialogTitle('新增节点');
    setIsEdit(false);
    setDialogVisible(true);
    resetForm();
    setProtocolDisabled(true);
    setProtocolDisabledReason('节点未在线，等待节点上线后再设置');
  };

  // 编辑节点
  const handleEdit = (node: Node) => {
    setDialogTitle('编辑节点');
    setIsEdit(true);
    setForm({
      id: node.id,
      name: node.name,
      serverIp: node.serverIp || '',
      port: node.port || '1000-65535',
      tcpListenAddr: node.tcpListenAddr || '[::]',
      udpListenAddr: node.udpListenAddr || '[::]',
      interfaceName: (node as any).interfaceName || '',
      http: typeof node.http === 'number' ? node.http : 1,
      tls: typeof node.tls === 'number' ? node.tls : 1,
      socks: typeof node.socks === 'number' ? node.socks : 1
    });
    const offline = node.connectionStatus !== 'online';
    setProtocolDisabled(offline);
    setProtocolDisabledReason(offline ? '节点未在线，等待节点上线后再设置' : '');
    setDialogVisible(true);
  };

  // 删除节点
  const handleDelete = (node: Node) => {
    setNodeToDelete(node);
    setDeleteModalOpen(true);
  };

  // 打开暂停节点弹窗（默认预填北京时间当前时间 + 1 小时，同时初始化流量暂停配置）
  const handleOpenPauseModal = (
    node: Node,
    initialMode: 'timed' | 'permanent' | 'traffic' = 'timed',
  ) => {
    const defaultUtc = Date.now() + 3600_000;
    const parts = chinaPartsFromUtc(defaultUtc);
    setNodeToPause(node);
    setPauseMode(initialMode);
    setPauseDate(parts.date);
    setPauseHour(parts.hour);
    setPauseMinute(parts.minute);

    const tp = node.trafficPause;
    setTpEnabled(tp ? tp.enabled : true);
    setTpCycleType(tp?.cycleType ?? 'natural_month');
    setTpResetDay(tp?.resetDay ?? 1);
    setTpCycleDays(tp?.cycleDays ?? 30);
    setTpAnchorDate(tp?.anchorDate || formatBeijingDate(Date.now(), '-'));
    setTpResetHour(pad2(tp?.resetHour ?? 6));
    setTpResetMinute(pad2(tp?.resetMinute ?? 0));
    setTpCountMode(tp?.countMode ?? 'both');
    setTpLimitGb(tp?.limitGb ?? 1000);
    setTpUsedOffsetGb(tp?.usedOffsetGb ?? 0);
    setTpResetCounter(false);

    setPauseModalOpen(true);
  };

  // 保存节点周期流量自动暂停规则
  const confirmSaveTrafficPause = async () => {
    if (!nodeToPause) return;
    if (tpEnabled) {
      if (!isValidNumber(tpLimitGb, 1, 1_000_000)) {
        toast.error('请输入有效的周期流量上限（1–1000000 GB）');
        return;
      }
      if (!isValidNumber(tpUsedOffsetGb, 0, 1_000_000)) {
        toast.error('已用校准偏移必须为 0–1000000 GB');
        return;
      }
      if (tpCycleType === 'custom_days' && !isValidNumber(tpCycleDays, 1, 365)) {
        toast.error('自定义周期天数必须在 1–365 天之间');
        return;
      }
    }

    setPauseSubmitting(true);
    try {
      const res = await saveNodeTrafficPause({
        id: nodeToPause.id,
        enabled: tpEnabled,
        cycleType: tpCycleType,
        resetDay: tpResetDay,
        cycleDays: tpCycleDays,
        anchorDate: tpAnchorDate || formatBeijingDate(Date.now(), '-'),
        resetHour: Number(tpResetHour),
        resetMinute: Number(tpResetMinute),
        countMode: tpCountMode,
        limitGb: tpLimitGb,
        usedOffsetGb: tpUsedOffsetGb,
        resetCounter: tpResetCounter,
      });
      if (res.code === 0) {
        const d = res.data || {};
        if (!tpEnabled) {
          toast.success(`已关闭节点「${nodeToPause.name}」的流量自动暂停`);
        } else if (d.paused && d.pauseReason === 'traffic') {
          toast.success(
            `规则已保存：节点「${nodeToPause.name}」本周期已达上限，已自动暂停至 ${formatChinaDateTime(d.pausedUntil)}（北京时间）`,
          );
        } else {
          toast.success(`已保存节点「${nodeToPause.name}」的周期流量暂停规则`);
        }
        setPauseModalOpen(false);
        setNodeToPause(null);
        setNodeList((prev) =>
          prev.map((n) =>
            n.id === nodeToPause.id
              ? {
                  ...n,
                  paused: typeof d.paused === 'boolean' ? d.paused : n.paused,
                  pausedUntil: d.pausedUntil !== undefined ? d.pausedUntil : n.pausedUntil,
                  pauseReason: d.pauseReason !== undefined ? d.pauseReason : n.pauseReason,
                  trafficPause: d.trafficPause !== undefined ? d.trafficPause : n.trafficPause,
                }
              : n,
          ),
        );
      } else {
        toast.error(res.msg || '保存失败');
        loadNodes();
      }
    } catch {
      toast.error('网络错误，请重试');
    } finally {
      setPauseSubmitting(false);
    }
  };

  // 快捷填充中国时区恢复时间
  const applyPauseQuickHours = (hours: number) => {
    const parts = chinaPartsFromUtc(Date.now() + hours * 3600_000);
    setPauseMode('timed');
    setPauseDate(parts.date);
    setPauseHour(parts.hour);
    setPauseMinute(parts.minute);
  };

  // 提交暂停节点
  const confirmPauseNode = async () => {
    if (!nodeToPause) return;
    let resumeAt: number | undefined;
    if (pauseMode === 'timed') {
      const ts = utcFromChinaParts(pauseDate, pauseHour, pauseMinute);
      if (ts === null) {
        toast.error('请选择有效的北京时间日期与时刻');
        return;
      }
      if (ts <= Date.now() + 10_000) {
        toast.error('自动恢复时间必须晚于当前北京时间');
        return;
      }
      resumeAt = ts;
    }

    setPauseSubmitting(true);
    try {
      const res = await pauseNode({
        id: nodeToPause.id,
        permanent: pauseMode === 'permanent',
        resumeAt,
      });
      if (res.code === 0) {
        toast.success(
          pauseMode === 'permanent'
            ? `节点「${nodeToPause.name}」已永久暂停`
            : `节点「${nodeToPause.name}」已暂停，将于 ${formatChinaDateTime(resumeAt!)} 自动恢复`
        );
        setPauseModalOpen(false);
        setNodeToPause(null);
        setNodeList(prev =>
          prev.map(n =>
            n.id === nodeToPause.id
              ? {
                  ...n,
                  paused: true,
                  pausedUntil: pauseMode === 'permanent' ? 0 : resumeAt!,
                  pauseReason: pauseMode === 'permanent' ? 'permanent' : 'timed',
                }
              : n
          )
        );
      } else {
        toast.error(res.msg || '暂停失败');
        loadNodes();
      }
    } catch {
      toast.error('网络错误，请重试');
    } finally {
      setPauseSubmitting(false);
    }
  };

  // 恢复节点
  const handleResumeNode = async (node: Node) => {
    setNodeList(prev => prev.map(n => n.id === node.id ? { ...n, pauseLoading: true } : n));
    try {
      const res = await resumeNode(node.id);
      if (res.code === 0) {
        toast.success(`节点「${node.name}」已恢复转发`);
        setNodeList(prev =>
          prev.map(n =>
            n.id === node.id
              ? { ...n, paused: false, pausedUntil: null, pauseReason: null, pauseLoading: false }
              : n
          )
        );
      } else {
        toast.error(res.msg || '恢复失败');
        loadNodes();
      }
    } catch {
      toast.error('网络错误，请重试');
      setNodeList(prev => prev.map(n => n.id === node.id ? { ...n, pauseLoading: false } : n));
    }
  };

  const confirmDelete = async () => {
    if (!nodeToDelete) return;
    
    setDeleteLoading(true);
    try {
      const res = await deleteNode(nodeToDelete.id);
      if (res.code === 0) {
        toast.success('删除成功');
        setNodeList(prev => prev.filter(n => n.id !== nodeToDelete.id));
        setDeleteModalOpen(false);
        setNodeToDelete(null);
      } else {
        toast.error(res.msg || '删除失败');
      }
    } catch (error) {
      toast.error('网络错误，请重试');
    } finally {
      setDeleteLoading(false);
    }
  };

  // 复制安装命令
  const handleCopyInstallCommand = async (node: Node) => {
    setNodeList(prev => prev.map(n => 
      n.id === node.id ? { ...n, copyLoading: true } : n
    ));
    
    try {
      const res = await getNodeInstallCommand(node.id);
      if (res.code === 0 && res.data) {
        try {
          await navigator.clipboard.writeText(res.data);
          toast.success('安装命令已复制到剪贴板');
        } catch (copyError) {
          // 复制失败，显示安装命令模态框
          setInstallCommand(res.data);
          setCurrentNodeName(node.name);
          setInstallCommandModal(true);
        }
      } else {
        toast.error(res.msg || '获取安装命令失败');
      }
    } catch (error) {
      toast.error('获取安装命令失败');
    } finally {
      setNodeList(prev => prev.map(n => 
        n.id === node.id ? { ...n, copyLoading: false } : n
      ));
    }
  };

  // 手动复制安装命令
  const handleManualCopy = async () => {
    try {
      await navigator.clipboard.writeText(installCommand);
      toast.success('安装命令已复制到剪贴板');
      setInstallCommandModal(false);
    } catch (error) {
      toast.error('复制失败，请手动选择文本复制');
    }
  };

  // 提交表单
  const handleSubmit = async () => {
    if (!validateForm()) return;
    
    setSubmitLoading(true);
    
    try {
      const apiCall = isEdit ? updateNode : createNode;
      const data = { 
        ...form
      };
      
      const res = await apiCall(data);
      if (res.code === 0) {
        toast.success(isEdit ? '更新成功' : '创建成功');
        setDialogVisible(false);
        
        if (isEdit) {
          setNodeList(prev => prev.map(n => 
            n.id === form.id ? {
              ...n,
              name: form.name,
              serverIp: form.serverIp,
              port: form.port,
              tcpListenAddr: form.tcpListenAddr,
              udpListenAddr: form.udpListenAddr,
              interfaceName: form.interfaceName,
              http: form.http,
              tls: form.tls,
              socks: form.socks
            } : n
          ));
        } else {
          loadNodes();
        }
      } else {
        toast.error(res.msg || (isEdit ? '更新失败' : '创建失败'));
      }
    } catch (error) {
      toast.error('网络错误，请重试');
    } finally {
      setSubmitLoading(false);
    }
  };

  // 重置表单
  const resetForm = () => {
    setForm({
      id: null,
      name: '',
      serverIp: '',
      port: '1000-65535',
      tcpListenAddr: '[::]',
      udpListenAddr: '[::]',
      interfaceName: '',
      http: 0,
      tls: 0,
      socks: 0
    });
    setErrors({});
  };

  const nodeCounts = useMemo(() => {
    const online = nodeList.filter((n) => n.connectionStatus === 'online').length;
    const offline = nodeList.length - online;
    const paused = nodeList.filter((n) => Boolean(n.paused)).length;
    return { all: nodeList.length, online, offline, paused };
  }, [nodeList]);

  const filteredNodes = useMemo(() => {
    return nodeList.filter((n) => {
      if (statusFilter === 'online' && n.connectionStatus !== 'online') return false;
      if (statusFilter === 'offline' && n.connectionStatus === 'online') return false;
      if (statusFilter === 'paused' && !n.paused) return false;
      return true;
    });
  }, [nodeList, statusFilter]);

  const nodeFilterTabs = useMemo(() => {
    const tabs: Array<{ key: 'all' | 'online' | 'offline' | 'paused'; label: string }> = [
      { key: 'all', label: `全部 ${nodeCounts.all}` },
    ];
    if (nodeCounts.online > 0 && nodeCounts.online < nodeCounts.all) {
      tabs.push({ key: 'online', label: `在线 ${nodeCounts.online}` });
    }
    if (nodeCounts.offline > 0 && nodeCounts.offline < nodeCounts.all) {
      tabs.push({ key: 'offline', label: `离线 ${nodeCounts.offline}` });
    }
    if (nodeCounts.paused > 0) {
      tabs.push({ key: 'paused', label: `暂停 ${nodeCounts.paused}` });
    }
    return tabs;
  }, [nodeCounts]);

  useEffect(() => {
    if (statusFilter !== 'all' && !nodeFilterTabs.some((t) => t.key === statusFilter)) {
      setStatusFilter('all');
    }
  }, [statusFilter, nodeFilterTabs]);

  const hasFilter = statusFilter !== 'all';

  return (
    <div className="px-3 lg:px-6 py-3 lg:py-4 space-y-4">
      {/* 紧凑工作栏：状态分段筛选 + 新增节点 */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <div className="fz-segment flex-shrink-0" role="group" aria-label="节点状态筛选">
            {nodeFilterTabs.map((tab) => {
              const active = statusFilter === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  data-active={active}
                  aria-pressed={active}
                  className="cursor-pointer whitespace-nowrap"
                  onClick={() => setStatusFilter(tab.key)}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        </div>

        <Button size="sm" color="primary" onPress={handleAdd} className="flex-shrink-0">
          新增
        </Button>
      </div>

      {/* 节点列表 */}
      {loading ? (
        <div className="flex items-center justify-center h-64">
          <div className="flex items-center gap-3">
            <Spinner size="sm" />
            <span className="text-default-600">正在加载...</span>
          </div>
        </div>
      ) : nodeList.length === 0 ? (
        <Card className="fz-card">
          <CardBody className="text-center py-14">
            <div className="flex flex-col items-center gap-4">
              <div className="w-14 h-14 fz-cell flex items-center justify-center">
                <svg className="w-7 h-7 text-default-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} d="M5 12h14M5 12l4-4m-4 4l4 4" />
                </svg>
              </div>
              <div>
                <h3 className="text-base font-semibold text-foreground">暂无节点配置</h3>
                <p className="text-default-500 text-sm mt-1">添加一台或多台 VPS 作为转发入口、中转或出口节点</p>
              </div>
              <Button size="sm" color="primary" onPress={handleAdd}>
                立即新增节点
              </Button>
            </div>
          </CardBody>
        </Card>
      ) : filteredNodes.length === 0 ? (
        <Card className="fz-card">
          <CardBody className="text-center py-12">
            <div className="flex flex-col items-center gap-3">
              <p className="text-sm font-medium text-foreground">没有符合筛选条件的节点</p>
              <p className="text-xs text-default-500">可切换上方状态标签</p>
              {hasFilter && (
                <Button
                  size="sm"
                  variant="flat"
                  onPress={() => {
                    setStatusFilter('all');
                  }}
                >
                  显示全部节点
                </Button>
              )}
            </div>
          </CardBody>
        </Card>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-4">
          {filteredNodes.map((node) => (
              <Card 
                key={node.id} 
                className="fz-card"
              >
                <CardHeader className="pb-2">
                  <div className="flex justify-between items-center gap-2 w-full">
                    <div className="flex-1 min-w-0">
                      <h3 className="font-semibold text-foreground truncate text-sm" title={node.name}>{node.name}</h3>
                    </div>
                    <div className="flex items-center gap-1.5 flex-shrink-0">
                      {node.paused && (
                        <Chip
                          color="warning"
                          variant="flat"
                          size="sm"
                          className="text-xs"
                        >
                          已暂停
                        </Chip>
                      )}
                      <Chip 
                        color={node.connectionStatus === 'online' ? 'success' : 'danger'} 
                        variant="flat" 
                        size="sm"
                        className="text-xs"
                      >
                        {node.connectionStatus === 'online'
                          ? '在线'
                          : node.paused
                            ? '离线'
                            : '离线 · 已跳过'}
                      </Chip>
                    </div>
                  </div>
                </CardHeader>

                <CardBody className="pt-0 pb-3 flex flex-col">
                  {/* 基础信息 */}
                  <div className="space-y-2 mb-4">
                    <div className="flex justify-between items-center text-sm min-w-0">
                      <span className="text-default-600 flex-shrink-0">IP</span>
                      <div className="text-right text-xs min-w-0 flex-1 ml-2">
                      <span className="font-mono truncate block" title={node.serverIp.trim()}>
                              {node.serverIp.trim()}
                      </span>
                      </div>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-default-600">版本</span>
                      <span className="text-xs">{node.version || '未知'}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-default-600">开机时间</span>
                      <span className="text-xs">
                        {node.systemInfo 
                          ? formatUptime(node.systemInfo.uptime)
                          : '-'
                        }
                      </span>
                    </div>
                  </div>

                  {/* 系统监控 */}
                  <div className="space-y-3 mb-4">
                    {node.paused ? (
                      <div
                        className="h-[28px] px-2.5 rounded-lg bg-warning-50 dark:bg-warning-500/15 border border-warning-200 dark:border-warning-500/30 text-[11px] text-warning-700 dark:text-warning-300 flex items-center justify-center text-center leading-none truncate"
                        title={
                          node.pauseReason === 'traffic' && node.pausedUntil && node.pausedUntil > 0
                            ? `流量达上限已暂停，将于 ${formatChinaDateTime(node.pausedUntil)}（北京时间）自动重置并恢复`
                            : node.pausedUntil && node.pausedUntil > 0
                              ? `将于 ${formatChinaDateTime(node.pausedUntil)}（北京时间）自动恢复`
                              : '永久暂停（手动恢复前不参与转发）'
                        }
                      >
                        <span className="truncate">
                          {node.pauseReason === 'traffic' && node.pausedUntil && node.pausedUntil > 0
                            ? `流量超限暂停 · ${formatChinaDateTime(node.pausedUntil)} 恢复`
                            : node.pausedUntil && node.pausedUntil > 0
                              ? `将于 ${formatChinaDateTime(node.pausedUntil)} 自动恢复`
                              : '永久暂停（手动恢复前不参与转发）'}
                        </span>
                      </div>
                    ) : (
                      <div className="grid grid-cols-2 gap-3 h-[28px] items-center">
                        <div>
                          <div className="flex justify-between text-xs mb-1 leading-none">
                            <span>CPU</span>
                            <span className="font-mono">
                              {node.systemInfo 
                                ? `${node.systemInfo.cpuUsage.toFixed(1)}%` 
                                : '-'
                              }
                            </span>
                          </div>
                          <Progress
                            value={node.systemInfo ? node.systemInfo.cpuUsage : 0}
                            color={getProgressColor(
                              node.systemInfo ? node.systemInfo.cpuUsage : 0,
                              node.connectionStatus !== 'online'
                            )}
                            size="sm"
                            aria-label="CPU使用率"
                          />
                        </div>
                        <div>
                          <div className="flex justify-between text-xs mb-1 leading-none">
                            <span>内存</span>
                            <span className="font-mono">
                              {node.systemInfo 
                                ? `${node.systemInfo.memoryUsage.toFixed(1)}%` 
                                : '-'
                              }
                            </span>
                          </div>
                          <Progress
                            value={node.systemInfo ? node.systemInfo.memoryUsage : 0}
                            color={getProgressColor(
                              node.systemInfo ? node.systemInfo.memoryUsage : 0,
                              node.connectionStatus !== 'online'
                            )}
                            size="sm"
                            aria-label="内存使用率"
                          />
                        </div>
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-2 text-xs">
                      <div className="fz-cell flex flex-col items-center justify-center text-center p-2">
                        <div className="text-[11px] text-default-500 leading-tight">上传速度</div>
                        <div className="font-mono font-medium text-foreground mt-1 leading-tight">
                          {node.systemInfo 
                            ? formatSpeed(node.systemInfo.uploadSpeed) 
                            : '-'
                          }
                        </div>
                      </div>
                      <div className="fz-cell flex flex-col items-center justify-center text-center p-2">
                        <div className="text-[11px] text-default-500 leading-tight">下载速度</div>
                        <div className="font-mono font-medium text-foreground mt-1 leading-tight">
                          {node.systemInfo 
                            ? formatSpeed(node.systemInfo.downloadSpeed) 
                            : '-'
                          }
                        </div>
                      </div>
                    </div>

                    {/* 流量统计（统一中性卡片质感，仅箭头保留方向语义色） */}
                    <div className="grid grid-cols-2 gap-2 text-xs">
                      <div className="fz-cell flex flex-col items-center justify-center text-center p-2">
                        <div className="text-[11px] text-default-500 leading-tight">
                          <span className="text-primary font-semibold">↑</span> 上行流量
                        </div>
                        <div className="font-mono font-semibold text-foreground mt-1 leading-tight">
                          {node.systemInfo 
                            ? formatTraffic(node.systemInfo.uploadTraffic) 
                            : '-'
                          }
                        </div>
                      </div>
                      <div className="fz-cell flex flex-col items-center justify-center text-center p-2">
                        <div className="text-[11px] text-default-500 leading-tight">
                          <span className="text-success font-semibold">↓</span> 下行流量
                        </div>
                        <div className="font-mono font-semibold text-foreground mt-1 leading-tight">
                          {node.systemInfo 
                            ? formatTraffic(node.systemInfo.downloadTraffic) 
                            : '-'
                          }
                        </div>
                      </div>
                    </div>

                    {node.trafficPause?.enabled && (() => {
                      const tp = node.trafficPause;
                      const pct = tp.limitBytes > 0 ? Math.min(100, (tp.usedBytes / tp.limitBytes) * 100) : 0;
                      const cycleLabel =
                        tp.cycleType === 'natural_month'
                          ? '自然月'
                          : tp.cycleType === 'monthly_day'
                            ? `每月${tp.resetDay}号`
                            : tp.cycleType === 'weekly'
                              ? '自然周'
                              : `每${tp.cycleDays}天`;
                      const barColor =
                        pct >= 100
                          ? 'var(--fz-red)'
                          : pct >= 85
                            ? 'var(--fz-orange)'
                            : 'var(--fz-accent)';
                      return (
                        <button
                          type="button"
                          onClick={() => handleOpenPauseModal(node, 'traffic')}
                          className="w-full text-left fz-cell px-2.5 py-2 space-y-1.5 hover:opacity-90 transition-opacity cursor-pointer"
                          title="点击编辑周期流量自动暂停规则"
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px] leading-none">
                            <span className="text-default-600 font-medium truncate">
                              流量暂停 · {cycleLabel}
                            </span>
                            <span className="font-mono text-foreground flex-shrink-0">
                              {formatTraffic(tp.usedBytes)} / {tp.limitGb} GB
                            </span>
                          </div>
                          <div
                            className="w-full h-1 rounded-full overflow-hidden"
                            style={{ background: 'var(--fz-fill)' }}
                          >
                            <div
                              className="h-full rounded-full transition-all duration-300"
                              style={{ width: `${pct}%`, background: barColor }}
                            />
                          </div>
                          <div className="flex items-center justify-between gap-2 text-[10px] text-default-400 leading-none">
                            <span>
                              {tp.countMode === 'up'
                                ? '仅上行'
                                : tp.countMode === 'down'
                                  ? '仅下行'
                                  : '上下行合计'}
                            </span>
                            <span className="font-mono">
                              {formatBeijingShortDateTime(tp.cycleEndMs)} 重置
                            </span>
                          </div>
                        </button>
                      );
                    })()}
                  </div>

                  {/* 操作按钮：2×2 双行直接操作，统一浅底语义文字配色（安装绿 · 暂停黄/恢复紫 · 编辑蓝 · 删除红） */}
                  <div className="mt-auto pt-1 grid grid-cols-2 gap-1.5">
                    <Button
                      size="sm"
                      variant="flat"
                      color="success"
                      onPress={() => handleCopyInstallCommand(node)}
                      isLoading={node.copyLoading}
                      className="min-h-8 min-w-0 px-2"
                    >
                      安装
                    </Button>
                    {node.paused ? (
                      <Button
                        size="sm"
                        variant="flat"
                        color="secondary"
                        onPress={() => handleResumeNode(node)}
                        isLoading={node.pauseLoading}
                        className="min-h-8 min-w-0 px-2"
                      >
                        恢复
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="flat"
                        color="warning"
                        onPress={() => handleOpenPauseModal(node)}
                        isLoading={node.pauseLoading}
                        className="min-h-8 min-w-0 px-2"
                      >
                        暂停
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="flat"
                      color="primary"
                      onPress={() => handleEdit(node)}
                      className="min-h-8 min-w-0 px-2"
                    >
                      编辑
                    </Button>
                    <Button
                      size="sm"
                      variant="flat"
                      color="danger"
                      onPress={() => handleDelete(node)}
                      className="min-h-8 min-w-0 px-2"
                    >
                      删除
                    </Button>
                  </div>
                </CardBody>
              </Card>
            ))}
          </div>
        )}

        {/* 新增/编辑节点对话框 */}
        <Modal 
          isOpen={dialogVisible} 
          onClose={() => setDialogVisible(false)}
          size="2xl"
          scrollBehavior="outside"
          backdrop="blur"
          placement="center"
        >
          <ModalContent>
            <ModalHeader>{dialogTitle}</ModalHeader>
            <ModalBody>
              <div className="space-y-4">
                <Input
                  label="节点名称"
                  placeholder="请输入节点名称"
                  value={form.name}
                  onChange={(e) => setForm(prev => ({ ...prev, name: e.target.value }))}
                  isInvalid={!!errors.name}
                  errorMessage={errors.name}
                  variant="bordered"
                />

                <Input
                  label="服务器IP"
                  placeholder="请输入服务器IP地址，如: 192.168.1.100 或 example.com"
                  value={form.serverIp}
                  onChange={(e) => setForm(prev => ({ ...prev, serverIp: e.target.value }))}
                  isInvalid={!!errors.serverIp}
                  errorMessage={errors.serverIp}
                  variant="bordered"
                />

                <Input
                  label="可用端口"
                  placeholder="例如: 80,443,1000-65535"
                  value={form.port}
                  onChange={(e) => setForm(prev => ({ ...prev, port: e.target.value }))}
                  isInvalid={!!errors.port}
                  errorMessage={errors.port}
                  variant="bordered"
                  description="支持单个端口(80)、多个端口(80,443)或端口范围(1000-65535)，多个可用逗号分隔"
                  classNames={{
                    input: "font-mono"
                  }}
                />

                {/* 高级配置 */}
                <Accordion variant="bordered">
                  <AccordionItem 
                    key="advanced" 
                    aria-label="高级配置"
                    title="高级配置"
                  >
                    <div className="space-y-4 pb-2">
                      <Input
                        label="出口网卡名或IP"
                        placeholder="请输入出口网卡名或IP"
                        value={form.interfaceName}
                        onChange={(e) => setForm(prev => ({ ...prev, interfaceName: e.target.value }))}
                        isInvalid={!!errors.interfaceName}
                        errorMessage={errors.interfaceName}
                        variant="bordered"
                        description="用于多IP服务器指定使用那个IP请求远程地址，不懂的默认为空就行"
                      />

                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <Input
                          label="TCP监听地址"
                          placeholder="请输入TCP监听地址"
                          value={form.tcpListenAddr}
                          onChange={(e) => setForm(prev => ({ ...prev, tcpListenAddr: e.target.value }))}
                          isInvalid={!!errors.tcpListenAddr}
                          errorMessage={errors.tcpListenAddr}
                          variant="bordered"
                          startContent={
                            <div className="pointer-events-none flex items-center">
                              <span className="text-default-400 text-small">TCP</span>
                            </div>
                          }
                        />

                        <Input
                          label="UDP监听地址"
                          placeholder="请输入UDP监听地址"
                          value={form.udpListenAddr}
                          onChange={(e) => setForm(prev => ({ ...prev, udpListenAddr: e.target.value }))}
                          isInvalid={!!errors.udpListenAddr}
                          errorMessage={errors.udpListenAddr}
                          variant="bordered"
                          startContent={
                            <div className="pointer-events-none flex items-center">
                              <span className="text-default-400 text-small">UDP</span>
                            </div>
                          }
                        />
                      </div>
                      {/* 屏蔽协议 */}
                      <div>
                        <div className="text-sm font-medium text-default-700 mb-2">屏蔽协议</div>
                        <div className="text-xs text-default-500 mb-2">开启开关以屏蔽对应协议</div>
                        {protocolDisabled && (
                          <Alert
                            color="warning"
                            variant="flat"
                            description={protocolDisabledReason || '等待节点上线后再设置'}
                            className="mb-2"
                          />
                        )}
                        <div className={`grid grid-cols-1 sm:grid-cols-3 gap-3 bg-default-50 dark:bg-default-100 p-3 rounded-md border border-default-200 dark:border-default-100/30 ${protocolDisabled ? 'opacity-70' : ''}`}>
                          {/* HTTP tile */}
                          <div className="px-3 py-3 rounded-lg bg-white dark:bg-default-50 border border-default-200 dark:border-default-100/30 hover:border-primary-200 transition-colors">
                            <div className="flex items-center gap-2 mb-2">
                              <svg className="w-4 h-4 text-default-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M2 10h20"/></svg>
                              <div className="text-sm font-medium text-default-700">HTTP</div>
                            </div>
                            <div className="flex items-center justify-between">
                              <div className="text-xs text-default-500">禁用/启用</div>
                              <Switch
                                size="sm"
                                isSelected={form.http === 1}
                                isDisabled={protocolDisabled}
                                onValueChange={(v) => setForm(prev => ({ ...prev, http: v ? 1 : 0 }))}
                              />
                            </div>
                            <div className="mt-1 text-xs text-default-400">{form.http === 1 ? '已开启' : '已关闭'}</div>
                          </div>

                          {/* TLS tile */}
                          <div className="px-3 py-3 rounded-lg bg-white dark:bg-default-50 border border-default-200 dark:border-default-100/30 hover:border-primary-200 transition-colors">
                            <div className="flex items-center gap-2 mb-2">
                              <svg className="w-4 h-4 text-default-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M6 10V7a6 6 0 1 1 12 0v3"/><rect x="4" y="10" width="16" height="10" rx="2"/></svg>
                              <div className="text-sm font-medium text-default-700">TLS</div>
                            </div>
                            <div className="flex items-center justify-between">
                              <div className="text-xs text-default-500">禁用/启用</div>
                              <Switch
                                size="sm"
                                isSelected={form.tls === 1}
                                isDisabled={protocolDisabled}
                                onValueChange={(v) => setForm(prev => ({ ...prev, tls: v ? 1 : 0 }))}
                              />
                            </div>
                            <div className="mt-1 text-xs text-default-400">{form.tls === 1 ? '已开启' : '已关闭'}</div>
                          </div>

                          {/* SOCKS tile */}
                          <div className="px-3 py-3 rounded-lg bg-white dark:bg-default-50 border border-default-200 dark:border-default-100/30 hover:border-primary-200 transition-colors">
                            <div className="flex items-center gap-2 mb-2">
                              <svg className="w-4 h-4 text-default-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                              <div className="text-sm font-medium text-default-700">SOCKS</div>
                            </div>
                            <div className="flex items-center justify-between">
                              <div className="text-xs text-default-500">禁用/启用</div>
                              <Switch
                                size="sm"
                                isSelected={form.socks === 1}
                                isDisabled={protocolDisabled}
                                onValueChange={(v) => setForm(prev => ({ ...prev, socks: v ? 1 : 0 }))}
                              />
                            </div>
                            <div className="mt-1 text-xs text-default-400">{form.socks === 1 ? '已开启' : '已关闭'}</div>
                          </div>
                        </div>
                      </div>

                      <Alert
                        color="danger"
                        variant="flat"
                        description="请不要在出口节点执行屏蔽协议，否则可能影响转发；屏蔽协议仅需在入口节点执行。"
                      />
                    </div>
                  </AccordionItem>
                </Accordion>

                <Alert
                  color="primary"
                  variant="flat"
                  description="服务器ip是你要添加的服务器的ip地址，不是面板的ip地址。"
                  className="mt-4"
                />
                
              </div>
            </ModalBody>
            <ModalFooter>
              <Button
                variant="flat"
                onPress={() => setDialogVisible(false)}
              >
                取消
              </Button>
              <Button
                color="primary"
                onPress={handleSubmit}
                isLoading={submitLoading}
              >
                {submitLoading ? '提交中...' : '确定'}
              </Button>
            </ModalFooter>
          </ModalContent>
        </Modal>

        {/* 删除确认模态框 */}
        <Modal 
          isOpen={deleteModalOpen}
          onOpenChange={setDeleteModalOpen}
          size="2xl"
        scrollBehavior="outside"
        backdrop="blur"
        placement="center"
        >
          <ModalContent>
            {(onClose) => (
              <>
                <ModalHeader className="flex flex-col gap-1">
                  <h2 className="text-xl font-bold">确认删除</h2>
                </ModalHeader>
                <ModalBody>
                  <p>确定要删除节点 <strong>"{nodeToDelete?.name}"</strong> 吗？</p>
                  <p className="text-small text-default-500">此操作不可恢复，请谨慎操作。</p>
                </ModalBody>
                <ModalFooter>
                  <Button variant="light" onPress={onClose}>
                    取消
                  </Button>
                  <Button 
                    color="danger" 
                    onPress={confirmDelete}
                    isLoading={deleteLoading}
                  >
                    {deleteLoading ? '删除中...' : '确认删除'}
                  </Button>
                </ModalFooter>
              </>
            )}
          </ModalContent>
        </Modal>

        {/* 节点暂停模态框 */}
        <Modal
          isOpen={pauseModalOpen}
          onOpenChange={(open) => {
            setPauseModalOpen(open);
            if (!open) setNodeToPause(null);
          }}
          size="lg"
          scrollBehavior="outside"
          backdrop="blur"
          placement="center"
        >
          <ModalContent>
            {(onClose) => {
              const nowMs = Date.now();
              const nowChina = formatChinaDateTime(nowMs);
              const previewText = formatChinaDateTimeCN(pauseDate, pauseHour, pauseMinute);
              const tpCycleWin = computeBeijingTrafficCycle(
                {
                  cycleType: tpCycleType,
                  resetDay: tpResetDay,
                  cycleDays: tpCycleDays,
                  anchorDate: tpAnchorDate || formatBeijingDate(nowMs, '-'),
                  resetHour: Number(tpResetHour) || 0,
                  resetMinute: Number(tpResetMinute) || 0,
                },
                nowMs,
              );
              const existingTp = nodeToPause?.trafficPause;
              const existingActiveCycle =
                Boolean(existingTp) &&
                ((existingTp!.cycleEndMs ?? 0) <= 0 || nowMs < existingTp!.cycleEndMs);
              const existingTrackedBytes =
                existingTp && existingActiveCycle && !tpResetCounter
                  ? tpCountMode === 'up'
                    ? existingTp.usedUpBytes
                    : tpCountMode === 'down'
                      ? existingTp.usedDownBytes
                      : existingTp.usedUpBytes + existingTp.usedDownBytes
                  : 0;
              const previewUsedBytes =
                existingTrackedBytes +
                Math.max(0, Math.round((Number(tpUsedOffsetGb) || 0) * 1024 * 1024 * 1024));

              return (
                <>
                  <ModalHeader className="flex flex-col gap-1 pb-2">
                    <h2 className="text-lg font-bold">暂停节点</h2>
                    <p className="text-xs font-normal text-default-500">
                      目标节点：<strong className="text-foreground">{nodeToPause?.name}</strong>
                    </p>
                  </ModalHeader>
                  <ModalBody className="space-y-4">
                    {/* 三模式同一行：定时暂停 | 永久暂停 | 流量暂停 */}
                    <div className="grid grid-cols-3 gap-2">
                      <Button
                        size="sm"
                        variant={pauseMode === 'timed' ? 'solid' : 'bordered'}
                        color={pauseMode === 'timed' ? 'warning' : 'default'}
                        onPress={() => setPauseMode('timed')}
                      >
                        定时暂停
                      </Button>
                      <Button
                        size="sm"
                        variant={pauseMode === 'permanent' ? 'solid' : 'bordered'}
                        color={pauseMode === 'permanent' ? 'danger' : 'default'}
                        onPress={() => setPauseMode('permanent')}
                      >
                        永久暂停
                      </Button>
                      <Button
                        size="sm"
                        variant={pauseMode === 'traffic' ? 'solid' : 'bordered'}
                        color={pauseMode === 'traffic' ? 'primary' : 'default'}
                        onPress={() => setPauseMode('traffic')}
                      >
                        流量暂停
                      </Button>
                    </div>

                    {pauseMode === 'timed' ? (
                      <div className="space-y-3">
                        <div className="flex items-center justify-between gap-2 text-xs text-default-500 flex-wrap">
                          <span>选择自动恢复时刻（北京时间 UTC+8）</span>
                          <span className="font-mono">当前：{nowChina}</span>
                        </div>

                        {/* 快捷时长 */}
                        <div className="flex flex-wrap gap-1.5">
                          {[
                            { label: '+1小时', h: 1 },
                            { label: '+3小时', h: 3 },
                            { label: '+6小时', h: 6 },
                            { label: '+12小时', h: 12 },
                            { label: '+1天', h: 24 },
                            { label: '+3天', h: 72 },
                            { label: '+7天', h: 168 },
                          ].map((preset) => (
                            <Button
                              key={preset.h}
                              size="sm"
                              variant="flat"
                              className="h-7 min-w-0 px-2.5 text-xs"
                              onPress={() => applyPauseQuickHours(preset.h)}
                            >
                              {preset.label}
                            </Button>
                          ))}
                        </div>

                        {/* 精准日期 + 时 + 分（北京时间 UTC+8） */}
                        <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                          <div className="sm:col-span-2">
                            <label className="block text-xs text-default-600 mb-1">日期（年-月-日）</label>
                            <input
                              type="date"
                              value={pauseDate}
                              onChange={(e) => setPauseDate(e.target.value)}
                              className="fz-native-input w-full h-10 px-3 text-sm font-mono text-foreground outline-none"
                            />
                          </div>
                          <div>
                            <label className="block text-xs text-default-600 mb-1">小时（00–23）</label>
                            <select
                              value={pauseHour}
                              onChange={(e) => setPauseHour(e.target.value)}
                              className="fz-native-input w-full h-10 px-2.5 text-sm font-mono text-foreground outline-none"
                            >
                              {Array.from({ length: 24 }, (_, i) => pad2(i)).map((hh) => (
                                <option key={hh} value={hh} className="bg-content1 text-foreground">
                                  {hh} 时
                                </option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label className="block text-xs text-default-600 mb-1">分钟（00–59）</label>
                            <select
                              value={pauseMinute}
                              onChange={(e) => setPauseMinute(e.target.value)}
                              className="fz-native-input w-full h-10 px-2.5 text-sm font-mono text-foreground outline-none"
                            >
                              {Array.from({ length: 60 }, (_, i) => pad2(i)).map((mm) => (
                                <option key={mm} value={mm} className="bg-content1 text-foreground">
                                  {mm} 分
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>

                        {previewText && (
                          <div className="px-3 py-2 rounded-lg bg-warning-50 dark:bg-warning-500/15 border border-warning-200 dark:border-warning-500/30 text-xs text-warning-700 dark:text-warning-300">
                            将于 <strong>{previewText}（北京时间）</strong> 自动恢复服务
                          </div>
                        )}
                      </div>
                    ) : pauseMode === 'permanent' ? (
                      <div className="px-3 py-2.5 rounded-lg bg-danger-50 dark:bg-danger-500/15 border border-danger-200 dark:border-danger-500/30 text-xs text-danger-700 dark:text-danger-300 leading-relaxed">
                        将<strong>永久暂停</strong>该节点，不会自动恢复，直到你手动点击「恢复」按钮。
                      </div>
                    ) : (
                      <div className="space-y-3.5">
                        {/* 开关行 */}
                        <div className="fz-cell px-3 py-2.5 flex items-center justify-between gap-3">
                          <div className="min-w-0">
                            <div className="text-sm font-semibold text-foreground">
                              启用周期流量自动暂停
                            </div>
                            <div className="text-xs text-default-500 mt-0.5">
                              周期内达量自动暂停，下周期按北京时间自动重置并恢复
                            </div>
                          </div>
                          <Switch
                            size="sm"
                            isSelected={tpEnabled}
                            onValueChange={setTpEnabled}
                          />
                        </div>

                        {tpEnabled && (
                          <>
                            {/* 周期类型 */}
                            <div className="space-y-1.5">
                              <div className="text-xs font-medium text-default-600">统计周期（北京时间）</div>
                              <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                                {(
                                  [
                                    { key: 'natural_month', label: '自然月' },
                                    { key: 'monthly_day', label: '每月指定日' },
                                    { key: 'weekly', label: '自然周' },
                                    { key: 'custom_days', label: '自定义天数' },
                                  ] as const
                                ).map((opt) => (
                                  <Button
                                    key={opt.key}
                                    size="sm"
                                    variant={tpCycleType === opt.key ? 'solid' : 'flat'}
                                    color={tpCycleType === opt.key ? 'primary' : 'default'}
                                    className="h-8 text-xs"
                                    onPress={() => setTpCycleType(opt.key)}
                                  >
                                    {opt.label}
                                  </Button>
                                ))}
                              </div>
                            </div>

                            {/* 条件周期配置 */}
                            {tpCycleType === 'monthly_day' && (
                              <div>
                                <div className="h-5 mb-1 flex items-center justify-between">
                                  <span className="text-xs font-medium text-default-600">每月账单日</span>
                                  <span className="text-[11px] text-default-400">小月无该日自动按月末</span>
                                </div>
                                <select
                                  value={tpResetDay}
                                  onChange={(e) => setTpResetDay(Number(e.target.value))}
                                  className="fz-native-input w-full h-10 px-3 text-sm font-mono text-foreground outline-none"
                                >
                                  {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                                    <option key={d} value={d} className="bg-content1 text-foreground">
                                      每月 {d} 号起至下月 {d} 号
                                    </option>
                                  ))}
                                </select>
                              </div>
                            )}

                            {tpCycleType === 'custom_days' && (
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                <div>
                                  <div className="h-5 mb-1 flex items-center">
                                    <span className="text-xs font-medium text-default-600">周期天数</span>
                                  </div>
                                  <NumberInput
                                    aria-label="自定义周期天数"
                                    value={tpCycleDays}
                                    onValueChange={setTpCycleDays}
                                    min={1}
                                    max={365}
                                    size="md"
                                    variant="bordered"
                                    classNames={{
                                      inputWrapper: 'h-10 min-h-10 shadow-none',
                                      input: 'text-sm font-mono',
                                    }}
                                    endContent={<span className="text-default-400 text-xs">天</span>}
                                  />
                                </div>
                                <div>
                                  <div className="h-5 mb-1 flex items-center">
                                    <span className="text-xs font-medium text-default-600">
                                      起始日期（北京时间）
                                    </span>
                                  </div>
                                  <input
                                    type="date"
                                    value={tpAnchorDate}
                                    onChange={(e) => setTpAnchorDate(e.target.value)}
                                    className="fz-native-input w-full h-10 px-3 text-sm font-mono text-foreground outline-none"
                                  />
                                </div>
                              </div>
                            )}

                            {/* 统计方式 + 重置恢复时刻（北京时间） */}
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <div>
                                <div className="h-5 mb-1 flex items-center">
                                  <span className="text-xs font-medium text-default-600">统计方向</span>
                                </div>
                                <select
                                  value={tpCountMode}
                                  onChange={(e) =>
                                    setTpCountMode(e.target.value as TrafficPauseCountMode)
                                  }
                                  className="fz-native-input w-full h-10 px-3 text-sm text-foreground outline-none"
                                >
                                  <option value="both" className="bg-content1 text-foreground">
                                    上下行合计
                                  </option>
                                  <option value="up" className="bg-content1 text-foreground">
                                    仅上行（出站）
                                  </option>
                                  <option value="down" className="bg-content1 text-foreground">
                                    仅下行（入站）
                                  </option>
                                </select>
                              </div>

                              <div>
                                <div className="h-5 mb-1 flex items-center">
                                  <span className="text-xs font-medium text-default-600">
                                    重置并恢复时刻（北京时间）
                                  </span>
                                </div>
                                <div className="fz-native-input h-10 px-2.5 flex items-center justify-between gap-1">
                                  <select
                                    value={tpResetHour}
                                    onChange={(e) => setTpResetHour(e.target.value)}
                                    className="flex-1 bg-transparent text-sm font-mono text-foreground outline-none cursor-pointer"
                                    aria-label="重置北京时间小时"
                                  >
                                    {Array.from({ length: 24 }, (_, i) => pad2(i)).map((hh) => (
                                      <option key={hh} value={hh} className="bg-content1 text-foreground">
                                        {hh} 时
                                      </option>
                                    ))}
                                  </select>
                                  <span className="text-default-400 text-xs select-none">:</span>
                                  <select
                                    value={tpResetMinute}
                                    onChange={(e) => setTpResetMinute(e.target.value)}
                                    className="flex-1 bg-transparent text-sm font-mono text-foreground outline-none cursor-pointer"
                                    aria-label="重置北京时间分钟"
                                  >
                                    {Array.from({ length: 60 }, (_, i) => pad2(i)).map((mm) => (
                                      <option key={mm} value={mm} className="bg-content1 text-foreground">
                                        {mm} 分
                                      </option>
                                    ))}
                                  </select>
                                </div>
                              </div>
                            </div>

                            {/* 流量上限 + 本周期已用校准 */}
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <div>
                                <div className="h-5 mb-1 flex items-center">
                                  <span className="text-xs font-medium text-default-600">
                                    周期流量上限
                                  </span>
                                </div>
                                <NumberInput
                                  aria-label="周期流量上限 GB"
                                  value={tpLimitGb}
                                  onValueChange={setTpLimitGb}
                                  min={1}
                                  max={1_000_000}
                                  decimal
                                  size="md"
                                  variant="bordered"
                                  classNames={{
                                    inputWrapper: 'h-10 min-h-10 shadow-none',
                                    input: 'text-sm font-mono',
                                  }}
                                  endContent={<span className="text-default-400 text-xs">GB</span>}
                                />
                              </div>

                              <div>
                                <div className="h-5 mb-1 flex items-center justify-between gap-2">
                                  <span className="text-xs font-medium text-default-600">
                                    已用校准偏移（与已统计合并）
                                  </span>
                                  {existingTrackedBytes > 0 && (
                                    <button
                                      type="button"
                                      onClick={() => setTpResetCounter((v) => !v)}
                                      className="text-[11px] text-primary hover:underline"
                                    >
                                      {tpResetCounter ? '已标记清零' : '清零已统计'}
                                    </button>
                                  )}
                                </div>
                                <NumberInput
                                  aria-label="本周期已用偏移 GB"
                                  value={tpUsedOffsetGb}
                                  onValueChange={setTpUsedOffsetGb}
                                  min={0}
                                  max={1_000_000}
                                  decimal
                                  size="md"
                                  variant="bordered"
                                  classNames={{
                                    inputWrapper: 'h-10 min-h-10 shadow-none',
                                    input: 'text-sm font-mono',
                                  }}
                                  endContent={<span className="text-default-400 text-xs">GB</span>}
                                />
                              </div>
                            </div>

                            {/* 实时周期预览 */}
                            <div className="fz-cell px-3 py-2.5 space-y-1 text-xs">
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <span className="text-default-500">当前周期（北京时间）</span>
                                <span className="font-mono text-foreground">
                                  {formatChinaDateTime(tpCycleWin.cycleStartMs)} →{' '}
                                  {formatChinaDateTime(tpCycleWin.cycleEndMs)}
                                </span>
                              </div>
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <span className="text-default-500">本周期合并用量 / 上限</span>
                                <span className="font-mono font-semibold text-foreground">
                                  {formatTraffic(previewUsedBytes)} / {isValidNumber(tpLimitGb, 1) ? tpLimitGb : '-'} GB
                                </span>
                              </div>
                              {existingTrackedBytes > 0 && (
                                <div className="flex items-center justify-between gap-2 flex-wrap text-[11px] text-default-400">
                                  <span>已自动保留历史已统计流量（修改日期/限额不清零）</span>
                                  <span className="font-mono">{formatTraffic(existingTrackedBytes)}</span>
                                </div>
                              )}
                              <p className="text-[11px] text-default-400 pt-0.5">
                                达到上限后将自动暂停本节点，并于{' '}
                                <strong className="text-foreground">
                                  {formatChinaDateTime(tpCycleWin.cycleEndMs)}（北京时间）
                                </strong>{' '}
                                自动重置流量并恢复。
                              </p>
                            </div>
                          </>
                        )}
                      </div>
                    )}

                    <div className="text-xs text-default-500 leading-relaxed bg-default-50 dark:bg-default-100/50 rounded-lg p-3 border border-divider">
                      暂停仅在面板侧调度：会自动将该节点从隧道的轮询/主备/随机路由中摘除（若整段节点均已暂停，则同步暂停入口转发）；被暂停的节点本身保持正常状态不做改动，关机或离线也可操作，恢复时流量即刻重新接入。
                    </div>
                  </ModalBody>
                  <ModalFooter>
                    <Button variant="light" onPress={onClose}>
                      取消
                    </Button>
                    {pauseMode === 'traffic' ? (
                      <Button
                        color="primary"
                        onPress={confirmSaveTrafficPause}
                        isLoading={pauseSubmitting}
                        isDisabled={
                          tpEnabled &&
                          (!isValidNumber(tpLimitGb, 1, 1_000_000) ||
                            !isValidNumber(tpUsedOffsetGb, 0, 1_000_000) ||
                            (tpCycleType === 'custom_days' && !isValidNumber(tpCycleDays, 1, 365)))
                        }
                      >
                        {pauseSubmitting
                          ? '保存中...'
                          : tpEnabled
                            ? '保存流量规则'
                            : '关闭流量暂停'}
                      </Button>
                    ) : (
                      <Button
                        color={pauseMode === 'permanent' ? 'danger' : 'warning'}
                        onPress={confirmPauseNode}
                        isLoading={pauseSubmitting}
                      >
                        {pauseSubmitting ? '暂停中...' : '确认暂停'}
                      </Button>
                    )}
                  </ModalFooter>
                </>
              );
            }}
          </ModalContent>
        </Modal>

        {/* 安装命令模态框 */}
        <Modal 
          isOpen={installCommandModal} 
          onClose={() => setInstallCommandModal(false)}
          size="2xl"
        scrollBehavior="outside"
        backdrop="blur"
        placement="center"
        >
          <ModalContent>
            <ModalHeader>安装命令 - {currentNodeName}</ModalHeader>
            <ModalBody>
              <div className="space-y-4">
                <p className="text-sm text-default-600">
                  请复制以下安装命令到服务器上执行：
                </p>
                <div className="relative">
                  <Textarea
                    value={installCommand}
                    readOnly
                    variant="bordered"
                    minRows={6}
                    maxRows={10}
                    className="font-mono text-sm"
                    classNames={{
                      input: "font-mono text-sm"
                    }}
                  />
                  <Button
                    size="sm"
                    color="primary"
                    variant="flat"
                    className="absolute top-2 right-2"
                    onPress={handleManualCopy}
                  >
                    复制
                  </Button>
                </div>
                <div className="text-xs text-default-500">
                  💡 提示：如果复制按钮失效，请手动选择上方文本进行复制
                </div>
              </div>
            </ModalBody>
            <ModalFooter>
              <Button
                variant="flat"
                onPress={() => setInstallCommandModal(false)}
              >
                关闭
              </Button>
            </ModalFooter>
          </ModalContent>
        </Modal>
      </div>
    
  );
} 
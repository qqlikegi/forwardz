import { useState, useEffect, useMemo } from "react";
import { Card, CardBody, CardHeader } from "@heroui/card";
import { Button } from "@heroui/button";
import { Input, Textarea } from "@heroui/input";
import { NumberInput, isValidNumber } from "@/components/number-input";
import { Select, SelectItem } from "@heroui/select";
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter } from "@heroui/modal";
import { Chip } from "@heroui/chip";
import { Spinner } from "@heroui/spinner";
import { Divider } from "@heroui/divider";
import { Alert } from "@heroui/alert";
import { Switch } from "@heroui/switch";
import toast from 'react-hot-toast';


import { 
  createTunnel, 
  getTunnelList,
  userTunnel,
  updateTunnel, 
  deleteTunnel,
  getNodeList,
  diagnoseTunnel,
  getTunnelLatencyHistory,
  probeTunnelLatencyNow,
  getDnsConfig,
  switchTunnelDns,
  type CfZoneItem,
  type TunnelDnsPolicy
} from "@/api";
import {
  TunnelLatencyBar,
  TunnelLatencySummary,
  latencyColorClass,
  lossColorClass,
} from "@/components/tunnel-latency-bar";
import { JwtUtil } from "@/utils/jwt";

interface ChainTunnel {
  nodeId: number;
  protocol?: string; // 'anytls' | 'tls' | 'wss' | 'tcp' | 'mtls' | 'mwss' | 'mtcp' - 转发链协议
  strategy?: string; // 'fifo' | 'round' | 'rand' - 仅转发链需要
  chainType?: number; // 1: 入口, 2: 转发链, 3: 出口
  inx?: number; // 转发链序号
}

interface Tunnel {
  id: number;
  name: string;
  type: number; // 1: 端口转发, 2: 隧道转发
  inNodeId: ChainTunnel[]; // 入口节点列表
  outNodeId?: ChainTunnel[]; // 出口节点列表
  chainNodes?: ChainTunnel[][]; // 转发链节点列表，二维数组
  inIp: string;
  outIp?: string;
  protocol?: string;
  flow: number; // 1: 单向, 2: 双向
  trafficRatio: number;
  status: number;
  createdTime: string;
  dnsPolicy?: TunnelDnsPolicy | null;
}

interface DnsPolicyForm {
  enabled: boolean;
  domain: string;
  preferredNodeId: number;
  peakBandwidthMbps: number;
  peakDurationSec: number;
  trafficLimitMb: number;
  cooldownMin: number;
  deferOnLargeDownload: boolean;
  syncInIp: boolean;
}

const defaultDnsPolicyForm = (): DnsPolicyForm => ({
  enabled: false,
  domain: '',
  preferredNodeId: 0,
  peakBandwidthMbps: 100,
  peakDurationSec: 30,
  trafficLimitMb: 0,
  cooldownMin: 3,
  deferOnLargeDownload: true,
  syncInIp: true,
});

interface Node {
  id: number;
  name: string;
  serverIp?: string;
  status: number; // 1: 在线, 0: 离线
  paused?: boolean; // 是否已暂停
  pausedUntil?: number | null;
}

interface TunnelForm {
  id?: number;
  name: string;
  type: number;
  inNodeId: ChainTunnel[];
  outNodeId?: ChainTunnel[];
  chainNodes?: ChainTunnel[][]; // 转发链节点列表，二维数组，外层是跳数，内层是该跳的节点
  flow: number;
  trafficRatio: number;
  inIp: string; // 入口IP
  status: number;
  dnsPolicy: DnsPolicyForm;
}

interface DiagnosisResult {
  tunnelName: string;
  tunnelType: string;
  timestamp: number;
  results: Array<{
    success: boolean;
    paused?: boolean;
    description: string;
    nodeName: string;
    nodeId: string;
    sourceIp?: string;
    targetIp: string;
    targetPort?: number;
    message?: string;
    averageTime?: number;
    packetLoss?: number;
    fromChainType?: number; // 1: 入口, 2: 链, 3: 出口
    fromInx?: number;
    toChainType?: number;
    toInx?: number;
  }>;
}

export default function TunnelPage() {
  const isAdmin = (() => {
    const roleFromToken = JwtUtil.getRoleIdFromToken();
    if (roleFromToken !== null) return roleFromToken === 0;
    if (localStorage.getItem('admin') !== null) return localStorage.getItem('admin') === 'true';
    return parseInt(localStorage.getItem('role_id') || '1', 10) === 0;
  })();

  const [loading, setLoading] = useState(true);
  const [tunnels, setTunnels] = useState<Tunnel[]>([]);
  const [nodes, setNodes] = useState<Node[]>([]);
  const [latencyMap, setLatencyMap] = useState<Record<string, TunnelLatencySummary>>({});
  const [probingIds, setProbingIds] = useState<Set<number>>(new Set());
  const [cfZones, setCfZones] = useState<CfZoneItem[]>([]);
  const [cfConfigured, setCfConfigured] = useState(false);
  const [switchingDnsIds, setSwitchingDnsIds] = useState<Set<number>>(new Set());
  const [nowTick, setNowTick] = useState(() => Date.now());
  
  // 模态框状态
  const [modalOpen, setModalOpen] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [diagnosisModalOpen, setDiagnosisModalOpen] = useState(false);
  const [isEdit, setIsEdit] = useState(false);
  // 编辑前隧道里已有的节点：这些节点离线时也允许保存（上线后自动同步），新加入的节点必须在线
  const [originalNodeIds, setOriginalNodeIds] = useState<number[]>([]);
  const [originalDnsDomain, setOriginalDnsDomain] = useState('');
  const [submitLoading, setSubmitLoading] = useState(false);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [diagnosisLoading, setDiagnosisLoading] = useState(false);
  const [tunnelToDelete, setTunnelToDelete] = useState<Tunnel | null>(null);
  const [currentDiagnosisTunnel, setCurrentDiagnosisTunnel] = useState<Tunnel | null>(null);
  const [diagnosisResult, setDiagnosisResult] = useState<DiagnosisResult | null>(null);

  // 类型筛选
  const [typeFilter, setTypeFilter] = useState<'all' | 'tunnel' | 'port' | 'paused'>('all');
  
  // 表单状态
  const [form, setForm] = useState<TunnelForm>({
    name: '',
    type: 1,
    inNodeId: [],
    outNodeId: [],
    chainNodes: [],
    flow: 1,
    trafficRatio: 1.0,
    inIp: '',
    status: 1,
    dnsPolicy: defaultDnsPolicyForm()
  });
  
  // 表单验证错误
  const [errors, setErrors] = useState<{[key: string]: string}>({});

  useEffect(() => {
    loadData();
  }, []);

  // 有入口处于冷却或 DNS TTL 传播排空倒计时时每秒刷新一次显示，倒计时结束后自动停止
  useEffect(() => {
    const hasActiveTimer = tunnels.some((t) => {
      const dp = t.dnsPolicy;
      if (!dp) return false;
      const now = Date.now();
      if ((dp.propagationUntil ?? 0) > now) return true;
      const cool = dp.cooldownUntil;
      return Boolean(cool && Object.values(cool).some((until) => until > now));
    });
    if (!hasActiveTimer) return;
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [tunnels]);

  // 加载所有数据
  const loadData = async () => {
    setLoading(true);
    try {
      const [tunnelsRes, nodesRes, latencyRes, dnsCfgRes] = await Promise.all([
        isAdmin ? getTunnelList() : userTunnel(),
        isAdmin ? getNodeList() : Promise.resolve({ code: 0, data: [], msg: '' }),
        getTunnelLatencyHistory(24).catch(() => ({ code: -1, data: null })),
        isAdmin ? getDnsConfig().catch(() => ({ code: -1, data: null })) : Promise.resolve({ code: -1, data: null })
      ]);
      
      if (tunnelsRes.code === 0) {
        setTunnels(tunnelsRes.data || []);
      } else {
        toast.error(tunnelsRes.msg || '获取隧道列表失败');
      }
      
      if (isAdmin) {
        if (nodesRes.code === 0) {
          setNodes(nodesRes.data || []);
        } else {
          console.warn('获取节点列表失败:', nodesRes.msg);
        }
        if (dnsCfgRes && dnsCfgRes.code === 0 && dnsCfgRes.data) {
          setCfZones(Array.isArray(dnsCfgRes.data.zones) ? dnsCfgRes.data.zones : []);
          setCfConfigured(Boolean(dnsCfgRes.data.hasApiKey));
        }
      }

      if (latencyRes && latencyRes.code === 0 && latencyRes.data) {
        setLatencyMap(latencyRes.data as Record<string, TunnelLatencySummary>);
      }
    } catch (error) {
      console.error('加载数据失败:', error);
      toast.error('加载数据失败');
    } finally {
      setLoading(false);
    }
  };

  // 表单验证
  const validateForm = (): boolean => {
    const newErrors: {[key: string]: string} = {};
    
    if (!form.name.trim()) {
      newErrors.name = '请输入隧道名称';
    } else if (form.name.length < 2 || form.name.length > 50) {
      newErrors.name = '隧道名称长度应在2-50个字符之间';
    }
    
    if (!form.inNodeId || form.inNodeId.length === 0) {
      newErrors.inNodeId = '请至少选择一个入口节点';
    } else {
      // 验证所有新选择的节点都在线且未暂停
      const unavailableNodes = form.inNodeId.filter(item => {
        const node = nodes.find(n => n.id === item.nodeId);
        return node && (node.status !== 1 || !!node.paused) && !(isEdit && originalNodeIds.includes(item.nodeId));
      });
      if (unavailableNodes.length > 0) {
        newErrors.inNodeId = isEdit ? '新加入的入口节点必须在线且未暂停' : '所有入口节点必须在线且未暂停';
      }
    }
    
    if (Number.isNaN(form.trafficRatio) || form.trafficRatio < 0.0 || form.trafficRatio > 100.0) {
      newErrors.trafficRatio = '流量倍率必须在0.0-100.0之间';
    }
    
    // 隧道转发时的验证
    if (form.type === 2) {
      if (!form.outNodeId || form.outNodeId.length === 0) {
        newErrors.outNodeId = '请至少选择一个出口节点';
      } else {
        // 验证所有新选择的节点都在线且未暂停
        const unavailableNodes = form.outNodeId.filter(item => {
          const node = nodes.find(n => n.id === item.nodeId);
          return node && (node.status !== 1 || !!node.paused) && !(isEdit && originalNodeIds.includes(item.nodeId));
        });
        if (unavailableNodes.length > 0) {
          newErrors.outNodeId = isEdit ? '新加入的出口节点必须在线且未暂停' : '所有出口节点必须在线且未暂停';
        }
        
        // 检查是否有重复节点
        const inNodeIds = form.inNodeId.map(item => item.nodeId);
        const outNodeIds = form.outNodeId.map(item => item.nodeId);
        const overlap = inNodeIds.filter(id => outNodeIds.includes(id));
        if (overlap.length > 0) {
          newErrors.outNodeId = '隧道转发模式下，入口和出口不能有相同节点';
        }
      }
    }
    
    if (form.dnsPolicy.enabled) {
      const dom = form.dnsPolicy.domain.trim().toLowerCase().replace(/\.+$/, '');
      if (!dom) {
        newErrors.dnsDomain = '请输入策略域名（例如 entry.example.com）';
      } else if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(dom)) {
        newErrors.dnsDomain = '域名格式无效，请输入完整域名（如 hk.example.com）';
      }
      if (!isValidNumber(form.dnsPolicy.peakBandwidthMbps, 0, 100000)) {
        newErrors.dnsPeakBw = '峰值带宽需 ≥ 0';
      }
      if (!isValidNumber(form.dnsPolicy.peakDurationSec, 5, 3600)) {
        newErrors.dnsPeakDur = '持续时长需在 5-3600 秒之间';
      }
      if (!isValidNumber(form.dnsPolicy.trafficLimitMb, 0, 10000000)) {
        newErrors.dnsTraffic = '累计流量阈值需 ≥ 0';
      }
      if (!isValidNumber(form.dnsPolicy.cooldownMin, 0, 1440)) {
        newErrors.dnsCooldown = '冷却时间需在 0-1440 分钟之间';
      }
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  // 新增隧道
  const handleAdd = () => {
    setIsEdit(false);
    setOriginalNodeIds([]);
    setOriginalDnsDomain('');
    setForm({
      name: '',
      type: 1,
      inNodeId: [],
      outNodeId: [],
      chainNodes: [],
      flow: 1,
      trafficRatio: 1.0,
      inIp: '',
      status: 1,
      dnsPolicy: defaultDnsPolicyForm()
    });
    setErrors({});
    setModalOpen(true);
  };

  // 编辑隧道 - 所有字段都可以修改，保存后实时同步到节点
  const handleEdit = (tunnel: Tunnel) => {
    setIsEdit(true);
    setOriginalNodeIds([
      ...(tunnel.inNodeId || []).map(n => n.nodeId),
      ...(tunnel.chainNodes || []).flat().map(n => n.nodeId),
      ...(tunnel.outNodeId || []).map(n => n.nodeId),
    ]);
    
    const dp = tunnel.dnsPolicy;
    setOriginalDnsDomain(dp?.enabled && dp.domain ? dp.domain.trim().toLowerCase().replace(/\.+$/, '') : '');
    // 直接使用列表数据，getAllTunnels 已经包含完整的节点信息
    setForm({
      id: tunnel.id,
      name: tunnel.name,
      type: tunnel.type,
      inNodeId: tunnel.inNodeId || [],
      outNodeId: tunnel.outNodeId || [],
      chainNodes: tunnel.chainNodes || [],
      flow: tunnel.flow,
      trafficRatio: tunnel.trafficRatio,
      inIp: tunnel.inIp ? tunnel.inIp.split(',').map(ip => ip.trim()).join('\n') : '',
      status: tunnel.status,
      dnsPolicy: dp && dp.enabled
        ? {
            enabled: true,
            domain: dp.domain || '',
            preferredNodeId: dp.activeNodeId || 0,
            peakBandwidthMbps: dp.peakBandwidthMbps ?? 0,
            peakDurationSec: dp.peakDurationSec ?? 30,
            trafficLimitMb: dp.trafficLimitMb ?? 0,
            cooldownMin: Math.round(((dp.cooldownSec ?? 180) / 60) * 10) / 10,
            deferOnLargeDownload: dp.deferOnLargeDownload !== false,
            syncInIp: dp.syncInIp !== false,
          }
        : defaultDnsPolicyForm()
    });
    setErrors({});
    setModalOpen(true);
  };

  // 删除隧道
  const handleDelete = (tunnel: Tunnel) => {
    setTunnelToDelete(tunnel);
    setDeleteModalOpen(true);
  };

  const confirmDelete = async () => {
    if (!tunnelToDelete) return;
    
    setDeleteLoading(true);
    try {
      const response = await deleteTunnel(tunnelToDelete.id);
      if (response.code === 0) {
        toast.success('删除成功');
        setDeleteModalOpen(false);
        setTunnelToDelete(null);
        loadData();
      } else {
        toast.error(response.msg || '删除失败');
      }
    } catch (error) {
      console.error('删除失败:', error);
      toast.error('删除失败');
    } finally {
      setDeleteLoading(false);
    }
  };

  // 隧道类型改变时的处理
  const handleTypeChange = (type: number) => {
    setForm(prev => ({
      ...prev,
      type,
      outNodeId: type === 1 ? [] : prev.outNodeId,
      chainNodes: type === 1 ? [] : prev.chainNodes
    }));
  };

  // 删除转发链中的某一跳（删除整个分组）
  const removeChainNode = (groupIndex: number) => {
    setForm(prev => ({
      ...prev,
      chainNodes: (prev.chainNodes || []).filter((_, index) => index !== groupIndex)
    }));
  };

  // 添加节点到指定的转发链跳数
  const addNodeToChain = (groupIndex: number, nodeId: number) => {
    setForm(prev => {
      const chainNodes = [...(prev.chainNodes || [])];
      const group = chainNodes[groupIndex] || [];
      
      // 获取当前组的策略和协议
      const strategy = group.length > 0 ? group[0].strategy : 'round';
      const protocol = group.length > 0 ? group[0].protocol : 'tls';
      
      // 添加节点到该组
      chainNodes[groupIndex] = [
        ...group,
        { nodeId, chainType: 2, protocol, strategy }
      ];
      
      return { ...prev, chainNodes };
    });
  };

  // 从某一跳删除指定节点
  const removeNodeFromChain = (groupIndex: number, nodeId: number) => {
    setForm(prev => {
      const chainNodes = [...(prev.chainNodes || [])];
      chainNodes[groupIndex] = (chainNodes[groupIndex] || []).filter(node => node.nodeId !== nodeId);
      return { ...prev, chainNodes };
    });
  };

  // 更新某一跳的所有节点的协议
  const updateChainProtocol = (groupIndex: number, protocol: string) => {
    setForm(prev => {
      const chainNodes = [...(prev.chainNodes || [])];
      chainNodes[groupIndex] = (chainNodes[groupIndex] || []).map(node => ({ ...node, protocol }));
      return { ...prev, chainNodes };
    });
  };

  // 更新某一跳的所有节点的策略
  const updateChainStrategy = (groupIndex: number, strategy: string) => {
    setForm(prev => {
      const chainNodes = [...(prev.chainNodes || [])];
      chainNodes[groupIndex] = (chainNodes[groupIndex] || []).map(node => ({ ...node, strategy }));
      return { ...prev, chainNodes };
    });
  };

  // 主备模式：将某一跳的指定节点设为默认主节点（置顶到第 0 位）
  const promoteChainNodePrimary = (groupIndex: number, nodeId: number) => {
    setForm(prev => {
      const chainNodes = [...(prev.chainNodes || [])];
      const group = (chainNodes[groupIndex] || []).filter(n => n.nodeId !== -1);
      const target = group.find(n => n.nodeId === nodeId);
      if (!target) return prev;
      chainNodes[groupIndex] = [target, ...group.filter(n => n.nodeId !== nodeId)];
      return { ...prev, chainNodes };
    });
  };

  // 主备模式：将出口中的指定节点设为默认主节点（置顶到第 0 位）
  const promoteOutNodePrimary = (nodeId: number) => {
    setForm(prev => {
      const real = (prev.outNodeId || []).filter(n => n.nodeId !== -1);
      const target = real.find(n => n.nodeId === nodeId);
      if (!target) return prev;
      return { ...prev, outNodeId: [target, ...real.filter(n => n.nodeId !== nodeId)] };
    });
  };

  // 离线或已暂停节点不可新选；编辑时隧道里原有的节点仍可保留或移除
  const offlineDisabledKeys = nodes
    .filter(node => (node.status !== 1 || !!node.paused) && !(isEdit && originalNodeIds.includes(node.id)))
    .map(node => node.id.toString());

  // 获取所有转发链中已选择的节点ID列表
  const getSelectedChainNodeIds = (): number[] => {
    return (form.chainNodes || []).flatMap(group => group.map(node => node.nodeId));
  };

  // 获取转发链分组（已经是二维数组）
  const getChainGroups = (): ChainTunnel[][] => {
    return form.chainNodes || [];
  };

  // 关闭策略 DNS 或关闭自动同步入口 IP 时，若当前入口 IP 仍是策略域名，则自动回填当前所选入口节点 IP
  const restoreInIpFromEntrance = (prev: TunnelForm): string => {
    const curNorm = prev.inIp.trim().toLowerCase().replace(/\.+$/, '');
    const policyNorm = prev.dnsPolicy.domain.trim().toLowerCase().replace(/\.+$/, '');
    const matchesDns = Boolean(curNorm && (curNorm === originalDnsDomain || (policyNorm && curNorm === policyNorm)));
    if (!matchesDns) return prev.inIp;
    const ips = prev.inNodeId
      .map((ct) => nodes.find((n) => n.id === ct.nodeId)?.serverIp?.trim() || '')
      .filter(Boolean);
    return ips.join('\n');
  };

  // 提交表单
  const handleSubmit = async () => {
    if (!validateForm()) return;
    
    setSubmitLoading(true);
    try {
      // 过滤掉占位节点（nodeId === -1 的节点），并统一补齐同组所有节点的协议与负载策略
      const cleanedChainNodes = (form.chainNodes || [])
        .map(group => {
          const groupProtocol = group[0]?.protocol || 'tls';
          const groupStrategy = group[0]?.strategy || 'round';
          return group
            .filter(node => node.nodeId !== -1)
            .map(node => ({ ...node, protocol: node.protocol || groupProtocol, strategy: groupStrategy }));
        })
        .filter(group => group.length > 0); // 移除空组
      
      // 过滤掉出口节点中的占位节点，并统一补齐协议与负载策略
      const outProtocol = form.outNodeId?.[0]?.protocol || 'tls';
      const outStrategy = form.outNodeId?.[0]?.strategy || 'round';
      const cleanedOutNodeId = (form.outNodeId || [])
        .filter(node => node.nodeId !== -1)
        .map(node => ({ ...node, protocol: node.protocol || outProtocol, strategy: outStrategy }));
      
      // 将换行符分隔的IP转换为逗号分隔
      const inIpString = form.inIp
        .split('\n')
        .map(ip => ip.trim())
        .filter(ip => ip)
        .join(',');
      
      const data = { 
        ...form,
        inIp: inIpString,
        outNodeId: cleanedOutNodeId,
        chainNodes: cleanedChainNodes,
        dnsPolicy: {
          enabled: form.dnsPolicy.enabled,
          domain: form.dnsPolicy.domain.trim().toLowerCase().replace(/\.+$/, ''),
          preferredNodeId: form.dnsPolicy.preferredNodeId || undefined,
          peakBandwidthMbps: Number(form.dnsPolicy.peakBandwidthMbps) || 0,
          peakDurationSec: Math.max(5, Math.round(Number(form.dnsPolicy.peakDurationSec) || 30)),
          trafficLimitMb: Number(form.dnsPolicy.trafficLimitMb) || 0,
          cooldownSec: Math.max(0, Math.round((Number(form.dnsPolicy.cooldownMin) || 0) * 60)),
          deferOnLargeDownload: form.dnsPolicy.deferOnLargeDownload,
          ttl: 60,
          syncInIp: form.dnsPolicy.syncInIp,
        }
      };
      
      const response = isEdit 
        ? await updateTunnel(data)
        : await createTunnel(data);
        
      if (response.code === 0) {
        toast.success(isEdit ? '更新成功' : '创建成功');
        setModalOpen(false);
        loadData();
      } else {
        toast.error(response.msg || (isEdit ? '更新失败' : '创建失败'));
      }
    } catch (error) {
      console.error('提交失败:', error);
      toast.error('网络错误，请重试');
    } finally {
      setSubmitLoading(false);
    }
  };

  // 诊断隧道
  const handleDiagnose = async (tunnel: Tunnel) => {
    setCurrentDiagnosisTunnel(tunnel);
    setDiagnosisModalOpen(true);
    setDiagnosisLoading(true);
    setDiagnosisResult(null);

    try {
      const response = await diagnoseTunnel(tunnel.id);
      if (response.code === 0) {
        setDiagnosisResult(response.data);
        // 诊断完成后同步刷新一次 24h 延迟曲线
        getTunnelLatencyHistory(24)
          .then((lr) => {
            if (lr.code === 0 && lr.data) {
              setLatencyMap(lr.data as Record<string, TunnelLatencySummary>);
            }
          })
          .catch(() => {});
      } else {
        toast.error(response.msg || '诊断失败');
        setDiagnosisResult({
          tunnelName: tunnel.name,
          tunnelType: tunnel.type === 1 ? '端口转发' : '隧道转发',
          timestamp: Date.now(),
          results: [{
            success: false,
            description: '诊断失败',
            nodeName: '-',
            nodeId: '-',
            targetIp: '-',
            targetPort: 443,
            message: response.msg || '诊断过程中发生错误'
          }]
        });
      }
    } catch (error) {
      console.error('诊断失败:', error);
      toast.error('网络错误，请重试');
      setDiagnosisResult({
        tunnelName: tunnel.name,
        tunnelType: tunnel.type === 1 ? '端口转发' : '隧道转发',
        timestamp: Date.now(),
        results: [{
          success: false,
          description: '网络错误',
          nodeName: '-',
          nodeId: '-',
          targetIp: '-',
          targetPort: 443,
          message: '无法连接到服务器'
        }]
      });
    } finally {
      setDiagnosisLoading(false);
    }
  };


  // 立即探测单个隧道的延迟并刷新该隧道的 24h 波形
  const handleProbeTunnel = async (tunnel: Tunnel) => {
    setProbingIds((prev) => new Set(prev).add(tunnel.id));
    try {
      const res = await probeTunnelLatencyNow(tunnel.id);
      if (res.code === 0 && res.data) {
        setLatencyMap((prev) => ({
          ...prev,
          ...(res.data as Record<string, TunnelLatencySummary>),
        }));
        const s = (res.data as Record<string, TunnelLatencySummary>)[String(tunnel.id)];
        if (s?.latestLatency !== null && s?.latestLatency !== undefined) {
          toast.success(`${tunnel.name} 延迟 ${s.latestLatency}ms`);
        } else {
          toast.error(`${tunnel.name} 本次探测超时或节点离线`);
        }
      } else {
        toast.error(res.msg || "探测失败");
      }
    } catch {
      toast.error("探测失败，请稍后重试");
    } finally {
      setProbingIds((prev) => {
        const next = new Set(prev);
        next.delete(tunnel.id);
        return next;
      });
    }
  };


  // 立即手动切换隧道策略 DNS（不受冷却时间限制，支持循环切或点击指定入口）
  const handleSwitchDns = async (tunnel: Tunnel, targetNodeId?: number) => {
    if (switchingDnsIds.has(tunnel.id)) return;
    const prevNode = nodes.find((n) => n.id === tunnel.dnsPolicy?.activeNodeId);
    setSwitchingDnsIds((prev) => new Set(prev).add(tunnel.id));
    try {
      const res = await switchTunnelDns(
        targetNodeId ? { tunnelId: tunnel.id, targetNodeId } : { tunnelId: tunnel.id },
      );
      if (res.code === 0 && res.data) {
        const nextNode = nodes.find((n) => n.id === res.data.activeNodeId);
        const fromLabel = prevNode?.name ? `${prevNode.name} → ` : '';
        toast.success(
          `已切换 ${res.data.domain}：${fromLabel}${nextNode?.name || res.data.activeIp} (${res.data.activeIp})`,
        );
        setTunnels((prev) =>
          prev.map((item) =>
            item.id === tunnel.id ? { ...item, dnsPolicy: res.data } : item,
          ),
        );
      } else {
        toast.error(res.msg || '切换入口失败');
      }
    } catch {
      toast.error('网络错误，切换失败');
    } finally {
      setSwitchingDnsIds((prev) => {
        const next = new Set(prev);
        next.delete(tunnel.id);
        return next;
      });
    }
  };

  // 获取类型显示
  const getTypeDisplay = (type: number) => {
    switch (type) {
      case 1:
        return { text: '端口转发', color: 'primary' };
      case 2:
        return { text: '隧道转发', color: 'secondary' };
      default:
        return { text: '未知', color: 'default' };
    }
  };

  // 获取流量计算显示
  const getFlowDisplay = (flow: number) => {
    switch (flow) {
      case 1:
        return '单向计算';
      case 2:
        return '双向计算';
      default:
        return '未知';
    }
  };


  // 获取连接质量（对齐延迟 <80 绿 / 80-150 黄 / >150 红，丢包 <2% 绿 / 2-10% 黄 / >10% 红）
  const getQualityDisplay = (averageTime?: number, packetLoss?: number) => {
    if (averageTime === undefined || packetLoss === undefined) return null;

    if (averageTime > 150 || packetLoss > 10) return { text: '😵 很差', color: 'danger' };
    if (averageTime >= 80 || packetLoss >= 2) {
      if (averageTime <= 115 && packetLoss <= 5) return { text: '😐 一般', color: 'warning' };
      return { text: '😟 较差', color: 'warning' };
    }
    if (averageTime < 30 && packetLoss === 0) return { text: '🚀 优秀', color: 'success' };
    if (averageTime < 55 && packetLoss < 1) return { text: '✨ 很好', color: 'success' };
    return { text: '👍 良好', color: 'success' };
  };

  const tunnelStats = useMemo(() => {
    const isNodePausedLocal = (id: number) => Boolean(nodes.find((n) => n.id === id)?.paused);
    let pausedCount = 0;
    let tunnelCount = 0;
    let portCount = 0;
    for (const t of tunnels) {
      if (t.type === 2) tunnelCount += 1;
      else portCount += 1;
      if (isAdmin) {
        const ids = [
          ...(t.inNodeId || []).map((n) => n.nodeId),
          ...(t.chainNodes || []).flat().map((n) => n.nodeId),
          ...(t.outNodeId || []).map((n) => n.nodeId),
        ];
        if (ids.some(isNodePausedLocal)) pausedCount += 1;
      }
    }
    return { all: tunnels.length, tunnelCount, portCount, pausedCount };
  }, [tunnels, nodes, isAdmin]);

  const filteredTunnels = useMemo(() => {
    const isNodePausedLocal = (id: number) => Boolean(nodes.find((n) => n.id === id)?.paused);
    return tunnels.filter((t) => {
      if (typeFilter === 'tunnel' && t.type !== 2) return false;
      if (typeFilter === 'port' && t.type !== 1) return false;
      if (typeFilter === 'paused') {
        const ids = [
          ...(t.inNodeId || []).map((n) => n.nodeId),
          ...(t.chainNodes || []).flat().map((n) => n.nodeId),
          ...(t.outNodeId || []).map((n) => n.nodeId),
        ];
        if (!ids.some(isNodePausedLocal)) return false;
      }
      return true;
    });
  }, [tunnels, nodes, typeFilter]);

  const tunnelFilterTabs = useMemo(() => {
    const tabs: Array<{ key: 'all' | 'tunnel' | 'port' | 'paused'; label: string }> = [
      { key: 'all', label: `全部 ${tunnelStats.all}` },
    ];
    if (tunnelStats.tunnelCount > 0 && tunnelStats.tunnelCount < tunnelStats.all) {
      tabs.push({ key: 'tunnel', label: `隧道转发 ${tunnelStats.tunnelCount}` });
    }
    if (tunnelStats.portCount > 0 && tunnelStats.portCount < tunnelStats.all) {
      tabs.push({ key: 'port', label: `端口转发 ${tunnelStats.portCount}` });
    }
    if (isAdmin && tunnelStats.pausedCount > 0) {
      tabs.push({ key: 'paused', label: `含暂停 ${tunnelStats.pausedCount}` });
    }
    return tabs;
  }, [tunnelStats, isAdmin]);

  useEffect(() => {
    if (typeFilter !== 'all' && !tunnelFilterTabs.some((t) => t.key === typeFilter)) {
      setTypeFilter('all');
    }
  }, [typeFilter, tunnelFilterTabs]);

  const hasFilter = typeFilter !== 'all';

  if (loading) {
    return (
      
        <div className="flex items-center justify-center h-64">
          <div className="flex items-center gap-3">
            <Spinner size="sm" />
            <span className="text-default-600">正在加载...</span>
          </div>
        </div>
      
    );
  }

  return (
    <div className="px-3 lg:px-6 py-3 lg:py-4 space-y-4">
      {/* 紧凑工作栏：类型与暂停状态筛选 + 新增隧道 */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <div className="fz-segment flex-shrink-0" role="group" aria-label="隧道类型筛选">
            {tunnelFilterTabs.map((tab) => {
              const active = typeFilter === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  data-active={active}
                  aria-pressed={active}
                  className="cursor-pointer whitespace-nowrap"
                  onClick={() => setTypeFilter(tab.key)}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        </div>

        {isAdmin && (
          <Button size="sm" color="primary" onPress={handleAdd} className="flex-shrink-0">
            新增
          </Button>
        )}
      </div>

      {/* 隧道卡片网格 */}
      {tunnels.length === 0 ? (
        <Card className="fz-card">
          <CardBody className="text-center py-14">
            <div className="flex flex-col items-center gap-4">
              <div className="w-14 h-14 fz-cell flex items-center justify-center">
                <svg className="w-7 h-7 text-default-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} d="M8.111 16.404a5.5 5.5 0 017.778 0M12 20h.01m-7.08-7.071c3.904-3.905 10.236-3.905 14.141 0M1.394 9.393c5.857-5.857 15.355-5.857 21.213 0" />
                </svg>
              </div>
              <div>
                <h3 className="text-base font-semibold text-foreground">{isAdmin ? '暂无隧道配置' : '暂无可用隧道'}</h3>
                <p className="text-default-500 text-sm mt-1">
                  {isAdmin ? '将已添加的节点串接为端口转发或加密隧道' : '当前账号暂未分配可用隧道，请联系管理员分配'}
                </p>
              </div>
              {isAdmin && (
                <Button size="sm" color="primary" onPress={handleAdd}>
                  立即新增隧道
                </Button>
              )}
            </div>
          </CardBody>
        </Card>
      ) : filteredTunnels.length === 0 ? (
        <Card className="fz-card">
          <CardBody className="text-center py-12">
            <div className="flex flex-col items-center gap-3">
              <p className="text-sm font-medium text-foreground">没有符合筛选条件的隧道</p>
              <p className="text-xs text-default-500">可切换上方筛选条件</p>
              {hasFilter && (
                <Button
                  size="sm"
                  variant="flat"
                  onPress={() => {
                    setTypeFilter('all');
                  }}
                >
                  显示全部隧道
                </Button>
              )}
            </div>
          </CardBody>
        </Card>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
          {filteredTunnels.map((tunnel) => {
              const typeDisplay = getTypeDisplay(tunnel.type);
              const isNodePausedLocal = (id: number) => Boolean(nodes.find(n => n.id === id)?.paused);
              const tunnelNodeIds = Array.from(new Set([
                ...(tunnel.inNodeId || []).map(n => n.nodeId),
                ...(tunnel.chainNodes || []).flat().map(n => n.nodeId),
                ...(tunnel.outNodeId || []).map(n => n.nodeId),
              ]));
              const pausedNodeCount = isAdmin
                ? tunnelNodeIds.filter(isNodePausedLocal).length
                : 0;
              const tunnelStages = tunnel.type === 2
                ? [
                    tunnel.inNodeId || [],
                    ...(tunnel.chainNodes || []),
                    tunnel.outNodeId || [],
                  ].filter(s => s.length > 0)
                : [tunnel.inNodeId || []].filter(s => s.length > 0);
              const tunnelFullyPaused = isAdmin && tunnelStages.some(
                stage => stage.length > 0 && stage.every(ct => isNodePausedLocal(ct.nodeId)),
              );
              
              return (
                <Card key={tunnel.id} className="fz-card">
                  <CardHeader className="px-3 pt-3 pb-2">
                    <div className="fz-cell w-full px-3 py-2.5 flex flex-col items-center justify-center text-center gap-1.5">
                      <h3 className="font-semibold text-foreground truncate text-sm w-full" title={tunnel.name}>
                        {tunnel.name}
                      </h3>
                      <div className="flex items-center justify-center gap-1.5 flex-wrap">
                        <Chip
                          color={typeDisplay.color as any}
                          variant="flat"
                          size="sm"
                          className="text-xs"
                        >
                          {typeDisplay.text}
                        </Chip>
                        {tunnelFullyPaused ? (
                          <Chip
                            color="warning"
                            variant="flat"
                            size="sm"
                            className="text-xs"
                          >
                            已暂停
                          </Chip>
                        ) : pausedNodeCount > 0 ? (
                          <Chip
                            color="warning"
                            variant="flat"
                            size="sm"
                            className="text-xs"
                          >
                            {pausedNodeCount} 节点已暂停
                          </Chip>
                        ) : null}
                      </div>
                    </div>
                  </CardHeader>
                  
                  <CardBody className="px-3 pt-1 pb-3">
                    <div className="space-y-2.5">
                      {/* 拓扑结构（中性信息格，避免与状态/告警色冲突） */}
                      {isAdmin && (
                        <div>
                          <div className="flex items-center justify-center gap-1.5 text-xs">
                            <div className="fz-cell inline-flex items-center justify-center gap-1 px-2.5 py-1 whitespace-nowrap flex-shrink-0 leading-none">
                              <span className="font-semibold text-foreground leading-none tabular-nums">
                                {tunnel.inNodeId?.length || 0} 入口
                              </span>
                            </div>

                            <svg className="w-3.5 h-3.5 shrink-0 text-default-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                            </svg>

                            <div className="fz-cell inline-flex items-center justify-center gap-1 px-2.5 py-1 whitespace-nowrap flex-shrink-0 leading-none">
                              <span className="font-semibold text-foreground leading-none tabular-nums">
                                {tunnel.type === 2 ? (tunnel.chainNodes?.length || 0) : 0} 跳
                              </span>
                            </div>

                            <svg className="w-3.5 h-3.5 shrink-0 text-default-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                            </svg>

                            <div className="fz-cell inline-flex items-center justify-center gap-1 px-2.5 py-1 whitespace-nowrap flex-shrink-0 leading-none">
                              <span className="font-semibold text-foreground leading-none tabular-nums">
                                {tunnel.type === 2 ? (tunnel.outNodeId?.length || 0) : (tunnel.inNodeId?.length || 0)} 出口
                              </span>
                            </div>
                          </div>
                        </div>
                      )}

                      {/* 流量配置 */}
                      <div className="grid grid-cols-2 gap-2">
                        <div className="fz-cell flex flex-col items-center justify-center text-center py-2 px-1.5">
                          <div className="text-[11px] text-default-500 leading-tight">流量计算</div>
                          <div className="text-xs font-semibold text-foreground mt-1 leading-tight">
                            {getFlowDisplay(tunnel.flow)}
                          </div>
                        </div>
                        <div className="fz-cell flex flex-col items-center justify-center text-center py-2 px-1.5">
                          <div className="text-[11px] text-default-500 leading-tight">流量倍率</div>
                          <div className="text-xs font-semibold text-foreground mt-1 leading-tight tabular-nums">
                            {tunnel.trafficRatio}x
                          </div>
                        </div>
                      </div>

                      {/* 策略 DNS 实时状态块 */}
                      {tunnel.dnsPolicy?.enabled && (() => {
                        const dp = tunnel.dnsPolicy;
                        const usedMb = (dp.activeTrafficBytes || 0) / (1024 * 1024);
                        const nowMs = nowTick;

                        const fmtTrafficMb = (mb: number) => {
                          if (mb >= 1024) {
                            const gb = mb / 1024;
                            return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`;
                          }
                          if (mb === 0) return '0 MB';
                          return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1)} MB`;
                        };
                        const fmtRemain = (until: number) => {
                          const remainSec = Math.max(1, Math.ceil((until - nowMs) / 1000));
                          const m = Math.floor(remainSec / 60);
                          const s = remainSec % 60;
                          return m > 0 ? `${m}m${s}s` : `${s}s`;
                        };
                        const pctOf = (cur: number, limit: number) =>
                          limit > 0 ? Math.min(100, Math.max(0, (cur / limit) * 100)) : 0;
                        const barTone = (pct: number) =>
                          pct >= 85 ? 'bg-danger' : pct >= 60 ? 'bg-warning' : 'bg-primary';

                        const hasBw = dp.peakBandwidthMbps > 0;
                        const hasTraffic = dp.trafficLimitMb > 0;
                        const bwPct = pctOf(dp.currentBandwidthMbps, dp.peakBandwidthMbps);
                        const trafficPct = pctOf(usedMb, dp.trafficLimitMb);
                        const cooldownLabel =
                          dp.cooldownSec > 0
                            ? `冷却 ${Math.round((dp.cooldownSec / 60) * 10) / 10} 分钟`
                            : '无冷却';
                        const showReason =
                          Boolean(dp.lastSwitchReason) && !dp.lastSwitchReason.startsWith('初始化指向');
                        const entries = tunnel.inNodeId || [];
                        const isSwitching = switchingDnsIds.has(tunnel.id);

                        return (
                          <div className="fz-cell p-2.5 space-y-2 text-left">
                            {/* 顶行：状态圆点 + 域名（点击复制） + 切换入口按钮 */}
                            <div className="flex items-center justify-between gap-2 min-w-0">
                              <button
                                type="button"
                                title={`点击复制策略域名：${dp.domain}`}
                                onClick={() => {
                                  navigator.clipboard?.writeText(dp.domain);
                                  toast.success(`已复制 ${dp.domain}`);
                                }}
                                className="group flex items-center gap-1.5 min-w-0 text-left cursor-pointer"
                              >
                                <span
                                  className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
                                    dp.lastError
                                      ? 'bg-danger'
                                      : dp.pendingSwitchReason
                                        ? 'bg-warning'
                                        : 'bg-success'
                                  }`}
                                />
                                <span className="text-xs font-mono font-semibold text-foreground truncate group-hover:text-primary transition-colors">
                                  {dp.domain}
                                </span>
                              </button>

                              {isAdmin && entries.length >= 2 ? (
                                <button
                                  type="button"
                                  disabled={isSwitching}
                                  onClick={() => handleSwitchDns(tunnel)}
                                  title="手动切到下一个入口（不受冷却限制）"
                                  className="inline-flex items-center gap-1 h-6 px-2 rounded-[6px] bg-[var(--fz-surface)] border border-[var(--fz-hairline)] text-[11px] font-medium text-primary hover:border-primary/40 hover:bg-primary/5 transition-colors cursor-pointer disabled:opacity-50 flex-shrink-0 whitespace-nowrap"
                                >
                                  <svg
                                    className={`w-3 h-3 flex-shrink-0 ${isSwitching ? 'animate-spin' : ''}`}
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth={1.9}
                                    viewBox="0 0 24 24"
                                  >
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M7 16V4m0 0L3 8m4-4l4 4m6 0v12m0 0l4-4m-4 4l-4-4" />
                                  </svg>
                                  <span>{isSwitching ? '切换中' : '切入口'}</span>
                                </button>
                              ) : (
                                <span className="text-[10.5px] font-medium text-primary bg-primary/10 px-1.5 py-0.5 rounded-[5px] flex-shrink-0">
                                  策略 DNS
                                </span>
                              )}
                            </div>

                            {/* 入口节点列表：并排清晰展示当前入口与备选/冷却状态，点击备选入口可直接切换 */}
                            <div className="pt-2 border-t border-[var(--fz-hairline)] space-y-1">
                              {entries.map((ct) => {
                                const n = nodes.find((item) => item.id === ct.nodeId);
                                const isActive = ct.nodeId === dp.activeNodeId;
                                const isPropagating = (dp.propagationUntil ?? 0) > nowMs;
                                const isDraining = isPropagating && !isActive && ct.nodeId === dp.drainingNodeId;
                                const coolUntil = dp.cooldownUntil?.[String(ct.nodeId)] ?? 0;
                                const isCooling = !isActive && coolUntil > nowMs;
                                const isOffline = Boolean(n && n.status !== 1);
                                const isPausedNode = Boolean(n?.paused);
                                const ipText = isActive ? dp.activeIp : (n?.serverIp || '');
                                const canDirectSwitch =
                                  isAdmin && !isActive && !isOffline && !isPausedNode && !isSwitching;

                                return (
                                  <div
                                    key={ct.nodeId}
                                    onClick={
                                      canDirectSwitch
                                        ? () => handleSwitchDns(tunnel, ct.nodeId)
                                        : undefined
                                    }
                                    title={
                                      isActive
                                        ? `当前生效入口：${n?.name || `#${ct.nodeId}`} (${ipText})`
                                        : canDirectSwitch
                                          ? `点击直接手动切换至 ${n?.name || `#${ct.nodeId}`}（不受冷却限制）`
                                          : undefined
                                    }
                                    className={`flex items-center justify-between gap-2 px-2 py-1 rounded-[6px] border transition-colors ${
                                      isActive
                                        ? 'bg-[var(--fz-surface)] border-success/40'
                                        : canDirectSwitch
                                          ? 'bg-transparent border-[var(--fz-hairline)] hover:bg-[var(--fz-surface)] hover:border-primary/40 cursor-pointer'
                                          : 'bg-transparent border-transparent opacity-65'
                                    }`}
                                  >
                                    <div className="flex items-center gap-1.5 min-w-0">
                                      <span
                                        className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
                                          isActive
                                            ? 'bg-success'
                                            : isOffline || isPausedNode
                                              ? 'bg-default-400'
                                              : isDraining
                                                ? 'bg-primary'
                                                : isCooling
                                                  ? 'bg-warning'
                                                  : 'bg-default-300'
                                        }`}
                                      />
                                      <span
                                        className={`text-[11.5px] truncate ${
                                          isActive
                                            ? 'font-semibold text-foreground'
                                            : 'font-medium text-default-600'
                                        }`}
                                      >
                                        {n?.name || `#${ct.nodeId}`}
                                      </span>
                                      {isActive ? (
                                        <span className="text-[10px] font-medium text-success bg-success/10 px-1 py-0.5 rounded-[4px] leading-none flex-shrink-0">
                                          使用中
                                        </span>
                                      ) : isOffline ? (
                                        <span className="text-[10px] text-danger bg-danger/10 px-1 py-0.5 rounded-[4px] leading-none flex-shrink-0">
                                          离线
                                        </span>
                                      ) : isPausedNode ? (
                                        <span className="text-[10px] text-warning-700 dark:text-warning-300 bg-warning/10 px-1 py-0.5 rounded-[4px] leading-none flex-shrink-0">
                                          暂停
                                        </span>
                                      ) : isDraining ? (
                                        <span className="text-[10px] text-primary bg-primary/10 px-1 py-0.5 rounded-[4px] leading-none flex-shrink-0 tabular-nums">
                                          TTL 排空中 {fmtRemain(dp.propagationUntil!)}
                                        </span>
                                      ) : isCooling ? (
                                        <span className="text-[10px] text-warning-700 dark:text-warning-300 bg-warning/10 px-1 py-0.5 rounded-[4px] leading-none flex-shrink-0 tabular-nums">
                                          自动冷却 {fmtRemain(coolUntil)}
                                        </span>
                                      ) : null}
                                    </div>
                                    <span className="text-[11px] font-mono text-default-500 flex-shrink-0 tabular-nums">
                                      {ipText}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>

                            {/* 指标双格：峰值带宽 + 累计流量（带细腻微进度条） */}
                            {(hasBw || hasTraffic) && (
                              <div className={`grid gap-1.5 ${hasBw && hasTraffic ? 'grid-cols-2' : 'grid-cols-1'}`}>
                                {hasBw && (
                                  <div className="rounded-[6px] bg-[var(--fz-surface)] border border-[var(--fz-hairline)] px-2 py-1.5 space-y-1">
                                    <div className="flex items-center justify-between gap-1 text-[10.5px] leading-none">
                                      <span className="text-default-500">峰值带宽</span>
                                      <span className="text-default-400 tabular-nums">
                                        {hasTraffic ? `持续 ${dp.peakDurationSec}s` : `${dp.peakDurationSec}s · ${cooldownLabel}`}
                                      </span>
                                    </div>
                                    <div className="font-mono leading-tight tabular-nums truncate">
                                      <span className="text-xs font-semibold text-foreground">
                                        {dp.currentBandwidthMbps.toFixed(1)}
                                      </span>
                                      <span className="text-[10.5px] text-default-400">
                                        {' '}/ {dp.peakBandwidthMbps} Mbps
                                      </span>
                                    </div>
                                    <div className="h-1 w-full rounded-full bg-[var(--fz-fill)] overflow-hidden">
                                      <div
                                        className={`h-full rounded-full transition-all duration-300 ${barTone(bwPct)}`}
                                        style={{ width: `${bwPct}%` }}
                                      />
                                    </div>
                                  </div>
                                )}

                                {hasTraffic && (
                                  <div className="rounded-[6px] bg-[var(--fz-surface)] border border-[var(--fz-hairline)] px-2 py-1.5 space-y-1">
                                    <div className="flex items-center justify-between gap-1 text-[10.5px] leading-none">
                                      <span className="text-default-500">累计流量</span>
                                      <span className="text-default-400 tabular-nums">{cooldownLabel}</span>
                                    </div>
                                    <div className="font-mono leading-tight tabular-nums truncate">
                                      <span className="text-xs font-semibold text-foreground">
                                        {fmtTrafficMb(usedMb)}
                                      </span>
                                      <span className="text-[10.5px] text-default-400">
                                        {' '}/ {fmtTrafficMb(dp.trafficLimitMb)}
                                      </span>
                                    </div>
                                    <div className="h-1 w-full rounded-full bg-[var(--fz-fill)] overflow-hidden">
                                      <div
                                        className={`h-full rounded-full transition-all duration-300 ${barTone(trafficPct)}`}
                                        style={{ width: `${trafficPct}%` }}
                                      />
                                    </div>
                                  </div>
                                )}
                              </div>
                            )}

                            {/* 状态提示条：异常 / 大文件传输保护 / TTL 传播稳定期 / 真实切换原因 */}
                            {dp.lastError ? (
                              <div
                                className="rounded-[5px] bg-danger/10 text-danger px-2 py-1 text-[11px] truncate"
                                title={dp.lastError}
                              >
                                异常：{dp.lastError}
                              </div>
                            ) : dp.pendingSwitchReason ? (
                              <div
                                className="rounded-[5px] bg-warning/10 text-warning-700 dark:text-warning-300 px-2 py-1 text-[11px] truncate"
                                title={dp.pendingSwitchReason}
                              >
                                大文件传输保护中：待速率回落后自动切入口
                              </div>
                            ) : (dp.propagationUntil ?? 0) > nowMs ? (
                              <div className="rounded-[5px] bg-primary/10 text-primary px-2 py-1 text-[11px] truncate tabular-nums">
                                DNS 传播中（{fmtRemain(dp.propagationUntil!)}）· 旧入口等待排空
                              </div>
                            ) : showReason ? (
                              <div
                                className="text-[11px] text-default-500 truncate pt-0.5"
                                title={dp.lastSwitchReason}
                              >
                                上次切换：{dp.lastSwitchReason}
                              </div>
                            ) : null}
                          </div>
                        );
                      })()}
                    </div>
                    
                    {/* 操作按钮：编辑 + 诊断 + 删除单行平铺 */}
                    {isAdmin && (
                      <div className="flex items-center gap-1.5 mt-3">
                        <Button
                          size="sm"
                          variant="flat"
                          color="default"
                          onPress={() => handleEdit(tunnel)}
                          className="flex-1 min-h-8 min-w-0 px-2"
                        >
                          编辑
                        </Button>
                        <Button
                          size="sm"
                          variant="flat"
                          color="primary"
                          onPress={() => handleDiagnose(tunnel)}
                          className="flex-1 min-h-8 min-w-0 px-2"
                        >
                          诊断
                        </Button>
                        <Button
                          size="sm"
                          variant="flat"
                          color="danger"
                          onPress={() => handleDelete(tunnel)}
                          className="flex-1 min-h-8 min-w-0 px-2"
                        >
                          删除
                        </Button>
                      </div>
                    )}

                    {/* 底部 24h 延迟与健康波形栏：最快 / 平均 / 最慢 / 丢包率 */}
                    <TunnelLatencyBar
                      summary={latencyMap[String(tunnel.id)]}
                      probing={probingIds.has(tunnel.id)}
                      onProbe={() => handleProbeTunnel(tunnel)}
                    />
                  </CardBody>
                </Card>
              );
            })}
          </div>
        )}

        {/* 新增/编辑模态框 */}
        <Modal 
          isOpen={modalOpen}
          onOpenChange={setModalOpen}
          size="2xl"
        scrollBehavior="outside"
        backdrop="blur"
        placement="center"
        >
          <ModalContent>
            {(onClose) => (
              <>
                <ModalHeader className="flex flex-col gap-1">
                  <h2 className="text-xl font-bold">
                    {isEdit ? '编辑隧道' : '新增隧道'}
                  </h2>
                  <p className="text-small text-default-500">
                    {isEdit ? '保存后立即生效：节点、端口和该隧道下所有用户的转发会自动同步更新' : '创建新的隧道配置'}
                  </p>
                </ModalHeader>
                <ModalBody>
                  <div className="space-y-4">
                    {isEdit && (() => {
                      const isP = (id: number) => Boolean(nodes.find(n => n.id === id)?.paused);
                      const inReal = (form.inNodeId || []).filter(ct => ct.nodeId !== -1);
                      const hopReal = (form.chainNodes || []).map(g => g.filter(ct => ct.nodeId !== -1)).filter(g => g.length > 0);
                      const outReal = (form.outNodeId || []).filter(ct => ct.nodeId !== -1);
                      const allIds = [...inReal, ...hopReal.flat(), ...outReal].map(ct => ct.nodeId);
                      const hasPaused = allIds.some(isP);
                      if (!hasPaused) return null;
                      const stages = form.type === 2 ? [inReal, ...hopReal, outReal].filter(s => s.length > 0) : [inReal].filter(s => s.length > 0);
                      const fullyPaused = stages.some(s => s.every(ct => isP(ct.nodeId)));
                      return (
                        <Alert
                          color="warning"
                          variant="flat"
                          className="text-xs"
                          description={
                            fullyPaused
                              ? '当前隧道存在整段节点全部已暂停，该隧道及关联入口转发已跟随暂停；节点恢复后将自动重新启用。'
                              : '隧道存在暂停节点，流量已跳过该节点。'
                          }
                        />
                      );
                    })()}
                    <Input
                      label="隧道名称"
                      placeholder="请输入隧道名称"
                      value={form.name}
                      onChange={(e) => setForm(prev => ({ ...prev, name: e.target.value }))}
                      isInvalid={!!errors.name}
                      errorMessage={errors.name}
                      variant="bordered"
                    />
                    
                    <Select
                      label="隧道类型"
                      placeholder="请选择隧道类型"
                      selectedKeys={[form.type.toString()]}
                      onSelectionChange={(keys) => {
                        const selectedKey = Array.from(keys)[0] as string;
                        if (selectedKey) {
                          handleTypeChange(parseInt(selectedKey));
                        }
                      }}
                      isInvalid={!!errors.type}
                      errorMessage={errors.type}
                      variant="bordered"
                    >
                      <SelectItem key="1">端口转发</SelectItem>
                      <SelectItem key="2">隧道转发</SelectItem>
                    </Select>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <Select
                        label="流量计算"
                        placeholder="请选择流量计算方式"
                        selectedKeys={[form.flow.toString()]}
                        onSelectionChange={(keys) => {
                          const selectedKey = Array.from(keys)[0] as string;
                          if (selectedKey) {
                            setForm(prev => ({ ...prev, flow: parseInt(selectedKey) }));
                          }
                        }}
                        isInvalid={!!errors.flow}
                        errorMessage={errors.flow}
                        variant="bordered"
                      >
                        <SelectItem key="1">单向计算（仅上传）</SelectItem>
                        <SelectItem key="2">双向计算（上传+下载）</SelectItem>
                      </Select>

                      <NumberInput
                        label="流量倍率"
                        placeholder="请输入流量倍率"
                        value={form.trafficRatio}
                        onValueChange={(value) => setForm(prev => ({ ...prev, trafficRatio: value }))}
                        decimal
                        min={0}
                        max={100}
                        isInvalid={!!errors.trafficRatio}
                        errorMessage={errors.trafficRatio}
                        variant="bordered"
                        endContent={
                          <div className="pointer-events-none flex items-center">
                            <span className="text-default-400 text-small">x</span>
                          </div>
                        }
                      />
                    </div>

                    <Textarea
                      label="入口IP"
                      placeholder="一行一个IP地址或域名，例如:&#10;192.168.1.100&#10;example.com"
                      value={form.inIp}
                      onChange={(e) => setForm(prev => ({ ...prev, inIp: e.target.value }))}
                      isInvalid={!!errors.inIp}
                      errorMessage={errors.inIp}
                      variant="bordered"
                      minRows={2}
                      maxRows={4}
                      description={
                        form.dnsPolicy.enabled && form.dnsPolicy.syncInIp
                          ? '已开启策略 DNS 并自动同步，保存时将自动把入口地址更新为下方策略域名'
                          : '支持多个IP，每行一个地址，为空时使用入口节点IP'
                      }
                    />

                    <Divider />
                    <h3 className="text-lg font-semibold">入口配置</h3>

                     <div className="space-y-2">
                       <Select
                         label="入口节点"
                         placeholder="请选择入口节点（可多选）"
                         selectionMode="multiple"
                         selectedKeys={form.inNodeId.map(ct => ct.nodeId.toString())}
                         disabledKeys={[
                           ...offlineDisabledKeys,
                           ...(form.outNodeId || []).map(ct => ct.nodeId.toString()),
                           ...getSelectedChainNodeIds().map(id => id.toString())
                         ]}
                         onSelectionChange={(keys) => {
                           if (keys === 'all') return;
                           const selectedIds = Array.from(keys)
                             .map(key => parseInt(key as string, 10))
                             .filter(id => !Number.isNaN(id));
                           const newInNodeId: ChainTunnel[] = selectedIds.map(nodeId => {
                             // 保留已有的端口配置
                             const existing = form.inNodeId.find(ct => ct.nodeId === nodeId);
                             return existing || { nodeId, chainType: 1 };
                           });
                           setForm(prev => ({ ...prev, inNodeId: newInNodeId }));
                         }}
                         isInvalid={!!errors.inNodeId}
                         errorMessage={errors.inNodeId}
                         variant="bordered"
                       >
                        {nodes.map((node) => (
                          <SelectItem 
                            key={node.id}
                            textValue={`${node.name}`}
                          >
                            <div className="flex items-center justify-between">
                              <span>{node.name}</span>
                              <div className="flex items-center gap-2">
                                {node.paused && (
                                  <Chip color="warning" variant="flat" size="sm">
                                    已暂停
                                  </Chip>
                                )}
                                <Chip 
                                  color={node.status === 1 ? 'success' : 'default'} 
                                  variant="flat" 
                                  size="sm"
                                >
                                  {node.status === 1 ? '在线' : '离线'}
                                </Chip>
                                {form.outNodeId && form.outNodeId.some(ct => ct.nodeId === node.id) && (
                                  <Chip color="danger" variant="flat" size="sm">
                                    已选为出口
                                  </Chip>
                                )}
                                {getSelectedChainNodeIds().includes(node.id) && (
                                  <Chip color="primary" variant="flat" size="sm">
                                    已选为转发链
                                  </Chip>
                                )}
                              </div>
                            </div>
                          </SelectItem>
                        ))}
                      </Select>
                    </div>

                    {/* 策略 DNS 配置（Cloudflare A 记录自动切换多入口） */}
                    <div className="fz-cell p-3.5 space-y-3">
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-foreground">
                            策略 DNS（多入口达量无缝切换）
                          </div>
                          <p className="text-xs text-default-500 mt-0.5">
                            通过 Cloudflare A 记录指向当前入口机，持续高带宽或累计流量达标时自动切换下一入口，循环往复
                          </p>
                        </div>
                        <Switch
                          size="sm"
                          isSelected={form.dnsPolicy.enabled}
                          onValueChange={(v) =>
                            setForm((prev) => ({
                              ...prev,
                              inIp: !v ? restoreInIpFromEntrance(prev) : prev.inIp,
                              dnsPolicy: { ...prev.dnsPolicy, enabled: v },
                            }))
                          }
                          aria-label="启用策略 DNS"
                        />
                      </div>

                      {form.dnsPolicy.enabled && (() => {
                        const normDom = form.dnsPolicy.domain.trim().toLowerCase().replace(/\.+$/, '');
                        const matchedZone = cfZones
                          .filter((z) => normDom === z.name || normDom.endsWith(`.${z.name}`))
                          .sort((a, b) => b.name.length - a.name.length)[0];
                        const applyZoneSuffix = (zoneName: string) => {
                          setForm((prev) => {
                            const cur = prev.dnsPolicy.domain.trim().toLowerCase().replace(/\.+$/, '');
                            const prevZone = cfZones
                              .filter((z) => cur === z.name || cur.endsWith(`.${z.name}`))
                              .sort((a, b) => b.name.length - a.name.length)[0];
                            let sub = '';
                            if (!cur) {
                              sub = 'entry';
                            } else if (prevZone) {
                              sub = cur === prevZone.name ? '' : cur.slice(0, -(prevZone.name.length + 1));
                            } else if (!cur.includes('.')) {
                              sub = cur;
                            } else {
                              sub = cur.split('.')[0];
                            }
                            const nextDomain = sub ? `${sub}.${zoneName}` : zoneName;
                            return {
                              ...prev,
                              dnsPolicy: { ...prev.dnsPolicy, domain: nextDomain },
                            };
                          });
                        };

                        return (
                          <div className="space-y-3 pt-1">
                            {!cfConfigured && (
                              <Alert
                                color="warning"
                                variant="flat"
                                className="text-xs"
                                description="尚未在「系统设置 → 策略 DNS (Cloudflare)」配置 Cloudflare 凭证，请先前往系统设置保存并同步域名后再启用。"
                              />
                            )}

                            {form.inNodeId.length < 2 && (
                              <Alert
                                color="primary"
                                variant="flat"
                                className="text-xs"
                                description="当前仅选择了不足 2 个入口节点：保存后可正常创建域名 A 记录，勾选 ≥ 2 个入口节点后即可启用自动达量轮换切换。"
                              />
                            )}

                            <div className="space-y-1.5">
                              <Input
                                label="策略域名（仅创建 A 记录）"
                                placeholder={
                                  cfZones.length > 0
                                    ? `例如 entry.${cfZones[0].name}`
                                    : '例如 entry.example.com'
                                }
                                value={form.dnsPolicy.domain}
                                onValueChange={(v) =>
                                  setForm((prev) => ({
                                    ...prev,
                                    dnsPolicy: { ...prev.dnsPolicy, domain: v },
                                  }))
                                }
                                isInvalid={!!errors.dnsDomain}
                                errorMessage={errors.dnsDomain}
                                variant="bordered"
                                size="sm"
                                description={
                                  matchedZone
                                    ? `已匹配 Cloudflare 根域名：${matchedZone.name}（若该域名已有旧记录，保存时自动删除后新建 A 记录）`
                                    : '直接输入完整域名；若该域名已被占用会自动删除旧记录再新建 A 记录（TTL 60s，仅 DNS）'
                                }
                              />

                              {cfZones.length > 0 && (
                                <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                                  <span className="text-[11px] text-default-500">已同步根域名：</span>
                                  {cfZones.map((z) => {
                                    const active = matchedZone?.id === z.id;
                                    return (
                                      <button
                                        key={z.id}
                                        type="button"
                                        onClick={() => applyZoneSuffix(z.name)}
                                        className={`px-2 py-0.5 text-[11px] rounded-md border transition-colors cursor-pointer ${
                                          active
                                            ? 'bg-primary/15 border-primary/50 text-primary font-medium'
                                            : 'bg-[var(--fz-surface)] border-[var(--fz-hairline)] text-default-600 hover:border-primary/40 hover:text-foreground'
                                        }`}
                                      >
                                        {z.name}
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>

                            {form.inNodeId.length > 0 && (
                              <Select
                                label="优先 / 当前指向入口机"
                                placeholder="默认按入口顺序选择首个在线节点"
                                selectedKeys={
                                  form.dnsPolicy.preferredNodeId &&
                                  form.inNodeId.some((c) => c.nodeId === form.dnsPolicy.preferredNodeId)
                                    ? [String(form.dnsPolicy.preferredNodeId)]
                                    : [String(form.inNodeId[0].nodeId)]
                                }
                                onSelectionChange={(keys) => {
                                  const k = Array.from(keys)[0] as string;
                                  if (k) {
                                    setForm((prev) => ({
                                      ...prev,
                                      dnsPolicy: { ...prev.dnsPolicy, preferredNodeId: parseInt(k, 10) },
                                    }));
                                  }
                                }}
                                variant="bordered"
                                size="sm"
                              >
                                {form.inNodeId.map((ct) => {
                                  const n = nodes.find((item) => item.id === ct.nodeId);
                                  return (
                                    <SelectItem
                                      key={String(ct.nodeId)}
                                      textValue={n ? `${n.name} (${n.serverIp || ''})` : `节点 #${ct.nodeId}`}
                                    >
                                      <div className="flex items-center justify-between gap-2 text-xs">
                                        <span>{n?.name || `节点 #${ct.nodeId}`}</span>
                                        <span className="font-mono text-default-400">{n?.serverIp || ''}</span>
                                      </div>
                                    </SelectItem>
                                  );
                                })}
                              </Select>
                            )}

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <NumberInput
                                label="峰值带宽切换阈值"
                                placeholder="0 表示关闭"
                                value={form.dnsPolicy.peakBandwidthMbps}
                                onValueChange={(v) =>
                                  setForm((prev) => ({
                                    ...prev,
                                    dnsPolicy: { ...prev.dnsPolicy, peakBandwidthMbps: v },
                                  }))
                                }
                                decimal
                                min={0}
                                max={100000}
                                isInvalid={!!errors.dnsPeakBw}
                                errorMessage={errors.dnsPeakBw}
                                variant="bordered"
                                size="sm"
                                description="单向带宽持续达到该值即触发切换（0 = 关闭）"
                                endContent={<span className="text-default-400 text-xs">Mbps</span>}
                              />

                              <NumberInput
                                label="高带宽持续时长"
                                placeholder="默认 30"
                                value={form.dnsPolicy.peakDurationSec}
                                onValueChange={(v) =>
                                  setForm((prev) => ({
                                    ...prev,
                                    dnsPolicy: { ...prev.dnsPolicy, peakDurationSec: v },
                                  }))
                                }
                                min={5}
                                max={3600}
                                isInvalid={!!errors.dnsPeakDur}
                                errorMessage={errors.dnsPeakDur}
                                variant="bordered"
                                size="sm"
                                description="避免瞬时抖动误切（建议 20–60 秒）"
                                endContent={<span className="text-default-400 text-xs">秒</span>}
                              />

                              <NumberInput
                                label="单入口累计流量切换阈值"
                                placeholder="0 表示关闭"
                                value={form.dnsPolicy.trafficLimitMb}
                                onValueChange={(v) =>
                                  setForm((prev) => ({
                                    ...prev,
                                    dnsPolicy: { ...prev.dnsPolicy, trafficLimitMb: v },
                                  }))
                                }
                                decimal
                                min={0}
                                max={10000000}
                                isInvalid={!!errors.dnsTraffic}
                                errorMessage={errors.dnsTraffic}
                                variant="bordered"
                                size="sm"
                                description={
                                  form.dnsPolicy.trafficLimitMb > 0
                                    ? `约 ${(form.dnsPolicy.trafficLimitMb / 1024).toFixed(2)} GB 后自动换下一个入口（0 = 关闭）`
                                    : '当前入口累计消耗达到该流量后切换（0 = 关闭）'
                                }
                                endContent={<span className="text-default-400 text-xs">MB</span>}
                              />

                              <NumberInput
                                label="入口冷却时间"
                                placeholder="默认 3"
                                value={form.dnsPolicy.cooldownMin}
                                onValueChange={(v) =>
                                  setForm((prev) => ({
                                    ...prev,
                                    dnsPolicy: { ...prev.dnsPolicy, cooldownMin: v },
                                  }))
                                }
                                decimal
                                min={0}
                                max={1440}
                                isInvalid={!!errors.dnsCooldown}
                                errorMessage={errors.dnsCooldown}
                                variant="bordered"
                                size="sm"
                                description="仅自动切换生效，手动切入口不受限制（默认 3 分钟）"
                                endContent={<span className="text-default-400 text-xs">分钟</span>}
                              />
                            </div>

                            <div className="space-y-2 pt-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-xs text-default-600">
                                  大文件持续下载保护（持续 ≥20s 高速传输时暂缓切换，待回落空闲后再切，避免下载失败）
                                </span>
                                <Switch
                                  size="sm"
                                  isSelected={form.dnsPolicy.deferOnLargeDownload}
                                  onValueChange={(v) =>
                                    setForm((prev) => ({
                                      ...prev,
                                      dnsPolicy: { ...prev.dnsPolicy, deferOnLargeDownload: v },
                                    }))
                                  }
                                  aria-label="大文件持续下载保护"
                                />
                              </div>

                              <div className="flex items-center justify-between gap-2">
                                <span className="text-xs text-default-600">
                                  自动将隧道「入口IP」同步为该策略域名（推荐，转发管理直接显示域名）
                                </span>
                                <Switch
                                  size="sm"
                                  isSelected={form.dnsPolicy.syncInIp}
                                  onValueChange={(v) =>
                                    setForm((prev) => ({
                                      ...prev,
                                      inIp: !v ? restoreInIpFromEntrance(prev) : prev.inIp,
                                      dnsPolicy: { ...prev.dnsPolicy, syncInIp: v },
                                    }))
                                  }
                                  aria-label="同步入口IP为策略域名"
                                />
                              </div>
                            </div>
                          </div>
                        );
                      })()}
                    </div>

                    {/* 隧道转发时显示转发链配置 */}
                    {form.type === 2 && (
                      <>
                        <Divider />
                        <div className="flex items-center justify-between">
                          <h3 className="text-lg font-semibold">转发链配置</h3>
                          <Button
                            size="sm"
                            color="primary"
                            variant="flat"
                            onPress={() => {
                              // 添加新的一跳（一个空组，或包含占位节点）
                              setForm(prev => ({
                                ...prev,
                                chainNodes: [
                                  ...(prev.chainNodes || []),
                                  [{ nodeId: -1, chainType: 2, protocol: 'tls', strategy: 'round' }]
                                ]
                              }));
                            }}
                            startContent={
                              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                              </svg>
                            }
                          >
                            添加一跳
                          </Button>
                        </div>

          

                        {getChainGroups().length > 0 && (
                          <div className="space-y-3">
                            {getChainGroups().map((groupNodes, groupIndex) => {
                              const protocol = groupNodes.length > 0 ? groupNodes[0].protocol || 'tls' : 'tls';
                              const strategy = groupNodes.length > 0 ? groupNodes[0].strategy || 'round' : 'round';
                              
                              return (
                                <div key={groupIndex} className="border border-default-200 rounded-lg p-3">
                                  <div className="flex items-center justify-between mb-2">
                                    <span className="text-sm font-medium text-default-600">第{groupIndex + 1}跳</span>
                                    <Button
                                      size="sm"
                                      color="danger"
                                      variant="light"
                                      isIconOnly
                                      onPress={() => removeChainNode(groupIndex)}
                                    >
                                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                                      </svg>
                                    </Button>
                                  </div>
                                  
                                  <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
                                    {/* 节点选择 - 移动端100%，桌面端50% */}
                                    <div className="col-span-1 md:col-span-2">
                                      <Select
                                        label="节点"
                                        placeholder="选择节点（可多选）"
                                        selectionMode="multiple"
                                        selectedKeys={groupNodes.filter(ct => ct.nodeId !== -1).map(ct => ct.nodeId.toString())}
                                        disabledKeys={[
                                          ...offlineDisabledKeys,
                                          ...form.inNodeId.map(ct => ct.nodeId.toString()),
                                          ...(form.outNodeId || []).map(ct => ct.nodeId.toString()),
                                          // 排除其他跳数已选的节点
                                          ...(form.chainNodes || [])
                                            .flatMap((group, idx) => idx !== groupIndex ? group.map(ct => ct.nodeId) : [])
                                            .filter(id => id !== -1)
                                            .map(id => id.toString())
                                        ]}
                                        onSelectionChange={(keys) => {
                                          if (keys === 'all') return;
                                          const selectedIds = Array.from(keys)
                                            .map(key => parseInt(key as string, 10))
                                            .filter(id => !Number.isNaN(id));
                                          const currentNodes = groupNodes.filter(ct => ct.nodeId !== -1);
                                          
                                          // 找出新增的节点
                                          const currentNodeIds = currentNodes.map(ct => ct.nodeId);
                                          const addedIds = selectedIds.filter(id => !currentNodeIds.includes(id));
                                          const removedIds = currentNodeIds.filter(id => !selectedIds.includes(id));
                                          
                                          // 添加新节点
                                          addedIds.forEach(nodeId => addNodeToChain(groupIndex, nodeId));
                                          
                                          // 删除取消选择的节点
                                          removedIds.forEach(nodeId => removeNodeFromChain(groupIndex, nodeId));
                                        }}
                                        variant="bordered"
                                        size="sm"
                                        classNames={{
                                          label: "text-xs",
                                          value: "text-sm"
                                        }}
                                      >
                                        {nodes.map((node) => (
                                          <SelectItem 
                                            key={node.id}
                                            textValue={`${node.name}`}
                                          >
                                            <div className="flex items-center justify-between">
                                              <span className="text-sm">{node.name}</span>
                                              <div className="flex items-center gap-2">
                                                {node.paused && (
                                                  <Chip color="warning" variant="flat" size="sm">
                                                    已暂停
                                                  </Chip>
                                                )}
                                                <Chip 
                                                  color={node.status === 1 ? 'success' : 'default'} 
                                                  variant="flat" 
                                                  size="sm"
                                                >
                                                  {node.status === 1 ? '在线' : '离线'}
                                                </Chip>
                                                {form.inNodeId.some(ct => ct.nodeId === node.id) && (
                                                  <Chip color="warning" variant="flat" size="sm">
                                                    已选为入口
                                                  </Chip>
                                                )}
                                                {form.outNodeId && form.outNodeId.some(ct => ct.nodeId === node.id) && (
                                                  <Chip color="danger" variant="flat" size="sm">
                                                    已选为出口
                                                  </Chip>
                                                )}
                                                {/* 显示是否在其他跳数中被选择 */}
                                                {(form.chainNodes || []).some((group, idx) => 
                                                  idx !== groupIndex && group.some(ct => ct.nodeId === node.id && ct.nodeId !== -1)
                                                ) && (
                                                  <Chip color="primary" variant="flat" size="sm">
                                                    已选为其他跳
                                                  </Chip>
                                                )}
                                              </div>
                                            </div>
                                          </SelectItem>
                                        ))}
                                      </Select>
                                    </div>

                                    {/* 协议选择 - 25% */}
                                    <Select
                                      label="协议"
                                      placeholder="选择协议"
                                      selectedKeys={[protocol]}
                                      onSelectionChange={(keys) => {
                                        const selectedKey = Array.from(keys)[0] as string;
                                        if (selectedKey) {
                                          updateChainProtocol(groupIndex, selectedKey);
                                        }
                                      }}
                                      variant="bordered"
                                      size="sm"
                                      classNames={{
                                        label: "text-xs",
                                        value: "text-sm"
                                      }}
                                    >
                                      <SelectItem key="anytls">AnyTLS</SelectItem>
                                      <SelectItem key="tls">TLS</SelectItem>
                                      <SelectItem key="wss">WSS</SelectItem>
                                      <SelectItem key="tcp">TCP</SelectItem>
                                      <SelectItem key="mtls">MTLS</SelectItem>
                                      <SelectItem key="mwss">MWSS</SelectItem>
                                      <SelectItem key="mtcp">MTCP</SelectItem>
                                    </Select>

                                    {/* 负载策略 - 25% */}
                                    <Select
                                      label="负载策略"
                                      placeholder="选择策略"
                                      selectedKeys={[strategy]}
                                      onSelectionChange={(keys) => {
                                        const selectedKey = Array.from(keys)[0] as string;
                                        if (selectedKey) {
                                          updateChainStrategy(groupIndex, selectedKey);
                                        }
                                      }}
                                      variant="bordered"
                                      size="sm"
                                      classNames={{
                                        label: "text-xs",
                                        value: "text-sm"
                                      }}
                                    >
                                      <SelectItem key="fifo">主备</SelectItem>
                                      <SelectItem key="round">轮询</SelectItem>
                                      <SelectItem key="rand">随机</SelectItem>
                                    </Select>
                                  </div>
                                  {strategy === 'fifo' && groupNodes.filter(ct => ct.nodeId !== -1).length > 1 && (
                                    <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
                                      <span className="text-default-500">主备顺序：</span>
                                      {groupNodes
                                        .filter(ct => ct.nodeId !== -1)
                                        .map((ct, idx) => {
                                          const nodeObj = nodes.find(n => n.id === ct.nodeId);
                                          const nName = nodeObj?.name || `节点${ct.nodeId}`;
                                          const isPaused = !!nodeObj?.paused;
                                          return (
                                            <span
                                              key={ct.nodeId}
                                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border ${
                                                isPaused
                                                  ? 'bg-warning-50 dark:bg-warning-500/15 border-warning-300 text-warning-700 dark:text-warning-300 opacity-80'
                                                  : idx === 0
                                                    ? 'bg-success-50 dark:bg-success-500/15 border-success-300 text-success-700 dark:text-success-300 font-medium'
                                                    : 'bg-default-100 border-default-200 text-default-700'
                                              }`}
                                            >
                                              <span>{idx === 0 ? '主' : `备${idx}`}</span>
                                              <span>{nName}</span>
                                              {isPaused && <span className="text-[10px]">(已暂停)</span>}
                                              {idx > 0 && (
                                                <button
                                                  type="button"
                                                  onClick={() => promoteChainNodePrimary(groupIndex, ct.nodeId)}
                                                  className="ml-0.5 text-primary hover:underline cursor-pointer"
                                                >
                                                  设为主
                                                </button>
                                              )}
                                            </span>
                                          );
                                        })}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {getChainGroups().length === 0 && (
                          <div className="text-center py-8 bg-default-50 dark:bg-default-100/50 rounded border border-dashed border-default-300">
                            <p className="text-sm text-default-500">还没有添加转发链，点击上方"添加一跳"按钮开始添加</p>
                          </div>
                        )}
                      </>
                    )}

                    {/* 隧道转发时显示出口配置 */}
                    {form.type === 2 && (
                      <>
                        <Divider />
                        <h3 className="text-lg font-semibold">出口配置</h3>

                        <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
                          {/* 节点选择 - 移动端100%，桌面端50% */}
                          <div className="col-span-1 md:col-span-2">
                            <Select
                              label="节点"
                              placeholder="请选择出口节点（可多选）"
                              selectionMode="multiple"
                              selectedKeys={form.outNodeId ? form.outNodeId.filter(ct => ct.nodeId !== -1).map(ct => ct.nodeId.toString()) : []}
                              disabledKeys={[
                                ...offlineDisabledKeys,
                                ...form.inNodeId.map(ct => ct.nodeId.toString()),
                                ...getSelectedChainNodeIds().map(id => id.toString())
                              ]}
                              onSelectionChange={(keys) => {
                                if (keys === 'all') return;
                                const selectedIds = Array.from(keys)
                                  .map(key => parseInt(key as string, 10))
                                  .filter(id => !Number.isNaN(id));
                                const currentOutNodes = form.outNodeId || [];
                                
                                let protocol = 'tls';
                                let strategy = 'round';
                                if (currentOutNodes.length > 0) {
                                  protocol = currentOutNodes[0].protocol || 'tls';
                                  strategy = currentOutNodes[0].strategy || 'round';
                                }
                                
                                const realNodes = currentOutNodes.filter(ct => ct.nodeId !== -1);
                                const newOutNodeId: ChainTunnel[] = selectedIds.map(nodeId => {
                                  const existing = realNodes.find(ct => ct.nodeId === nodeId);
                                  return existing
                                    ? { ...existing, protocol: existing.protocol || protocol, strategy }
                                    : { nodeId, chainType: 3, protocol, strategy };
                                });
                                setForm(prev => ({ ...prev, outNodeId: newOutNodeId }));
                              }}
                              isInvalid={!!errors.outNodeId}
                              errorMessage={errors.outNodeId}
                              variant="bordered"
                              classNames={{
                                label: "text-xs",
                                value: "text-sm"
                              }}
                            >
                              {nodes.map((node) => (
                                <SelectItem 
                                  key={node.id}
                                  textValue={`${node.name}`}
                                >
                                  <div className="flex items-center justify-between">
                                    <span>{node.name}</span>
                                    <div className="flex items-center gap-2">
                                      {node.paused && (
                                        <Chip color="warning" variant="flat" size="sm">
                                          已暂停
                                        </Chip>
                                      )}
                                      <Chip 
                                        color={node.status === 1 ? 'success' : 'default'} 
                                        variant="flat" 
                                        size="sm"
                                      >
                                        {node.status === 1 ? '在线' : '离线'}
                                      </Chip>
                                      {form.inNodeId.some(ct => ct.nodeId === node.id) && (
                                        <Chip color="warning" variant="flat" size="sm">
                                          已选为入口
                                        </Chip>
                                      )}
                                      {getSelectedChainNodeIds().includes(node.id) && (
                                        <Chip color="primary" variant="flat" size="sm">
                                          已选为转发链
                                        </Chip>
                                      )}
                                    </div>
                                  </div>
                                </SelectItem>
                              ))}
                            </Select>
                          </div>

                          {/* 协议选择 - 25% */}
                          <Select
                            label="协议"
                            placeholder="选择协议"
                            selectedKeys={[(() => {
                              if (!form.outNodeId || form.outNodeId.length === 0) return 'tls';
                              return form.outNodeId[0].protocol || 'tls';
                            })()]}
                            onSelectionChange={(keys) => {
                              const selectedKey = Array.from(keys)[0] as string;
                              if (selectedKey) {
                                setForm(prev => {
                                  const currentOutNodes = prev.outNodeId || [];
                                  const currentStrategy = currentOutNodes.length > 0 ? currentOutNodes[0].strategy || 'round' : 'round';
                                  
                                  if (currentOutNodes.length === 0) {
                                    // 如果还没有出口节点，创建一个占位节点保存设置
                                    return {
                                      ...prev,
                                      outNodeId: [{ nodeId: -1, chainType: 3, protocol: selectedKey, strategy: currentStrategy }]
                                    };
                                  }
                                  // 更新所有出口节点的协议
                                  return {
                                    ...prev,
                                    outNodeId: currentOutNodes.map(ct => ({ ...ct, protocol: selectedKey }))
                                  };
                                });
                              }
                            }}
                            isInvalid={!!errors.protocol}
                            errorMessage={errors.protocol}
                            variant="bordered"
                            classNames={{
                              label: "text-xs",
                              value: "text-sm"
                            }}
                          >
                            <SelectItem key="anytls">AnyTLS</SelectItem>
                            <SelectItem key="tls">TLS</SelectItem>
                            <SelectItem key="wss">WSS</SelectItem>
                            <SelectItem key="tcp">TCP</SelectItem>
                            <SelectItem key="mtls">MTLS</SelectItem>
                            <SelectItem key="mwss">MWSS</SelectItem>
                            <SelectItem key="mtcp">MTCP</SelectItem>
                          </Select>

                          {/* 负载策略 - 25% */}
                          <Select
                            label="负载策略"
                            placeholder="选择策略"
                            selectedKeys={[(() => {
                              if (!form.outNodeId || form.outNodeId.length === 0) return 'round';
                              return form.outNodeId[0].strategy || 'round';
                            })()]}
                            onSelectionChange={(keys) => {
                              const selectedKey = Array.from(keys)[0] as string;
                              if (selectedKey) {
                                setForm(prev => {
                                  const currentOutNodes = prev.outNodeId || [];
                                  const currentProtocol = currentOutNodes.length > 0 ? currentOutNodes[0].protocol || 'tls' : 'tls';
                                  
                                  if (currentOutNodes.length === 0) {
                                    return {
                                      ...prev,
                                      outNodeId: [{ nodeId: -1, chainType: 3, protocol: currentProtocol, strategy: selectedKey }]
                                    };
                                  }
                                  return {
                                    ...prev,
                                    outNodeId: currentOutNodes.map(ct => ({ ...ct, strategy: selectedKey }))
                                  };
                                });
                              }
                            }}
                            variant="bordered"
                            classNames={{
                              label: "text-xs",
                              value: "text-sm"
                            }}
                          >
                            <SelectItem key="fifo">主备</SelectItem>
                            <SelectItem key="round">轮询</SelectItem>
                            <SelectItem key="rand">随机</SelectItem>
                          </Select>
                        </div>
                        {(() => {
                          const realOuts = (form.outNodeId || []).filter(ct => ct.nodeId !== -1);
                          const outStrat = realOuts[0]?.strategy || 'round';
                          if (outStrat !== 'fifo' || realOuts.length < 2) return null;
                          return (
                            <div className="flex flex-wrap items-center gap-1.5 text-xs">
                              <span className="text-default-500">主备顺序：</span>
                              {realOuts.map((ct, idx) => {
                                const nodeObj = nodes.find(n => n.id === ct.nodeId);
                                const nName = nodeObj?.name || `节点${ct.nodeId}`;
                                const isPaused = !!nodeObj?.paused;
                                return (
                                  <span
                                    key={ct.nodeId}
                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border ${
                                      isPaused
                                        ? 'bg-warning-50 dark:bg-warning-500/15 border-warning-300 text-warning-700 dark:text-warning-300 opacity-80'
                                        : idx === 0
                                          ? 'bg-success-50 dark:bg-success-500/15 border-success-300 text-success-700 dark:text-success-300 font-medium'
                                          : 'bg-default-100 border-default-200 text-default-700'
                                    }`}
                                  >
                                    <span>{idx === 0 ? '主' : `备${idx}`}</span>
                                    <span>{nName}</span>
                                    {isPaused && <span className="text-[10px]">(已暂停)</span>}
                                    {idx > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => promoteOutNodePrimary(ct.nodeId)}
                                        className="ml-0.5 text-primary hover:underline cursor-pointer"
                                      >
                                        设为主
                                      </button>
                                    )}
                                  </span>
                                );
                              })}
                            </div>
                          );
                        })()}
                      </>
                    )}
                  </div>
                </ModalBody>
                <ModalFooter>
                  <Button variant="light" onPress={onClose}>
                    取消
                  </Button>
                  <Button 
                    color="primary" 
                    onPress={handleSubmit}
                    isLoading={submitLoading}
                    isDisabled={!isValidNumber(form.trafficRatio, 0, 100)}
                  >
                    {submitLoading ? (isEdit ? '更新中...' : '创建中...') : (isEdit ? '更新' : '创建')}
                  </Button>
                </ModalFooter>
              </>
            )}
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
                  <p>确定要删除隧道 <strong>"{tunnelToDelete?.name}"</strong> 吗？</p>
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

        {/* 诊断结果模态框 */}
        <Modal 
          isOpen={diagnosisModalOpen}
          onOpenChange={setDiagnosisModalOpen}
          size="4xl"
          scrollBehavior="inside"
          backdrop="blur"
          placement="center"
          classNames={{
            base: "rounded-2xl",
            header: "rounded-t-2xl",
            body: "rounded-none",
            footer: "rounded-b-2xl"
          }}
        >
          <ModalContent>
            {(onClose) => (
              <>
                <ModalHeader className="flex flex-col gap-1 bg-content1 border-b border-divider">
                  <h2 className="text-xl font-bold">隧道诊断结果</h2>
                  {currentDiagnosisTunnel && (
                    <div className="flex items-center gap-2">
                      <span className="text-small text-default-500">{currentDiagnosisTunnel.name}</span>
                      <Chip 
                        color={currentDiagnosisTunnel.type === 1 ? 'primary' : 'secondary'} 
                        variant="flat" 
                        size="sm"
                      >
                        {currentDiagnosisTunnel.type === 1 ? '端口转发' : '隧道转发'}
                      </Chip>
                    </div>
                  )}
                </ModalHeader>
                <ModalBody className="bg-content1">
                  {diagnosisLoading ? (
                    <div className="flex items-center justify-center py-16">
                      <div className="flex items-center gap-3">
                        <Spinner size="sm" />
                        <span className="text-default-600">正在诊断...</span>
                      </div>
                    </div>
                  ) : diagnosisResult ? (
                    <div className="space-y-4">
                      {/* 统计摘要 */}
                      {(() => {
                        const pausedCount = diagnosisResult.results.filter(r => r.paused).length;
                        const successCount = diagnosisResult.results.filter(r => r.success).length;
                        const failedCount = diagnosisResult.results.filter(r => !r.success && !r.paused).length;
                        return (
                          <div className={`grid ${pausedCount > 0 ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3'} gap-3`}>
                            <div className="flex flex-col items-center justify-center text-center py-3 px-2 bg-default-100 dark:bg-gray-800 rounded-lg border border-divider">
                              <div className="text-2xl font-bold leading-none text-foreground">{diagnosisResult.results.length}</div>
                              <div className="text-xs leading-none text-default-500 mt-1.5">总测试数</div>
                            </div>
                            <div className="flex flex-col items-center justify-center text-center py-3 px-2 bg-success-50 dark:bg-success-900/20 rounded-lg border border-success-200 dark:border-success-700">
                              <div className="text-2xl font-bold leading-none text-success-600 dark:text-success-400">
                                {successCount}
                              </div>
                              <div className="text-xs leading-none text-success-600 dark:text-success-400/80 mt-1.5">成功</div>
                            </div>
                            {pausedCount > 0 && (
                              <div className="flex flex-col items-center justify-center text-center py-3 px-2 bg-warning-50 dark:bg-warning-900/20 rounded-lg border border-warning-200 dark:border-warning-700">
                                <div className="text-2xl font-bold leading-none text-warning-600 dark:text-warning-400">
                                  {pausedCount}
                                </div>
                                <div className="text-xs leading-none text-warning-600 dark:text-warning-400/80 mt-1.5">已暂停</div>
                              </div>
                            )}
                            <div className="flex flex-col items-center justify-center text-center py-3 px-2 bg-danger-50 dark:bg-danger-900/20 rounded-lg border border-danger-200 dark:border-danger-700">
                              <div className="text-2xl font-bold leading-none text-danger-600 dark:text-danger-400">
                                {failedCount}
                              </div>
                              <div className="text-xs leading-none text-danger-600 dark:text-danger-400/80 mt-1.5">失败</div>
                            </div>
                          </div>
                        );
                      })()}

                      {/* 桌面端表格展示 */}
                      <div className="hidden md:block space-y-3">
                        {(() => {
                          const renderStatusSvg = (r: { success: boolean; paused?: boolean }, cls: string) =>
                            r.success ? (
                              <svg className={`${cls} block`} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
                              </svg>
                            ) : r.paused ? (
                              <svg className={`${cls} block`} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                                <rect x="4.25" y="3.5" width="2.75" height="9" rx="0.85" />
                                <rect x="9" y="3.5" width="2.75" height="9" rx="0.85" />
                              </svg>
                            ) : (
                              <svg className={`${cls} block`} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" aria-hidden="true">
                                <path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" />
                              </svg>
                            );

                          // 使用后端返回的 chainType 和 inx 字段进行分组
                          const groupedResults = {
                            entry: diagnosisResult.results.filter(r => r.fromChainType === 1),
                            chains: {} as Record<number, typeof diagnosisResult.results>,
                            exit: diagnosisResult.results.filter(r => r.fromChainType === 3)
                          };
                          
                          // 按 inx 分组链路测试
                          diagnosisResult.results.forEach(r => {
                            if (r.fromChainType === 2 && r.fromInx != null) {
                              if (!groupedResults.chains[r.fromInx]) {
                                groupedResults.chains[r.fromInx] = [];
                              }
                              groupedResults.chains[r.fromInx].push(r);
                            }
                          });

                          const renderTableSection = (title: string, results: typeof diagnosisResult.results) => {
                            if (results.length === 0) return null;
                            
                            return (
                              <div key={title} className="border border-divider rounded-lg overflow-hidden bg-white dark:bg-gray-800">
                                <div className="bg-primary/10 dark:bg-primary/20 px-3 py-2 border-b border-divider">
                                  <h3 className="text-sm font-semibold text-primary">{title}</h3>
                                </div>
                                <table className="w-full text-sm">
                                  <thead className="bg-default-100 dark:bg-gray-700">
                                    <tr>
                                      <th className="px-3 py-2 text-left align-middle font-semibold text-xs">路径</th>
                                      <th className="px-3 py-2 text-center align-middle font-semibold text-xs w-24">状态</th>
                                      <th className="px-3 py-2 text-center align-middle font-semibold text-xs w-24">延迟(ms)</th>
                                      <th className="px-3 py-2 text-center align-middle font-semibold text-xs w-24">丢包率</th>
                                      <th className="px-3 py-2 text-center align-middle font-semibold text-xs w-24">质量</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-divider bg-white dark:bg-gray-800">
                                    {results.map((result, index) => {
                              const quality = getQualityDisplay(result.averageTime, result.packetLoss);
                              const targetLabel = result.targetPort ? `${result.targetIp}:${result.targetPort}` : result.targetIp;
                              const pathLabel =
                                result.sourceIp && targetLabel && result.sourceIp !== result.targetIp
                                  ? `${result.sourceIp} → ${targetLabel}`
                                  : targetLabel;
                              
                              return (
                                <tr key={index} className={`hover:bg-default-50 dark:hover:bg-gray-700/50 ${
                                  result.success
                                    ? 'bg-white dark:bg-gray-800'
                                    : result.paused
                                      ? 'bg-warning-50/70 dark:bg-warning-900/20'
                                      : 'bg-danger-50 dark:bg-danger-900/30'
                                }`}>
                                  <td className="px-3 py-2.5 align-middle">
                                    <div className="flex items-center gap-2.5">
                                      <span className={`w-5 h-5 rounded-full inline-flex items-center justify-center flex-shrink-0 ${
                                        result.success
                                          ? 'bg-success text-white'
                                          : result.paused
                                            ? 'bg-warning text-white'
                                            : 'bg-danger text-white'
                                      }`}>
                                        {renderStatusSvg(result, 'w-3 h-3')}
                                      </span>
                                      <div className="flex-1 min-w-0">
                                        <div className="font-medium text-foreground truncate">{result.description}</div>
                                        <div className={`text-xs truncate ${
                                          result.paused ? 'text-warning-700 dark:text-warning-300' : 'text-default-500'
                                        }`}>
                                          {result.paused
                                            ? `${pathLabel ? `${pathLabel} · ` : ''}${result.message || '节点已暂停'}`
                                            : pathLabel}
                                        </div>
                                      </div>
                                    </div>
                                  </td>
                                  <td className="px-3 py-2.5 text-center align-middle">
                                    <Chip 
                                      color={result.success ? 'success' : result.paused ? 'warning' : 'danger'} 
                                      variant="flat"
                                      size="sm"
                                      classNames={{
                                        base: "min-w-[60px] justify-center",
                                        content: "text-center leading-none"
                                      }}
                                    >
                                      {result.success ? '成功' : result.paused ? '已暂停' : '失败'}
                                    </Chip>
                                  </td>
                                  <td className="px-3 py-2.5 text-center align-middle">
                                    {result.success ? (
                                      <span className={`font-semibold ${latencyColorClass(result.averageTime)}`}>
                                        {result.averageTime?.toFixed(0)}
                                      </span>
                                    ) : (
                                      <span className="text-default-400">-</span>
                                    )}
                                  </td>
                                  <td className="px-3 py-2.5 text-center align-middle">
                                    {result.success ? (
                                      <span className={`font-semibold ${lossColorClass(result.packetLoss)}`}>
                                        {result.packetLoss?.toFixed(1)}%
                                      </span>
                                    ) : (
                                      <span className="text-default-400">-</span>
                                    )}
                                  </td>
                                  <td className="px-3 py-2.5 text-center align-middle">
                                    {result.success && quality ? (
                                      <Chip 
                                        color={quality.color as any} 
                                        variant="flat" 
                                        size="sm"
                                        classNames={{
                                          base: "justify-center",
                                          content: "text-xs text-center leading-none"
                                        }}
                                      >
                                        {quality.text}
                                      </Chip>
                                    ) : (
                                      <span className="text-default-400">-</span>
                                    )}
                                  </td>
                                </tr>
                              );
                                    })}
                                  </tbody>
                                </table>
                              </div>
                            );
                          };

                          return (
                            <>
                              {/* 入口测试 */}
                              {renderTableSection('🚪 入口测试', groupedResults.entry)}
                              
                              {/* 链路测试（按跳数排序） */}
                              {Object.keys(groupedResults.chains)
                                .map(Number)
                                .sort((a, b) => a - b)
                                .map(hop => renderTableSection(`🔗 转发链 - 第${hop}跳`, groupedResults.chains[hop]))}
                              
                              {/* 出口测试 */}
                              {renderTableSection('🚀 出口测试', groupedResults.exit)}
                            </>
                          );
                        })()}
                      </div>

                      {/* 移动端卡片展示 */}
                      <div className="md:hidden space-y-3">
                        {(() => {
                          const renderStatusSvg = (r: { success: boolean; paused?: boolean }, cls: string) =>
                            r.success ? (
                              <svg className={`${cls} block`} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
                              </svg>
                            ) : r.paused ? (
                              <svg className={`${cls} block`} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                                <rect x="4.25" y="3.5" width="2.75" height="9" rx="0.85" />
                                <rect x="9" y="3.5" width="2.75" height="9" rx="0.85" />
                              </svg>
                            ) : (
                              <svg className={`${cls} block`} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" aria-hidden="true">
                                <path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" />
                              </svg>
                            );

                          // 使用后端返回的 chainType 和 inx 字段进行分组
                          const groupedResults = {
                            entry: diagnosisResult.results.filter(r => r.fromChainType === 1),
                            chains: {} as Record<number, typeof diagnosisResult.results>,
                            exit: diagnosisResult.results.filter(r => r.fromChainType === 3)
                          };
                          
                          // 按 inx 分组链路测试
                          diagnosisResult.results.forEach(r => {
                            if (r.fromChainType === 2 && r.fromInx != null) {
                              if (!groupedResults.chains[r.fromInx]) {
                                groupedResults.chains[r.fromInx] = [];
                              }
                              groupedResults.chains[r.fromInx].push(r);
                            }
                          });

                          const renderCardSection = (title: string, results: typeof diagnosisResult.results) => {
                            if (results.length === 0) return null;
                            
                            return (
                              <div key={title} className="space-y-2">
                                <div className="px-2 py-1.5 bg-primary/10 dark:bg-primary/20 rounded-lg border border-primary/30">
                                  <h3 className="text-sm font-semibold text-primary">{title}</h3>
                                </div>
                                {results.map((result, index) => {
                          const quality = getQualityDisplay(result.averageTime, result.packetLoss);
                          const targetLabel = result.targetPort ? `${result.targetIp}:${result.targetPort}` : result.targetIp;
                          const pathLabel =
                            result.sourceIp && targetLabel && result.sourceIp !== result.targetIp
                              ? `${result.sourceIp} → ${targetLabel}`
                              : targetLabel;
                          
                          return (
                            <div key={index} className={`border rounded-lg p-3 ${
                              result.success 
                                ? 'border-divider bg-white dark:bg-gray-800'
                                : result.paused
                                  ? 'border-warning-200 dark:border-warning-500/30 bg-warning-50/70 dark:bg-warning-900/20'
                                  : 'border-danger-200 dark:border-danger-300/30 bg-danger-50 dark:bg-danger-900/30'
                            }`}>
                              <div className="flex items-center gap-2.5 mb-2">
                                <span className={`w-6 h-6 rounded-full inline-flex items-center justify-center flex-shrink-0 ${
                                  result.success
                                    ? 'bg-success text-white'
                                    : result.paused
                                      ? 'bg-warning text-white'
                                      : 'bg-danger text-white'
                                }`}>
                                  {renderStatusSvg(result, 'w-3.5 h-3.5')}
                                </span>
                                <div className="flex-1 min-w-0">
                                  <div className="font-semibold text-sm text-foreground break-words">
                                    {result.description}
                                  </div>
                                  <div className="text-xs text-default-500 mt-0.5 break-all">
                                    {pathLabel}
                                  </div>
                                </div>
                                <Chip 
                                  color={result.success ? 'success' : result.paused ? 'warning' : 'danger'} 
                                  variant="flat"
                                  size="sm"
                                  classNames={{
                                    base: "min-w-[56px] justify-center flex-shrink-0",
                                    content: "text-center leading-none"
                                  }}
                                >
                                  {result.success ? '成功' : result.paused ? '已暂停' : '失败'}
                                </Chip>
                              </div>
                              
                              {result.success ? (
                                <div className="grid grid-cols-3 gap-2 mt-2 pt-2 border-t border-divider">
                                  <div className="flex flex-col items-center justify-center text-center">
                                    <div className={`text-lg font-bold leading-none ${latencyColorClass(result.averageTime)}`}>
                                      {result.averageTime?.toFixed(0)}
                                    </div>
                                    <div className="text-xs leading-none text-default-500 mt-1">延迟(ms)</div>
                                  </div>
                                  <div className="flex flex-col items-center justify-center text-center">
                                    <div className={`text-lg font-bold leading-none ${lossColorClass(result.packetLoss)}`}>
                                      {result.packetLoss?.toFixed(1)}%
                                    </div>
                                    <div className="text-xs leading-none text-default-500 mt-1">丢包率</div>
                                  </div>
                                  <div className="flex flex-col items-center justify-center text-center">
                                    {quality && (
                                      <>
                                        <Chip 
                                          color={quality.color as any} 
                                          variant="flat" 
                                          size="sm"
                                          classNames={{
                                            base: "justify-center",
                                            content: "text-xs text-center leading-none"
                                          }}
                                        >
                                          {quality.text}
                                        </Chip>
                                        <div className="text-xs leading-none text-default-500 mt-1">质量</div>
                                      </>
                                    )}
                                  </div>
                                </div>
                              ) : (
                                <div className="mt-2 pt-2 border-t border-divider">
                                  <div className={`text-xs ${
                                    result.paused ? 'text-warning-700 dark:text-warning-400' : 'text-danger'
                                  }`}>
                                    {result.message || (result.paused ? '节点已暂停' : '连接失败')}
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                                })}
                              </div>
                            );
                          };

                          return (
                            <>
                              {/* 入口测试 */}
                              {renderCardSection('🚪 入口测试', groupedResults.entry)}
                              
                              {/* 链路测试（按跳数排序） */}
                              {Object.keys(groupedResults.chains)
                                .map(Number)
                                .sort((a, b) => a - b)
                                .map(hop => renderCardSection(`🔗 转发链 - 第${hop}跳`, groupedResults.chains[hop]))}
                              
                              {/* 出口测试 */}
                              {renderCardSection('🚀 出口测试', groupedResults.exit)}
                            </>
                          );
                        })()}
                      </div>

                      {/* 失败详情（仅桌面端显示，移动端已在卡片中显示；已暂停节点不列入失败详情） */}
                      {diagnosisResult.results.some(r => !r.success && !r.paused) && (
                        <div className="space-y-2 hidden md:block">
                          <h4 className="text-sm font-semibold text-danger">失败详情</h4>
                          <div className="space-y-2">
                            {diagnosisResult.results.filter(r => !r.success && !r.paused).map((result, index) => (
                              <Alert
                                key={index}
                                color="danger"
                                variant="flat"
                                title={result.description}
                                description={result.message || '连接失败'}
                                className="text-xs"
                              />
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="text-center py-16">
                      <div className="w-16 h-16 bg-default-100 rounded-full flex items-center justify-center mx-auto mb-4">
                        <svg className="w-8 h-8 text-default-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9.75 9.75l4.5 4.5m0-4.5l-4.5 4.5M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                        </svg>
                      </div>
                      <h3 className="text-lg font-semibold text-foreground">暂无诊断数据</h3>
                    </div>
                  )}
                </ModalBody>
                <ModalFooter className="bg-content1 border-t border-divider">
                  <Button variant="light" onPress={onClose}>
                    关闭
                  </Button>
                  {currentDiagnosisTunnel && (
                    <Button 
                      color="primary" 
                      onPress={() => handleDiagnose(currentDiagnosisTunnel)}
                      isLoading={diagnosisLoading}
                    >
                      重新诊断
                    </Button>
                  )}
                </ModalFooter>
              </>
            )}
          </ModalContent>
        </Modal>
      </div>
    
  );
} 
import { Card, CardBody, CardHeader } from "@heroui/card";
import { Divider } from "@heroui/divider";
import { Button } from "@heroui/button";
import { Modal, ModalContent, ModalHeader, ModalBody } from "@heroui/modal";
import { useState, useEffect, useMemo } from "react";
import toast from 'react-hot-toast';
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';

import { getUserPackageInfo } from "@/api";
import { CompactSearchInput } from "@/components/compact-search-input";
import AdminOverview from "@/pages/admin-overview";
import {
  daysInBeijingMonth,
  formatBeijingHour,
  getBeijingParts,
} from "@/utils/beijing-time";

interface UserInfo {
  flow: number;
  inFlow: number;
  outFlow: number;
  num: number;
  expTime?: string | number;
  flowResetTime?: number;
}

interface UserTunnel {
  id: number;
  tunnelId: number;
  tunnelName: string;
  flow: number;
  inFlow: number;
  outFlow: number;
  num: number;
  expTime?: string | number;
  flowResetTime?: number;
  tunnelFlow: number;
}

interface Forward {
  id: number;
  name: string;
  tunnelId: number;
  tunnelName: string;
  inIp: string;
  inPort: number;
  remoteAddr: string;
  inFlow: number;
  outFlow: number;
}

interface AddressItem {
  id: number;
  ip: string;
  address: string;
  copying: boolean;
}

interface StatisticsFlow {
  id: number;
  userId: number;
  flow: number;
  totalFlow: number;
  time: string;
}

// 管理员看数据总览，普通用户看个人首页
export default function DashboardPage() {
  const isAdmin =
    localStorage.getItem('admin') !== null
      ? localStorage.getItem('admin') === 'true'
      : parseInt(localStorage.getItem('role_id') || '1', 10) === 0;
  return isAdmin ? <AdminOverview /> : <UserDashboard />;
}

function UserDashboard() {
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [userInfo, setUserInfo] = useState<UserInfo>({} as UserInfo);
  const [userTunnels, setUserTunnels] = useState<UserTunnel[]>([]);
  const [forwardList, setForwardList] = useState<Forward[]>([]);
  const [statisticsFlows, setStatisticsFlows] = useState<StatisticsFlow[]>([]);
  const [flowSummary, setFlowSummary] = useState({ last24hFlow: 0, monthFlow: 0 });
  const [selectedTunnelId, setSelectedTunnelId] = useState<number | null>(null);
  const [forwardSearch, setForwardSearch] = useState('');

  const [addressModalOpen, setAddressModalOpen] = useState(false);
  const [addressModalTitle, setAddressModalTitle] = useState('');
  const [addressList, setAddressList] = useState<AddressItem[]>([]);

  // 检查有效期通知
  const checkExpirationNotifications = (info: UserInfo, tunnels: UserTunnel[]) => {
    if (!info) return;
    const notificationKey = `expiration-${info.expTime}-${tunnels.map(t => t.expTime).join(',')}`;
    const lastNotified = localStorage.getItem('lastNotified');
    if (lastNotified === notificationKey) return;

    let hasNotification = false;

    if (info.expTime) {
      const expDate = new Date(info.expTime);
      const now = new Date();
      if (!isNaN(expDate.getTime())) {
        const diffDays = Math.ceil((expDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
        if (diffDays <= 7 && diffDays > 0) {
          hasNotification = true;
          toast(diffDays === 1 ? '账户将于明天过期，请及时续费' : `账户将于${diffDays}天后过期，请及时续费`, {
            icon: '⚠️',
            duration: 6000,
            style: { background: '#f59e0b', color: '#fff' },
          });
        } else if (diffDays <= 0) {
          hasNotification = true;
          toast('账户已过期，请立即续费', {
            icon: '⚠️',
            duration: 8000,
            style: { background: '#ef4444', color: '#fff' },
          });
        }
      }
    }

    tunnels.forEach(tunnel => {
      if (tunnel.expTime) {
        const expDate = new Date(tunnel.expTime);
        const now = new Date();
        if (!isNaN(expDate.getTime())) {
          const diffDays = Math.ceil((expDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
          if (diffDays <= 7 && diffDays > 0) {
            hasNotification = true;
            toast(
              diffDays === 1
                ? `隧道"${tunnel.tunnelName}"将于明天过期`
                : `隧道"${tunnel.tunnelName}"将于${diffDays}天后过期`,
              {
                icon: '⚠️',
                duration: 5000,
                style: { background: '#f59e0b', color: '#fff' },
              },
            );
          } else if (diffDays <= 0) {
            hasNotification = true;
            toast(`隧道"${tunnel.tunnelName}"已过期`, {
              icon: '⚠️',
              duration: 6000,
              style: { background: '#ef4444', color: '#fff' },
            });
          }
        }
      }
    });

    if (hasNotification) {
      localStorage.setItem('lastNotified', notificationKey);
    }
  };

  useEffect(() => {
    setLoading(true);
    setUserInfo({} as UserInfo);
    setUserTunnels([]);
    setForwardList([]);
    setStatisticsFlows([]);
    setFlowSummary({ last24hFlow: 0, monthFlow: 0 });
    setSelectedTunnelId(null);
    setForwardSearch('');

    loadPackageData(false);
    localStorage.setItem('e', '/dashboard');
    const timer = setInterval(() => loadPackageData(true), 60000);
    return () => clearInterval(timer);
  }, []);

  const loadPackageData = async (quiet = false) => {
    if (quiet) setRefreshing(true);
    else setLoading(true);
    try {
      const res = await getUserPackageInfo();
      if (res.code === 0) {
        const data = res.data;
        setUserInfo(data.userInfo || {});
        setUserTunnels(data.tunnelPermissions || []);
        setForwardList(data.forwards || []);
        setStatisticsFlows(data.statisticsFlows || []);
        setFlowSummary({
          last24hFlow: Number(data.last24hFlow ?? data.todayFlow) || 0,
          monthFlow: Number(data.monthFlow) || 0,
        });

        if (!quiet) {
          checkExpirationNotifications(data.userInfo, data.tunnelPermissions || []);
        }
      } else if (!quiet) {
        toast.error(res.msg || '获取套餐信息失败');
      }
    } catch (error) {
      console.error('获取套餐信息失败:', error);
      if (!quiet) toast.error('获取套餐信息失败');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  const UNLIMITED_FLOW_GB = 99000;
  const isUnlimitedFlow = (gb?: number) => !gb || gb >= UNLIMITED_FLOW_GB;
  const isUnlimitedForward = (num?: number) => num === 99999;

  const formatUsedPct = (pct: number): string => {
    if (pct <= 0) return '0%';
    if (pct < 0.01) return '<0.01%';
    if (pct >= 100) return '100%';
    return pct < 1 ? `${pct.toFixed(2)}%` : `${pct.toFixed(1)}%`;
  };

  const formatFlow = (value: number, unit: string = 'bytes'): string => {
    if (unit === 'gb') {
      if (isUnlimitedFlow(value)) return '无限制';
      if (value >= 1024 && value % 1024 === 0) return `${value / 1024} TB`;
      return `${value} GB`;
    }
    if (!value || value <= 0) return '0 B';
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(2)} KB`;
    if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(2)} MB`;
    if (value < 1024 ** 4) return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    return `${(value / (1024 ** 4)).toFixed(2)} TB`;
  };

  const formatNumber = (value: number): string => {
    if (isUnlimitedForward(value)) return '无限制';
    return value.toString();
  };

  const axisFlow = (value: number): string => {
    if (value === 0) return '0';
    if (value < 1024) return `${value}B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)}K`;
    if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)}M`;
    return `${(value / (1024 * 1024 * 1024)).toFixed(1)}G`;
  };

  // 处理 24 小时流量统计数据（固定按北京时间 UTC+8）
  const chartData = useMemo(() => {
    const nowMs = Date.now();
    const hours: string[] = [];
    for (let i = 23; i >= 0; i--) {
      hours.push(formatBeijingHour(nowMs - i * 60 * 60 * 1000));
    }
    const flowMap = new Map<string, number>();
    statisticsFlows.forEach(item => {
      flowMap.set(item.time, item.flow || 0);
    });
    return hours.map(hour => ({
      time: hour,
      flow: flowMap.get(hour) || 0,
    }));
  }, [statisticsFlows]);

  const peakFlow = useMemo(
    () => chartData.reduce((mx, item) => (item.flow > mx ? item.flow : mx), 0),
    [chartData],
  );

  const getExpStatus = (expTime?: string | number) => {
    if (!expTime) {
      return {
        color: 'text-emerald-600 dark:text-emerald-400',
        bg: 'bg-emerald-500/10 border-emerald-500/20',
        text: '永久',
      };
    }
    const now = new Date();
    const expDate = new Date(expTime);
    if (isNaN(expDate.getTime())) {
      return {
        color: 'text-default-500',
        bg: 'bg-default-100 border-default-200',
        text: '无效',
      };
    }
    if (expDate < now) {
      return {
        color: 'text-red-600 dark:text-red-400',
        bg: 'bg-red-500/10 border-red-500/25',
        text: '已过期',
      };
    }
    const diffDays = Math.ceil((expDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
    if (diffDays <= 7) {
      return {
        color: 'text-red-600 dark:text-red-400',
        bg: 'bg-red-500/10 border-red-500/25',
        text: `剩${diffDays}天`,
      };
    }
    if (diffDays <= 30) {
      return {
        color: 'text-amber-600 dark:text-amber-400',
        bg: 'bg-amber-500/12 border-amber-500/25',
        text: `剩${diffDays}天`,
      };
    }
    return {
      color: 'text-emerald-600 dark:text-emerald-400',
      bg: 'bg-emerald-500/10 border-emerald-500/20',
      text: `剩${diffDays}天`,
    };
  };

  const totalUsedFlow = (userInfo.inFlow || 0) + (userInfo.outFlow || 0);
  const flowUnlimited = isUnlimitedFlow(userInfo.flow);
  const flowPct = flowUnlimited
    ? 0
    : userInfo.flow > 0
      ? Math.min((totalUsedFlow / (userInfo.flow * 1024 * 1024 * 1024)) * 100, 100)
      : 0;

  const forwardUnlimited = isUnlimitedForward(userInfo.num);
  const forwardLimit = userInfo.num || 0;
  const forwardPct = forwardUnlimited
    ? 0
    : forwardLimit > 0
      ? Math.min((forwardList.length / forwardLimit) * 100, 100)
      : 0;

  const renderProgressBar = (percentage: number, isUnlimited = false) => {
    const barColor = isUnlimited
      ? 'var(--fz-green)'
      : percentage >= 90
        ? 'var(--fz-red)'
        : percentage >= 75
          ? 'var(--fz-orange)'
          : 'var(--fz-accent)';

    return (
      <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--fz-fill)' }}>
        <div
          className="h-full rounded-full transition-all duration-300"
          style={{
            width: `${isUnlimited ? 100 : Math.min(percentage, 100)}%`,
            background: barColor,
          }}
        />
      </div>
    );
  };

  const calculateTunnelUsedFlow = (tunnel: UserTunnel): number => {
    if (!tunnel) return 0;
    return (tunnel.inFlow || 0) + (tunnel.outFlow || 0);
  };

  const calculateTunnelFlowPercentage = (tunnel: UserTunnel): number => {
    if (isUnlimitedFlow(tunnel.flow)) return 0;
    const totalLimit = (tunnel.flow || 0) * 1024 * 1024 * 1024;
    return totalLimit > 0 ? Math.min((calculateTunnelUsedFlow(tunnel) / totalLimit) * 100, 100) : 0;
  };

  const forwardCountByTunnel = useMemo(() => {
    const m = new Map<number, number>();
    forwardList.forEach(f => {
      m.set(f.tunnelId, (m.get(f.tunnelId) || 0) + 1);
    });
    return m;
  }, [forwardList]);

  const getTunnelUsedForwards = (tunnelId: number): number => forwardCountByTunnel.get(tunnelId) || 0;

  const calculateTunnelForwardPercentage = (tunnel: UserTunnel): number => {
    if (isUnlimitedForward(tunnel.num)) return 0;
    const totalLimit = tunnel.num || 0;
    return totalLimit > 0 ? Math.min((getTunnelUsedForwards(tunnel.tunnelId) / totalLimit) * 100, 100) : 0;
  };

  const formatResetTime = (resetDay?: number): string => {
    if (resetDay === undefined || resetDay === null) return '';
    if (resetDay === 0) return '不重置';

    const p = getBeijingParts(Date.now());
    const currentDay = p.day;

    let daysUntilReset: number;
    if (resetDay > currentDay) {
      daysUntilReset = resetDay - currentDay;
    } else if (resetDay < currentDay) {
      const daysCurMonth = daysInBeijingMonth(p.year, p.month - 1);
      const daysNextMonth = daysInBeijingMonth(p.year, p.month);
      const targetNextDay = Math.min(resetDay, daysNextMonth);
      daysUntilReset = (daysCurMonth - currentDay) + targetNextDay;
    } else {
      daysUntilReset = 0;
    }

    if (daysUntilReset === 0) return '今日重置';
    if (daysUntilReset === 1) return '明日重置';
    return `${daysUntilReset}天后重置`;
  };

  // 当前有效选中的隧道 ID（若该隧道已不存在则自动回退到全部）
  const effectiveTunnelId = useMemo(() => {
    if (selectedTunnelId === null) return null;
    return userTunnels.some(t => t.tunnelId === selectedTunnelId) ? selectedTunnelId : null;
  }, [selectedTunnelId, userTunnels]);

  const selectedTunnel = useMemo(
    () => (effectiveTunnelId === null ? null : userTunnels.find(t => t.tunnelId === effectiveTunnelId) || null),
    [effectiveTunnelId, userTunnels],
  );

  // 右侧「转发配置」联动筛选结果（支持按隧道筛选 + 关键词搜索）
  const filteredForwards = useMemo(() => {
    const q = forwardSearch.trim().toLowerCase();
    return forwardList.filter(f => {
      if (effectiveTunnelId !== null && f.tunnelId !== effectiveTunnelId) return false;
      if (!q) return true;
      return (
        (f.name || '').toLowerCase().includes(q) ||
        (f.tunnelName || '').toLowerCase().includes(q) ||
        (f.inIp || '').toLowerCase().includes(q) ||
        String(f.inPort || '').includes(q) ||
        (f.remoteAddr || '').toLowerCase().includes(q)
      );
    });
  }, [forwardList, effectiveTunnelId, forwardSearch]);

  const formatInAddress = (ipString: string, port: number): string => {
    if (!ipString) return '';
    const items = ipString.split(',').map(item => item.trim()).filter(Boolean);
    if (items.length === 0) return '';

    const firstItem = items[0];
    if (/:\d+$/.test(firstItem)) {
      return items.length === 1 ? firstItem : `${firstItem} (+${items.length - 1})`;
    }
    if (!port) return '';

    const fmtHost = firstItem.includes(':') && !firstItem.startsWith('[') ? `[${firstItem}]` : firstItem;
    return items.length === 1 ? `${fmtHost}:${port}` : `${fmtHost}:${port} (+${items.length - 1})`;
  };

  const formatRemoteAddress = (remoteAddr: string): string => {
    if (!remoteAddr) return '';
    const addresses = remoteAddr.split(',').map(addr => addr.trim()).filter(Boolean);
    if (addresses.length === 0) return '';
    return addresses.length === 1 ? addresses[0] : `${addresses[0]} (+${addresses.length - 1})`;
  };

  const hasMultipleIps = (ipString: string): boolean => {
    if (!ipString) return false;
    return ipString.split(',').map(ip => ip.trim()).filter(Boolean).length > 1;
  };

  const hasMultipleRemoteAddresses = (remoteAddr: string): boolean => {
    if (!remoteAddr) return false;
    return remoteAddr.split(',').map(addr => addr.trim()).filter(Boolean).length > 1;
  };

  const showAddressModal = (ipString: string, port: number, title: string) => {
    if (!ipString) return;
    const items = ipString.split(',').map(item => item.trim()).filter(Boolean);
    if (items.length === 0) return;

    if (items.length === 1) {
      copyToClipboard(formatInAddress(ipString, port));
      return;
    }

    const hasPort = /:\d+$/.test(items[0]);
    const formattedList = hasPort
      ? items.map((item, index) => ({ id: index, ip: item, address: item, copying: false }))
      : items.map((ip, index) => ({
          id: index,
          ip,
          address: ip.includes(':') && !ip.startsWith('[') ? `[${ip}]:${port}` : `${ip}:${port}`,
          copying: false,
        }));

    setAddressList(formattedList);
    setAddressModalTitle(`${title} (${items.length}个)`);
    setAddressModalOpen(true);
  };

  const showRemoteAddressModal = (remoteAddr: string, title: string) => {
    if (!remoteAddr) return;
    const addresses = remoteAddr.split(',').map(addr => addr.trim()).filter(Boolean);
    if (addresses.length === 0) return;

    if (addresses.length === 1) {
      copyToClipboard(addresses[0]);
      return;
    }

    setAddressList(addresses.map((address, index) => ({ id: index, ip: address, address, copying: false })));
    setAddressModalTitle(`${title} (${addresses.length}个)`);
    setAddressModalOpen(true);
  };

  const copyToClipboard = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success('已复制');
    } catch {
      toast.error('复制失败');
    }
  };

  const copyAddress = async (addressItem: AddressItem) => {
    try {
      setAddressList(prev => prev.map(item => (item.id === addressItem.id ? { ...item, copying: true } : item)));
      await copyToClipboard(addressItem.address);
    } finally {
      setAddressList(prev => prev.map(item => (item.id === addressItem.id ? { ...item, copying: false } : item)));
    }
  };

  const copyAllAddresses = async () => {
    if (addressList.length === 0) return;
    await copyToClipboard(addressList.map(item => item.address).join('\n'));
  };

  const calculateForwardBillingFlow = (forward: Forward): number => {
    if (!forward) return 0;
    return (forward.inFlow || 0) + (forward.outFlow || 0);
  };

  if (loading) {
    return (
      <div className="px-3 lg:px-6 flex-grow pt-2 lg:pt-4">
        <div className="flex items-center justify-center h-64">
          <div className="flex items-center gap-3">
            <div className="animate-spin h-5 w-5 border-2 border-gray-200 dark:border-gray-700 border-t-gray-600 dark:border-t-gray-300 rounded-full" />
            <span className="text-default-600">正在加载数据...</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="px-3 lg:px-6 py-2 lg:py-4 space-y-4">
      {/* 顶部四模块：总使用量（含配额） / 转发用量（含配额） / 今日用量（最近24小时） / 本月已用（月初至今） */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3 lg:gap-4 items-stretch">
        {/* 模块 1：总使用量（整合总流量 + 已用流量） */}
        <Card className="fz-card h-full">
          <CardBody className="p-3 lg:p-3.5 flex flex-col justify-between gap-2">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-default-500 truncate">总使用量</p>
                <div className="p-1.5 rounded-[var(--fz-r-cell)] bg-[var(--fz-fill)] text-[var(--fz-green)] flex-shrink-0">
                  <svg className="w-3.5 h-3.5 sm:w-4 sm:h-4" fill="currentColor" viewBox="0 0 20 20">
                    <path d="M5.2 8.6h2v7.9h-2zM2.7 8.6h7L6.2 4.2zM12.8 3.5h2v7.9h-2zM10.3 11.4h7l-3.5 4.4z" />
                  </svg>
                </div>
              </div>
              <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 min-w-0">
                <p
                  className="text-base sm:text-lg lg:text-xl font-bold tabular-nums text-foreground leading-tight"
                  title={formatFlow(totalUsedFlow)}
                >
                  {formatFlow(totalUsedFlow)}
                </p>
                <span className="text-[11px] text-default-500 tabular-nums whitespace-nowrap">
                  / {formatFlow(userInfo.flow, 'gb')}
                </span>
              </div>
            </div>
            <div className="space-y-1">
              {renderProgressBar(flowPct, flowUnlimited)}
              <div className="flex items-center justify-between gap-1 text-[11px] text-default-500 tabular-nums min-h-[15px]">
                {!flowUnlimited ? (
                  <span className="flex-shrink-0">{formatUsedPct(flowPct)}</span>
                ) : (
                  <span />
                )}
                {userInfo.flowResetTime !== undefined && userInfo.flowResetTime !== null && (
                  <span className="truncate">{formatResetTime(userInfo.flowResetTime)}</span>
                )}
              </div>
            </div>
          </CardBody>
        </Card>

        {/* 模块 2：转发用量（整合转发配额 + 已用转发） */}
        <Card className="fz-card h-full">
          <CardBody className="p-3 lg:p-3.5 flex flex-col justify-between gap-2">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-default-500 truncate">转发用量</p>
                <div className="p-1.5 rounded-[var(--fz-r-cell)] bg-[var(--fz-fill)] text-[var(--fz-accent)] flex-shrink-0">
                  <svg className="w-3.5 h-3.5 sm:w-4 sm:h-4" fill="currentColor" viewBox="0 0 20 20">
                    <path
                      fillRule="evenodd"
                      d="M12.586 4.586a2 2 0 112.828 2.828l-3 3a2 2 0 01-2.828 0 1 1 0 00-1.414 1.414 4 4 0 005.656 0l3-3a4 4 0 00-5.656-5.656l-1.5 1.5a1 1 0 101.414 1.414l1.5-1.5zm-5 5a2 2 0 012.828 0 1 1 0 101.414-1.414 4 4 0 00-5.656 0l-3 3a4 4 0 105.656 5.656l1.5-1.5a1 1 0 10-1.414-1.414l-1.5 1.5a2 2 0 11-2.828-2.828l3-3z"
                      clipRule="evenodd"
                    />
                  </svg>
                </div>
              </div>
              <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 min-w-0">
                <p className="text-base sm:text-lg lg:text-xl font-bold tabular-nums text-foreground leading-tight">
                  {forwardList.length}
                </p>
                <span className="text-[11px] text-default-500 tabular-nums whitespace-nowrap">
                  / {formatNumber(forwardLimit)}
                </span>
              </div>
            </div>
            <div className="space-y-1">
              {renderProgressBar(forwardPct, forwardUnlimited)}
              <div className="flex items-center justify-between gap-1 text-[11px] text-default-500 tabular-nums min-h-[15px]">
                {!forwardUnlimited ? (
                  <>
                    <span className="flex-shrink-0">{formatUsedPct(forwardPct)}</span>
                    <span className="truncate">剩余 {Math.max(0, forwardLimit - forwardList.length)}</span>
                  </>
                ) : (
                  <>
                    <span />
                    <span className="truncate">{userTunnels.length} 条隧道</span>
                  </>
                )}
              </div>
            </div>
          </CardBody>
        </Card>

        {/* 模块 3：今日用量（最近 24 小时滚动统计） */}
        <Card className="fz-card h-full">
          <CardBody className="p-3 lg:p-3.5 flex flex-col justify-between gap-2">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-default-500 truncate">今日用量</p>
                <div className="p-1.5 rounded-[var(--fz-r-cell)] bg-[var(--fz-fill)] text-[var(--fz-accent)] flex-shrink-0">
                  <svg className="w-3.5 h-3.5 sm:w-4 sm:h-4" fill="currentColor" viewBox="0 0 20 20">
                    <path
                      fillRule="evenodd"
                      d="M10 18a8 8 0 100-16 8 8 0 000 16zm1-12a1 1 0 10-2 0v4a1 1 0 00.293.707l2.828 2.829a1 1 0 101.415-1.415L11 9.586V6z"
                      clipRule="evenodd"
                    />
                  </svg>
                </div>
              </div>
              <p
                className="text-base sm:text-lg lg:text-xl font-bold tabular-nums text-foreground truncate leading-tight"
                title={formatFlow(flowSummary.last24hFlow)}
              >
                {formatFlow(flowSummary.last24hFlow)}
              </p>
            </div>
            <p className="text-[11px] text-default-500 truncate">最近24小时</p>
          </CardBody>
        </Card>

        {/* 模块 4：本月已用（月初至今） */}
        <Card className="fz-card h-full">
          <CardBody className="p-3 lg:p-3.5 flex flex-col justify-between gap-2">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-default-500 truncate">本月已用</p>
                <div className="p-1.5 rounded-[var(--fz-r-cell)] bg-[var(--fz-fill)] text-[var(--fz-accent)] flex-shrink-0">
                  <svg className="w-3.5 h-3.5 sm:w-4 sm:h-4" fill="currentColor" viewBox="0 0 20 20">
                    <path
                      fillRule="evenodd"
                      d="M6 2a1 1 0 00-1 1v1H4a2 2 0 00-2 2v10a2 2 0 002 2h12a2 2 0 002-2V6a2 2 0 00-2-2h-1V3a1 1 0 10-2 0v1H7V3a1 1 0 00-1-1zm0 5a1 1 0 000 2h8a1 1 0 100-2H6z"
                      clipRule="evenodd"
                    />
                  </svg>
                </div>
              </div>
              <p
                className="text-base sm:text-lg lg:text-xl font-bold tabular-nums text-foreground truncate leading-tight"
                title={formatFlow(flowSummary.monthFlow)}
              >
                {formatFlow(flowSummary.monthFlow)}
              </p>
            </div>
            <p className="text-[11px] text-default-500 truncate">月初至今</p>
          </CardBody>
        </Card>
      </div>

      {/* 24 小时流量统计图表 */}
      <Card className="fz-card">
        <CardHeader className="px-4 py-3">
          <div className="flex items-center justify-between gap-2 w-full">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 min-w-0">
              <h2 className="text-[15px] font-semibold text-foreground truncate">24小时流量统计</h2>
              <span className="text-[11px] text-default-500 tabular-nums whitespace-nowrap">
                峰值 {formatFlow(peakFlow)}/H
              </span>
            </div>
            <Button
              size="sm"
              variant="flat"
              className="h-8 min-w-0 px-3 text-xs flex-shrink-0"
              onPress={() => loadPackageData(true)}
              isLoading={refreshing}
            >
              刷新
            </Button>
          </div>
        </CardHeader>
        <Divider />
        <CardBody className="px-2 pb-3 pt-2">
          {statisticsFlows.length === 0 ? (
            <div className="text-center py-10">
              <svg className="w-10 h-10 text-default-400 mx-auto mb-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={1.5}
                  d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z"
                />
              </svg>
              <p className="text-sm text-default-500">暂无流量统计数据</p>
            </div>
          ) : (
            <div className="h-44 sm:h-52 lg:h-52 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chartData} margin={{ top: 8, right: 12, left: -8, bottom: 4 }} accessibilityLayer={false}>
                  <defs>
                    <linearGradient id="fzUserFlowAreaGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--fz-accent)" stopOpacity={0.32} />
                      <stop offset="100%" stopColor="var(--fz-accent)" stopOpacity={0.01} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--fz-hairline)" vertical={false} syncWithTicks />
                  <XAxis
                    dataKey="time"
                    tick={{ fontSize: 11, fill: 'var(--fz-muted)' }}
                    tickLine={false}
                    tickMargin={6}
                    padding={{ left: 6, right: 6 }}
                    axisLine={{ stroke: 'var(--fz-hairline)', strokeWidth: 1 }}
                    minTickGap={24}
                  />
                  <YAxis
                    tick={{ fontSize: 11, fill: 'var(--fz-muted)' }}
                    tickLine={false}
                    axisLine={false}
                    tickFormatter={axisFlow}
                    width={48}
                    padding={{ top: 10, bottom: 10 }}
                    domain={[0, (dataMax: number) => (dataMax > 0 ? dataMax : 1)]}
                  />
                  <Tooltip
                    content={({ active, payload, label }) =>
                      active && payload && payload.length ? (
                        <div className="fz-card px-3 py-2 text-xs">
                          <p className="text-default-500">{`时间 ${label}`}</p>
                          <p className="font-semibold text-foreground tabular-nums mt-0.5">
                            {formatFlow((payload[0]?.value as number) || 0)}
                          </p>
                        </div>
                      ) : null
                    }
                  />
                  <Area
                    type="monotone"
                    dataKey="flow"
                    baseValue={0}
                    stroke="var(--fz-accent)"
                    strokeWidth={2.2}
                    fill="url(#fzUserFlowAreaGrad)"
                    dot={false}
                    activeDot={{ r: 4, stroke: 'var(--fz-accent)', strokeWidth: 2, fill: 'var(--fz-surface)' }}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </CardBody>
      </Card>

      {/* 下半主区：PC 端左右联动双卡片（左 转发隧道 4/12 + 右 转发配置 8/12），手机端自然堆叠 */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
        {/* 左侧卡片：转发隧道（点击隧道卡片即可联动筛选右侧转发配置） */}
        <Card className="fz-card lg:col-span-5 xl:col-span-4 flex flex-col">
          <CardHeader className="px-4 py-3">
            <div className="flex items-center justify-between gap-2 w-full">
              <div className="flex items-center gap-2 min-w-0">
                <h2 className="text-[15px] font-semibold text-foreground whitespace-nowrap">转发隧道</h2>
                <span className="fz-cell inline-flex items-center justify-center h-[20px] min-w-[22px] px-1.5 text-default-600 text-[11px] leading-none font-semibold tabular-nums whitespace-nowrap">
                  {userTunnels.length}
                </span>
              </div>
              {effectiveTunnelId !== null ? (
                <button
                  type="button"
                  onClick={() => setSelectedTunnelId(null)}
                  className="text-xs text-primary hover:underline font-medium cursor-pointer whitespace-nowrap"
                >
                  查看全部
                </button>
              ) : (
                userTunnels.length > 0 && (
                  <span className="hidden sm:inline text-[11px] text-default-400 truncate">
                    点击筛选
                  </span>
                )
              )}
            </div>
          </CardHeader>
          <Divider />
          <CardBody className="p-2.5 sm:p-3 flex-1">
            {userTunnels.length === 0 ? (
              <div className="flex flex-col items-center justify-center text-center py-12">
                <svg className="w-10 h-10 text-default-400 mb-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={1.5}
                    d="M20 13V6a2 2 0 00-2-2H6a2 2 0 00-2 2v7m16 0v5a2 2 0 01-2 2H6a2 2 0 01-2-2v-5m16 0h-2.586a1 1 0 00-.707.293l-2.414 2.414a1 1 0 01-.707.293h-3.172a1 1 0 01-.707-.293l-2.414-2.414A1 1 0 006.586 13H4"
                  />
                </svg>
                <p className="text-sm text-default-500">暂无转发隧道</p>
              </div>
            ) : (
              <div className="space-y-2 lg:max-h-[540px] lg:overflow-y-auto lg:pr-1">
                {userTunnels.map(tunnel => {
                  const expStatus = getExpStatus(tunnel.expTime);
                  const isSelected = effectiveTunnelId === tunnel.tunnelId;
                  const tUsedFlow = calculateTunnelUsedFlow(tunnel);
                  const tFlowUnlimited = isUnlimitedFlow(tunnel.flow);
                  const tFlowPct = calculateTunnelFlowPercentage(tunnel);
                  const tUsedForwards = getTunnelUsedForwards(tunnel.tunnelId);
                  const tFwdUnlimited = isUnlimitedForward(tunnel.num);
                  const tFwdPct = calculateTunnelForwardPercentage(tunnel);

                  return (
                    <button
                      key={tunnel.id}
                      type="button"
                      onClick={() =>
                        setSelectedTunnelId(prev => (prev === tunnel.tunnelId ? null : tunnel.tunnelId))
                      }
                      aria-pressed={isSelected}
                      className="fz-subcard w-full text-left px-2.5 pb-2.5 pt-0 flex flex-col cursor-pointer transition-all"
                      style={
                        isSelected
                          ? {
                              background: 'var(--fz-accent-soft)',
                              borderColor: 'var(--fz-accent)',
                            }
                          : undefined
                      }
                    >
                      {/* 头部：上下等距严格居中（隧道名称 + 计费方式 + 到期状态） */}
                      <div className="py-2 flex items-center justify-between gap-2 min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0 flex-1">
                          <h3 className="text-sm font-semibold leading-none text-foreground truncate">
                            {tunnel.tunnelName}
                          </h3>
                          <span
                            className={`inline-flex items-center justify-center h-[18px] px-1.5 pb-[1px] rounded-[var(--fz-r-cell)] text-[10px] leading-[1.2] font-medium flex-shrink-0 ${
                              tunnel.tunnelFlow === 1
                                ? 'bg-blue-500/12 text-blue-600 dark:text-blue-300'
                                : 'bg-orange-500/12 text-orange-600 dark:text-orange-300'
                            }`}
                          >
                            {tunnel.tunnelFlow === 1 ? '单向' : '双向'}
                          </span>
                        </div>
                        <span
                          className={`inline-flex items-center justify-center h-[20px] px-2 pb-[1px] rounded-[var(--fz-r-cell)] text-[11px] leading-[1.2] font-medium border whitespace-nowrap flex-shrink-0 ${expStatus.bg} ${expStatus.color}`}
                        >
                          {expStatus.text}
                        </span>
                      </div>

                      {/* 指标双格：流量用量 & 转发用量 */}
                      <div className="grid grid-cols-2 gap-2">
                        <div className="fz-cell px-2.5 py-2 space-y-1.5 min-w-0">
                          <div className="flex items-center justify-between gap-1 text-[11px] text-default-500">
                            <span className="flex-shrink-0">流量</span>
                            {tunnel.flowResetTime !== undefined && tunnel.flowResetTime !== null && (
                              <span className="truncate text-[10px]">{formatResetTime(tunnel.flowResetTime)}</span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-baseline gap-x-1 text-xs tabular-nums leading-tight">
                            <span className="font-semibold text-foreground">{formatFlow(tUsedFlow)}</span>
                            <span className="text-[10px] text-default-500">/ {formatFlow(tunnel.flow, 'gb')}</span>
                          </div>
                          {renderProgressBar(tFlowPct, tFlowUnlimited)}
                        </div>

                        <div className="fz-cell px-2.5 py-2 space-y-1.5 min-w-0">
                          <div className="flex items-center justify-between gap-1 text-[11px] text-default-500">
                            <span className="flex-shrink-0">转发</span>
                            {!tFwdUnlimited && (
                              <span className="text-[10px] tabular-nums">{formatUsedPct(tFwdPct)}</span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-baseline gap-x-1 text-xs tabular-nums leading-tight">
                            <span className="font-semibold text-foreground">{tUsedForwards}</span>
                            <span className="text-[10px] text-default-500">/ {formatNumber(tunnel.num)}</span>
                          </div>
                          {renderProgressBar(tFwdPct, tFwdUnlimited)}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </CardBody>
        </Card>

        {/* 右侧卡片：转发配置（与左侧隧道联动筛选，并支持紧凑搜索） */}
        <Card className="fz-card lg:col-span-7 xl:col-span-8 flex flex-col">
          <CardHeader className="px-4 py-3">
            <div className="flex items-center justify-between gap-2 w-full">
              <div className="flex items-center gap-2 min-w-0">
                <h2 className="text-[15px] font-semibold text-foreground whitespace-nowrap">转发配置</h2>
                <span className="fz-cell inline-flex items-center justify-center h-[20px] min-w-[22px] px-1.5 text-default-600 text-[11px] leading-none font-semibold tabular-nums whitespace-nowrap">
                  {effectiveTunnelId !== null || forwardSearch.trim()
                    ? `${filteredForwards.length} / ${forwardList.length}`
                    : forwardList.length}
                </span>
                {selectedTunnel && (
                  <button
                    type="button"
                    onClick={() => setSelectedTunnelId(null)}
                    title="点击取消隧道筛选"
                    className="hidden sm:inline-flex items-center justify-center gap-1 h-[20px] px-2 pb-[1px] rounded-[var(--fz-r-cell)] text-[11px] leading-[1.2] font-medium cursor-pointer max-w-[160px] transition-colors"
                    style={{
                      background: 'var(--fz-accent-soft)',
                      color: 'var(--fz-accent-text)',
                    }}
                  >
                    <span className="truncate">{selectedTunnel.tunnelName}</span>
                    <span className="flex-shrink-0 leading-none">×</span>
                  </button>
                )}
              </div>
              <CompactSearchInput
                value={forwardSearch}
                onChange={setForwardSearch}
                ariaLabel="搜索转发"
                placeholder="搜索"
              />
            </div>
          </CardHeader>
          <Divider />
          <CardBody className="p-2.5 sm:p-3 flex-1 flex flex-col gap-2.5">
            {/* 移动端快捷隧道切换条（PC 端左侧已有完整隧道列表，无需重复显示） */}
            {userTunnels.length > 1 && (
              <div className="lg:hidden flex items-center gap-1.5 overflow-x-auto pb-0.5 -mx-0.5 px-0.5">
                <button
                  type="button"
                  onClick={() => setSelectedTunnelId(null)}
                  className="px-2.5 py-1 rounded-[var(--fz-r-cell)] text-xs font-medium whitespace-nowrap flex-shrink-0 cursor-pointer transition-colors"
                  style={
                    effectiveTunnelId === null
                      ? {
                          background: 'var(--fz-accent-soft)',
                          color: 'var(--fz-accent-text)',
                          boxShadow: 'inset 0 0 0 1px var(--fz-accent)',
                        }
                      : {
                          background: 'var(--fz-fill-2)',
                          color: 'var(--fz-secondary)',
                          boxShadow: 'inset 0 0 0 1px var(--fz-hairline)',
                        }
                  }
                >
                  全部 ({forwardList.length})
                </button>
                {userTunnels.map(tunnel => {
                  const active = effectiveTunnelId === tunnel.tunnelId;
                  return (
                    <button
                      key={tunnel.id}
                      type="button"
                      onClick={() =>
                        setSelectedTunnelId(prev => (prev === tunnel.tunnelId ? null : tunnel.tunnelId))
                      }
                      className="px-2.5 py-1 rounded-[var(--fz-r-cell)] text-xs font-medium whitespace-nowrap flex-shrink-0 cursor-pointer transition-colors"
                      style={
                        active
                          ? {
                              background: 'var(--fz-accent-soft)',
                              color: 'var(--fz-accent-text)',
                              boxShadow: 'inset 0 0 0 1px var(--fz-accent)',
                            }
                          : {
                              background: 'var(--fz-fill-2)',
                              color: 'var(--fz-secondary)',
                              boxShadow: 'inset 0 0 0 1px var(--fz-hairline)',
                            }
                      }
                    >
                      {tunnel.tunnelName} ({getTunnelUsedForwards(tunnel.tunnelId)})
                    </button>
                  );
                })}
              </div>
            )}

            {forwardList.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center text-center py-12">
                <svg className="w-10 h-10 text-default-400 mb-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M8 9l4-4 4 4m0 6l-4 4-4-4" />
                </svg>
                <p className="text-sm text-default-500">暂无转发配置</p>
              </div>
            ) : filteredForwards.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center text-center py-12 gap-2">
                <p className="text-sm text-default-500">
                  {selectedTunnel
                    ? `隧道「${selectedTunnel.tunnelName}」下暂无匹配的转发配置`
                    : '没有匹配的转发配置'}
                </p>
                <Button
                  size="sm"
                  variant="flat"
                  className="h-7 text-xs"
                  onPress={() => {
                    setSelectedTunnelId(null);
                    setForwardSearch('');
                  }}
                >
                  显示全部转发
                </Button>
              </div>
            ) : (
              <div className="@container w-full lg:max-h-[540px] lg:overflow-y-auto lg:pr-0.5">
                <div className="grid grid-cols-1 @[420px]:grid-cols-2 @[580px]:grid-cols-3 @[740px]:grid-cols-4 gap-2 content-start">
                  {filteredForwards.map(forward => {
                    const inLabel = formatInAddress(forward.inIp, forward.inPort);
                    const outLabel = formatRemoteAddress(forward.remoteAddr);
                    const multiIn = hasMultipleIps(forward.inIp);
                    const multiOut = hasMultipleRemoteAddresses(forward.remoteAddr);
                    const upText = formatFlow(forward.inFlow || 0);
                    const downText = formatFlow(forward.outFlow || 0);
                    const billText = formatFlow(calculateForwardBillingFlow(forward));

                    return (
                      <div key={forward.id} className="fz-subcard px-2 pb-2 pt-0 flex flex-col justify-between gap-1.5 min-w-0">
                        <div className="min-w-0">
                          {/* 标题行：上下等距严格居中（转发名称 + 所属隧道标签） */}
                          <div className="py-2 flex items-center justify-between gap-1.5 min-w-0">
                            <h4 className="font-semibold text-foreground text-xs leading-[1.2] truncate" title={forward.name}>
                              {forward.name}
                            </h4>
                            {effectiveTunnelId === null && forward.tunnelName && (
                              <span
                                className="fz-cell inline-flex items-center justify-center h-[18px] px-1.5 pb-[1px] text-[10px] text-default-500 max-w-[76px] flex-shrink-0"
                                title={forward.tunnelName}
                              >
                                <span className="block truncate leading-[1.2] text-center">
                                  {forward.tunnelName}
                                </span>
                              </span>
                            )}
                          </div>

                          {/* 入站 / 出站地址（地址居中展示，点击即复制或弹窗查看多地址） */}
                          <div className="space-y-1">
                            <button
                              type="button"
                              onClick={() => showAddressModal(forward.inIp, forward.inPort, '入站地址')}
                              title={multiIn ? '点击查看全部入站地址' : `点击复制 ${inLabel}`}
                              className="w-full h-[24px] flex items-center gap-1 px-2 rounded-[var(--fz-r-cell)] bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 transition-colors cursor-pointer min-w-0"
                            >
                              <span className="text-[10px] font-semibold leading-[1.2] pb-[0.5px] opacity-80 flex-shrink-0">入站</span>
                              <code className="font-mono text-[10.5px] leading-[1.2] truncate flex-1 min-w-0 text-center">
                                {inLabel || '-'}
                              </code>
                            </button>

                            <button
                              type="button"
                              onClick={() => showRemoteAddressModal(forward.remoteAddr, '出站地址')}
                              title={multiOut ? '点击查看全部出站地址' : `点击复制 ${outLabel}`}
                              className="w-full h-[24px] flex items-center gap-1 px-2 rounded-[var(--fz-r-cell)] bg-blue-500/10 hover:bg-blue-500/20 text-blue-700 dark:text-blue-300 transition-colors cursor-pointer min-w-0"
                            >
                              <span className="text-[10px] font-semibold leading-[1.2] pb-[0.5px] opacity-80 flex-shrink-0">出站</span>
                              <code className="font-mono text-[10.5px] leading-[1.2] truncate flex-1 min-w-0 text-center">
                                {outLabel || '-'}
                              </code>
                            </button>
                          </div>
                        </div>

                        {/* 双行紧凑流量栏：窄卡下也能完整展示 .XX GB 不截断 */}
                        <div
                          className="pt-1.5 border-t border-[var(--fz-hairline)] space-y-1 text-[10.5px] leading-none tabular-nums"
                          title={`上传 ${upText} · 下载 ${downText} · 总用量 ${billText}`}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="inline-flex items-center gap-0.5 whitespace-nowrap">
                              <span className="text-default-400">↑</span>
                              <span className="font-semibold text-emerald-600 dark:text-emerald-400">{upText}</span>
                            </span>
                            <span className="inline-flex items-center gap-0.5 whitespace-nowrap">
                              <span className="text-default-400">↓</span>
                              <span className="font-semibold text-amber-600 dark:text-amber-400">{downText}</span>
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-default-500">总用量</span>
                            <span className="font-semibold text-primary whitespace-nowrap">{billText}</span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </CardBody>
        </Card>
      </div>

      {/* 地址列表弹窗 */}
      <Modal
        isOpen={addressModalOpen}
        onClose={() => setAddressModalOpen(false)}
        size="2xl"
        scrollBehavior="outside"
        backdrop="blur"
        placement="center"
      >
        <ModalContent>
          <ModalHeader className="text-base">{addressModalTitle}</ModalHeader>
          <ModalBody className="pb-6">
            <div className="mb-4 text-right">
              <Button size="sm" onPress={copyAllAddresses}>
                复制全部
              </Button>
            </div>

            <div className="space-y-2 max-h-60 overflow-y-auto">
              {addressList.map(item => (
                <div
                  key={item.id}
                  className="flex justify-between items-center p-3 border border-default-200 dark:border-default-100 rounded-[var(--fz-r-cell)] gap-2"
                >
                  <code className="text-sm flex-1 min-w-0 break-all text-foreground">{item.address}</code>
                  <Button
                    size="sm"
                    variant="light"
                    isLoading={item.copying}
                    onPress={() => copyAddress(item)}
                  >
                    复制
                  </Button>
                </div>
              ))}
            </div>
          </ModalBody>
        </ModalContent>
      </Modal>
    </div>
  );
}

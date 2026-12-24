import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from "@heroui/button";
import { Card, CardBody, CardHeader } from "@heroui/card";
import { Input } from "@heroui/input";
import { Spinner } from "@heroui/spinner";
import { Divider } from "@heroui/divider";
import { Switch } from "@heroui/switch";
import { Select, SelectItem } from "@heroui/select";
import toast from 'react-hot-toast';
import { updateConfigs } from '@/api';
import AgentUpgradeSettings from '@/components/agent-upgrade-settings';
import BackupSettings from '@/components/backup-settings';
import DnsSettings from '@/components/dns-settings';
import FingerprintSettings from '@/components/fingerprint-settings';
import FlowPolicySettings from '@/components/flow-policy-settings';
import LatencyProbeSettings from '@/components/latency-probe-settings';

import { isAdmin } from '@/utils/auth';
import { getCachedConfigs, clearConfigCache, updateSiteConfig } from '@/config/site';

// 简单的保存图标组件
const SaveIcon = ({ className }: { className?: string }) => (
  <svg
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" />
    <polyline points="17,21 17,13 7,13 7,21" />
    <polyline points="7,3 7,8 15,8" />
  </svg>
);

interface ConfigItem {
  key: string;
  label: string;
  placeholder?: string;
  description?: string;
  type: 'input' | 'switch' | 'select';
  options?: { label: string; value: string; description?: string }[];
  dependsOn?: string; // 依赖的配置项key
  dependsValue?: string; // 依赖的配置项值
}

// 网站配置项定义
const CONFIG_ITEMS: ConfigItem[] = [
  {
    key: 'ip',
    label: '面板后端地址',
    placeholder: '例如 https://panel.example.com 或 IP:PORT',
    description: '用于生成节点一键安装命令：Cloudflare 部署可填 https://你的面板域名（留空时自动使用当前访问域名）；传统 VPS 可填 公网IP:端口',
    type: 'input'
  },
  {
    key: 'app_name',
    label: '应用名称',
    placeholder: '请输入应用名称',
    description: '在浏览器标签页和导航栏显示的应用名称',
    type: 'input'
  }
];

// 初始化时从缓存读取配置，避免闪烁
const getInitialConfigs = (): Record<string, string> => {
  if (typeof window === 'undefined') return {};
  
  const configKeys = ['app_name', 'captcha_enabled', 'captcha_type', 'ip'];
  const initialConfigs: Record<string, string> = {};
  
  try {
    configKeys.forEach(key => {
      const cachedValue = localStorage.getItem('vite_config_' + key);
      if (cachedValue) {
        initialConfigs[key] = cachedValue;
      }
    });
  } catch (error) {
  }
  
  return initialConfigs;
};

export default function ConfigPage() {
  const navigate = useNavigate();
  const initialConfigs = getInitialConfigs();
  const [configs, setConfigs] = useState<Record<string, string>>(initialConfigs);
  const [loading, setLoading] = useState(Object.keys(initialConfigs).length === 0); // 如果有缓存数据，不显示loading
  const [saving, setSaving] = useState(false);
  const [hasChanges, setHasChanges] = useState(false);
  const [originalConfigs, setOriginalConfigs] = useState<Record<string, string>>(initialConfigs);
  const [activeSection, setActiveSection] = useState<string>('cfg-basic');

  // 权限检查
  useEffect(() => {
    if (!isAdmin()) {
      toast.error('权限不足，只有管理员可以访问此页面');
      navigate('/dashboard', { replace: true });
      return;
    }
  }, [navigate]);

  // 加载配置数据（优先从缓存）
  const loadConfigs = async (currentConfigs?: Record<string, string>) => {
    const configsToCompare = currentConfigs || configs;
    const hasInitialData = Object.keys(configsToCompare).length > 0;
    
    // 如果已有缓存数据，不显示loading，静默更新
    if (!hasInitialData) {
      setLoading(true);
    }
    
    try {
      const configData = await getCachedConfigs();
      
      // 只有在数据有变化时才更新
      const hasDataChanged = JSON.stringify(configData) !== JSON.stringify(configsToCompare);
      if (hasDataChanged) {
        setConfigs(configData);
        setOriginalConfigs({ ...configData });
        setHasChanges(false);
      } else {
      }
    } catch (error) {
      // 只有在没有缓存数据时才显示错误
      if (!hasInitialData) {
        toast.error('加载配置出错，请重试');
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // 延迟加载，避免阻塞初始渲染
    const timer = setTimeout(() => {
      loadConfigs(initialConfigs);
    }, 100);

    return () => clearTimeout(timer);
  }, []); // 只在组件挂载时执行一次

  // 处理配置项变更
  const handleConfigChange = (key: string, value: string) => {
    let newConfigs = { ...configs, [key]: value };
    
    // 特殊处理：启用验证码时，如果验证码类型未设置，默认为随机
    if (key === 'captcha_enabled' && value === 'true') {
      if (!newConfigs.captcha_type) {
        newConfigs.captcha_type = 'RANDOM';
      }
    }
    
    setConfigs(newConfigs);
    
    // 检查是否有变更
    const hasChangesNow = Object.keys(newConfigs).some(
      k => newConfigs[k] !== originalConfigs[k]
    ) || Object.keys(originalConfigs).some(
      k => originalConfigs[k] !== newConfigs[k]
    );
    setHasChanges(hasChangesNow);
  };

  // 保存配置
  const handleSave = async () => {
    setSaving(true);
    try {
      const response = await updateConfigs(configs);
      if (response.code === 0) {
        toast.success('配置保存成功');
        
        // 清除所有配置缓存，强制下次重新获取
        clearConfigCache();
        
        // 获取变更的配置项
        const changedKeys = Object.keys(configs).filter(
          key => configs[key] !== originalConfigs[key]
        );
        
        setOriginalConfigs({ ...configs });
        setHasChanges(false);
        
        // 如果应用名称发生变化，立即更新网站配置
        if (changedKeys.includes('app_name')) {
          await updateSiteConfig();
        }
        
        // 触发配置更新事件，通知其他组件
        window.dispatchEvent(new CustomEvent('configUpdated', { 
          detail: { changedKeys } 
        }));
      } else {
        toast.error('保存配置失败: ' + response.msg);
      }
    } catch (error) {
      toast.error('保存配置出错，请重试');
    } finally {
      setSaving(false);
    }
  };



  // 检查配置项是否应该显示（依赖检查）
  const shouldShowItem = (item: ConfigItem): boolean => {
    if (!item.dependsOn || !item.dependsValue) {
      return true;
    }
    return configs[item.dependsOn] === item.dependsValue;
  };

  // 渲染不同类型的配置项
  const renderConfigItem = (item: ConfigItem) => {
    const isChanged = hasChanges && configs[item.key] !== originalConfigs[item.key];
    
    switch (item.type) {
      case 'input':
        return (
          <Input
            value={configs[item.key] || ''}
            onChange={(e) => handleConfigChange(item.key, e.target.value)}
            placeholder={item.placeholder}
            variant="bordered"
            size="md"
            classNames={{
              input: "text-sm",
              inputWrapper: isChanged 
                ? "border-warning-300 data-[hover=true]:border-warning-400" 
                : ""
            }}
          />
        );

      case 'switch':
        return (
          <Switch
            isSelected={configs[item.key] === 'true'}
            onValueChange={(checked) => handleConfigChange(item.key, checked ? 'true' : 'false')}
            color="primary"
            size="md"
            classNames={{
              wrapper: isChanged ? "border-warning-300" : ""
            }}
          >
            <span className="text-sm text-gray-700 dark:text-gray-300">
              {configs[item.key] === 'true' ? '已启用' : '已禁用'}
            </span>
          </Switch>
        );

      case 'select':
        return (
          <Select
            selectedKeys={configs[item.key] ? [configs[item.key]] : []}
            onSelectionChange={(keys) => {
              const selectedKey = Array.from(keys)[0] as string;
              if (selectedKey) {
                handleConfigChange(item.key, selectedKey);
              }
            }}
            placeholder="请选择验证码类型"
            variant="bordered"
            size="md"
            classNames={{
              trigger: isChanged 
                ? "border-warning-300 data-[hover=true]:border-warning-400" 
                : ""
            }}
          >
            {item.options?.map((option) => (
              <SelectItem 
                key={option.value}
                description={option.description}
              >
                {option.label}
              </SelectItem>
            )) || []}
          </Select>
        );

      default:
        return null;
    }
  };

  if (loading) {
    return (
      
        <div className="flex items-center justify-center min-h-[400px]">
          <Spinner size="lg" label="加载配置中..." />
        </div>
      
    );
  }

  const navSections = [
    { id: 'cfg-basic', label: '基本设置', title: '面板地址与站点名称' },
    { id: 'cfg-dns', label: '策略 DNS', title: 'Cloudflare 策略 DNS 与账号域名' },
    { id: 'cfg-flow', label: '流量策略', title: '节点流量上报策略' },
    { id: 'cfg-latency', label: '延迟探测', title: '延迟自动探测间隔' },
    { id: 'cfg-agent', label: '节点更新', title: '节点端远程更新与配置同步' },
    { id: 'cfg-fingerprint', label: '面板指纹', title: '节点安装指纹校验' },
    { id: 'cfg-backup', label: '云端备份', title: '云存储定时与手动备份' },
  ];

  useEffect(() => {
    if (loading || typeof IntersectionObserver === 'undefined') return;
    const ids = ['cfg-basic', 'cfg-dns', 'cfg-flow', 'cfg-latency', 'cfg-agent', 'cfg-fingerprint', 'cfg-backup'];
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible.length > 0) {
          setActiveSection(visible[0].target.id);
        }
      },
      { root: null, rootMargin: '-72px 0px -60% 0px', threshold: 0.05 },
    );
    ids.forEach((id) => {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    });
    return () => observer.disconnect();
  }, [loading]);

  const jumpTo = (id: string) => {
    setActiveSection(id);
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div className="px-3 lg:px-6 py-3 lg:py-4 max-w-4xl mx-auto w-full space-y-5">
      {/* 快速定位分区栏（手机端 3+4 满宽两行无留白，桌面端 7 列单行均分） */}
      <Card className="fz-card">
        <CardBody className="p-2">
          <nav aria-label="配置分区导航" className="grid grid-cols-12 sm:grid-cols-7 gap-1.5 w-full">
            {navSections.map((sec, idx) => {
              const active = activeSection === sec.id;
              const mobileSpan = idx < 3 ? 'col-span-4' : 'col-span-3';
              return (
                <button
                  key={sec.id}
                  type="button"
                  title={sec.title}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => jumpTo(sec.id)}
                  className={`${mobileSpan} sm:col-span-1 h-9 px-2 text-xs sm:text-[13px] transition-all cursor-pointer truncate flex items-center justify-center hover:text-foreground`}
                  style={{
                    borderRadius: 'var(--fz-r-cell)',
                    background: active ? 'var(--fz-accent-soft)' : 'var(--fz-fill-2)',
                    color: active ? 'var(--fz-accent-text)' : 'var(--fz-secondary)',
                    fontWeight: active ? 600 : 500,
                    boxShadow: active
                      ? 'inset 0 0 0 1px var(--fz-accent)'
                      : 'inset 0 0 0 1px var(--fz-hairline)',
                  }}
                >
                  {sec.label}
                </button>
              );
            })}
          </nav>
        </CardBody>
      </Card>

      <div id="cfg-basic" className="scroll-mt-16">
      <Card className="fz-card">
        <CardHeader className="px-5 py-4">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 w-full">
            <div className="min-w-0 flex-1">
              <h2 className="text-[16px] font-semibold text-foreground">基本设置</h2>
              <p className="text-xs text-default-500 mt-0.5">
                配置面板地址与站点名称，影响节点安装命令及浏览器标题
              </p>
            </div>
            <div className="flex items-center gap-2 flex-shrink-0 self-end sm:self-center">
              <Button
                size="sm"
                color="primary"
                className="whitespace-nowrap"
                startContent={<SaveIcon className="w-3.5 h-3.5" />}
                onPress={handleSave}
                isLoading={saving}
                isDisabled={!hasChanges}
              >
                {saving ? '保存中...' : '保存配置'}
              </Button>
            </div>
          </div>
        </CardHeader>

        <Divider />

        <CardBody className="px-5 py-5 space-y-5">
          {CONFIG_ITEMS.map((item, index) => {
            if (!shouldShowItem(item)) {
              return null;
            }
            const remainingItems = CONFIG_ITEMS.slice(index + 1).filter(shouldShowItem);
            const isLastItem = remainingItems.length === 0;

            return (
              <div key={item.key} className="space-y-2.5">
                <div className="flex flex-col gap-0.5">
                  <label className="text-sm font-medium text-foreground">
                    {item.label}
                  </label>
                  {item.description && (
                    <p className="text-xs text-default-500">
                      {item.description}
                    </p>
                  )}
                </div>

                {renderConfigItem(item)}

                {!isLastItem && <Divider className="mt-4" />}
              </div>
            );
          })}
        </CardBody>
      </Card>
      </div>

      {hasChanges && (
        <Card className="fz-card border-warning-500/40 bg-warning-500/10">
          <CardBody className="px-4 py-2.5">
            <div className="flex items-center gap-2 text-warning-600 dark:text-warning-400">
              <div className="w-2 h-2 bg-warning-500 rounded-full animate-pulse" />
              <span className="text-xs font-medium">
                检测到基本设置变更，请点击右上角「保存配置」生效
              </span>
            </div>
          </CardBody>
        </Card>
      )}

      {/* 策略 DNS（Cloudflare 域名管理） */}
      <div id="cfg-dns" className="scroll-mt-16">
        <DnsSettings />
      </div>

      {/* 节点流量上报策略 */}
      <div id="cfg-flow" className="scroll-mt-16">
        <FlowPolicySettings />
      </div>

      {/* 延迟自动探测间隔 */}
      <div id="cfg-latency" className="scroll-mt-16">
        <LatencyProbeSettings />
      </div>

      {/* 节点端远程更新 & 配置同步 */}
      <div id="cfg-agent" className="scroll-mt-16">
        <AgentUpgradeSettings />
      </div>

      {/* 面板指纹 & 云存储备份 */}
      <div id="cfg-fingerprint" className="scroll-mt-16">
        <FingerprintSettings />
      </div>

      <div id="cfg-backup" className="scroll-mt-16">
        <BackupSettings />
      </div>
    </div>
  );
} 
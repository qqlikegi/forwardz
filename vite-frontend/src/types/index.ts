import { SVGProps } from "react";

export type IconSvgProps = SVGProps<SVGSVGElement> & {
  size?: number;
};

// 用户管理相关类型
export interface User {
  id: number;
  name?: string;
  user: string;
  pwd?: string;
  status: number; // 1-正常, 0-禁用
  flow: number; // 流量限制(GB)
  num: number; // 转发数量
  expTime?: number; // 过期时间戳
  flowResetTime?: number; // 流量重置日期(1-31号)
  speedLimit?: number; // 全局限速上限(Mbps，0表示不限速)
  createdTime?: number; // 创建时间戳
  inFlow?: number; // 下载流量(字节)
  outFlow?: number; // 上传流量(字节)
}

export interface UserForm {
  id?: number;
  name?: string;
  user: string;
  pwd?: string;
  status: number;
  flow: number;
  num: number;
  expTime: Date | null;
  flowResetTime: number;
  speedLimit: number;
}

export interface UserTunnel {
  id: number;
  userId: number;
  tunnelId: number;
  tunnelName: string;
  status: number; // 1-正常, 0-禁用
  flow: number; // 流量限制(GB)
  num: number; // 转发数量
  expTime: number; // 过期时间戳
  flowResetTime: number; // 流量重置日期
  speedId?: number | null; // 兼容字段
  speed?: number | null; // 当前生效限速(Mbps)
  speedLimitName?: string; // 当前生效限速展示文本
  inFlow?: number; // 下载流量(字节)
  outFlow?: number; // 上传流量(字节)
  tunnelFlow?: number; // 隧道流量计算类型(1-单向, 2-双向)
}

export interface UserTunnelForm {
  tunnelId: number | null;
  flow: number;
  num: number;
  expTime: Date | null;
  flowResetTime: number;
}

export interface Tunnel {
  id: number;
  name: string;
  entryNodeId: number;
  exitNodeId: number;
  entryNodeName?: string;
  exitNodeName?: string;
  status?: number;
  flow?: number; // 流量计算类型
}

export interface SpeedLimitUserOption {
  id: number;
  user: string;
  roleId: number; // 0-管理员
  speedLimit: number; // 全局限速上限(Mbps，0-不限速)
  status: number;
  expTime: number;
}

export interface TunnelSpeedRuleItem {
  id: number;
  tunnelId: number;
  userId: number;
  userName: string;
  roleId: number;
  userGlobalSpeed: number;
  speed: number;
  effectiveSpeed: number;
  cappedByGlobal: boolean;
  expireTime: number; // UTC ms，0 表示永久
}

export interface TunnelSpeedCard {
  tunnelId: number;
  tunnelName: string;
  tunnelType: number; // 1-端口转发, 2-隧道转发
  tunnelStatus: number;
  rules: TunnelSpeedRuleItem[];
}

export interface Pagination {
  current: number;
  size: number;
  total: number;
}

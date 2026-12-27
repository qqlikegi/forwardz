import type { ChainTunnelRow, PanelDB } from "../db/queries";
import { parsePorts } from "./validation";

/** 依赖 TLS/HTTPS 伪装、优先使用 443 端口的隧道通信协议 */
export const TLS_443_PROTOCOLS = new Set(["anytls", "tls", "mtls", "wss", "mwss"]);

/**
 * 隧道通信高可靠随机端口段：
 * - 避开 1–9999 特权与高频扫描/常见服务端口（如 1000/1080/3306/6379/8080 等）
 * - 避开 Linux 默认临时出站端口段 ip_local_port_range (32768–60999)，防止大流量中转时端口撞车
 */
export const RELIABLE_TUNNEL_PORT_MIN = 10000;
export const RELIABLE_TUNNEL_PORT_MAX = 32767;

const AVOID_TUNNEL_PORTS = new Set([10086, 11211, 25565, 27017, 27018, 27019]);

export function normalizeProtocol(proto: string | null | undefined): string {
  return (proto ?? "").trim().toLowerCase();
}

export function isTls443Protocol(proto: string | null | undefined): boolean {
  return TLS_443_PROTOCOLS.has(normalizeProtocol(proto));
}

/** 是否属于可复用 443 端口的出口监听（仅出口 chainType=3 且端口 443 且为 TLS 族协议） */
export function isSharedExit443(ct: Pick<ChainTunnelRow, "chainType" | "port" | "protocol">): boolean {
  return ct.chainType === 3 && ct.port === 443 && isTls443Protocol(ct.protocol);
}

/** 出口/中转隧道监听服务名：可复用 443 出口使用共享名，其余沿用 `{tunnelId}_tls` */
export function chainServiceName(ct: Pick<ChainTunnelRow, "tunnelId" | "chainType" | "port" | "protocol">): string {
  if (isSharedExit443(ct)) {
    return `shared_443_${normalizeProtocol(ct.protocol)}_tls`;
  }
  return `${ct.tunnelId}_tls`;
}

/**
 * 判断该节点是否允许隧道通信使用 443 端口：
 * - 显式包含 443（如 `443,1000-65535`、`1-65535`）
 * - 或使用默认的宽通用范围（如新建节点默认 `1000-65535`：起始 <= 1024 且上限 >= 60000）
 * - 若用户刻意把节点限定在窄自定义段（如 NAT 机 `20000-20100`），则尊重范围不强用 443
 */
export function isPort443Eligible(portRangeStr: string, parsedPorts?: readonly number[]): boolean {
  const ports = parsedPorts ?? parsePorts(portRangeStr);
  if (ports.length === 0) return false;
  if (ports.includes(443)) return true;
  return ports[0] <= 1024 && ports[ports.length - 1] >= 60000;
}

/** 判断 Agent 返回的报错是否属于操作系统端口占用 / 绑定权限不足 */
export function isBindConflictError(msg: string | null | undefined): boolean {
  const s = (msg ?? "").toLowerCase();
  if (!s) return false;
  return (
    s.includes("address already in use") ||
    s.includes("permission denied") ||
    s.includes("bind:") ||
    s.includes("cannot assign requested address") ||
    s.includes("only one usage of each socket address")
  );
}

export interface Port443Reservation {
  chainType: number;
  protocol: string;
}

/**
 * 查询节点上排除指定隧道后的已占用端口集合（含所有转发端口和其他隧道通信端口）
 */
export function usedPortsExcludingTunnel(
  db: PanelDB,
  nodeId: number,
  excludeTunnelId = 0,
): Set<number> {
  const used = new Set<number>();
  for (const fp of db.listForwardPorts("WHERE node_id = ?", nodeId)) {
    if (fp.port > 0) used.add(fp.port);
  }
  for (const ct of db.listChains("WHERE node_id = ? AND port IS NOT NULL", nodeId)) {
    if (excludeTunnelId > 0 && ct.tunnelId === excludeTunnelId) continue;
    if (ct.port !== null && ct.port > 0) used.add(ct.port);
  }
  return used;
}

/**
 * 检查节点上能否使用 443 作为隧道通信端口（含同协议出口复用兼容判断）：
 * - 任何转发端口占用 443 => 不可用
 * - 无人占用 443 => 可用（出口或中转跳均可）
 * - 已有隧道占用 443 => 仅当新旧双方均为出口（chainType=3）且协议一致时允许复用共享监听
 */
export function canUsePort443OnNode(
  db: PanelDB,
  nodeId: number,
  chainType: number,
  protocol: string | null | undefined,
  excludeTunnelId = 0,
  reserved443?: Map<number, Port443Reservation[]>,
): boolean {
  const proto = normalizeProtocol(protocol);
  if (!isTls443Protocol(proto)) return false;

  // 若入口转发规则已占用 443，严禁冲突
  for (const fp of db.listForwardPorts("WHERE node_id = ? AND port = 443", nodeId)) {
    if (fp.port === 443) return false;
  }

  const occupants: Port443Reservation[] = [];
  for (const ct of db.listChains("WHERE node_id = ? AND port = 443", nodeId)) {
    if (excludeTunnelId > 0 && ct.tunnelId === excludeTunnelId) continue;
    occupants.push({ chainType: ct.chainType, protocol: normalizeProtocol(ct.protocol) });
  }
  const extra = reserved443?.get(nodeId);
  if (extra) {
    occupants.push(...extra);
  }

  if (occupants.length === 0) return true;
  if (chainType !== 3) return false;
  return occupants.every((o) => o.chainType === 3 && o.protocol === proto);
}

function randomIndex(length: number): number {
  if (length <= 1) return 0;
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] % length;
}

/**
 * 从可用端口列表中随机挑选高可靠端口（绝不从起始端口递增）：
 * Tier 1: 10000–32767 且非高频扫描/冲突端口
 * Tier 2: >= 1024 且非高频扫描/冲突端口
 * Tier 3: 其余任意空闲端口
 */
export function pickRandomReliablePort(
  parsedPorts: readonly number[],
  usedPorts: ReadonlySet<number>,
  excludePorts?: ReadonlySet<number>,
): number | null {
  const free: number[] = [];
  for (const p of parsedPorts) {
    if (p <= 0 || p > 65535) continue;
    if (usedPorts.has(p)) continue;
    if (excludePorts?.has(p)) continue;
    free.push(p);
  }
  if (free.length === 0) return null;

  const tier1 = free.filter(
    (p) => p >= RELIABLE_TUNNEL_PORT_MIN && p <= RELIABLE_TUNNEL_PORT_MAX && !AVOID_TUNNEL_PORTS.has(p),
  );
  if (tier1.length > 0) {
    return tier1[randomIndex(tier1.length)];
  }

  const tier2 = free.filter((p) => p >= 1024 && !AVOID_TUNNEL_PORTS.has(p));
  if (tier2.length > 0) {
    return tier2[randomIndex(tier2.length)];
  }

  return free[randomIndex(free.length)];
}

export interface AllocateTunnelPortOptions {
  db: PanelDB;
  nodeId: number;
  nodePortRange: string;
  parsedPorts?: readonly number[];
  chainType: number;
  protocol: string | null | undefined;
  usedPorts: ReadonlySet<number>;
  excludeTunnelId?: number;
  excludePorts?: ReadonlySet<number>;
  reserved443?: Map<number, Port443Reservation[]>;
}

/**
 * 仅用于隧道通信端口（中转跳 chainType=2 / 出口 chainType=3）分配，绝不用于入口转发端口：
 * 1. TLS 加密类协议（AnyTLS/TLS/MTLS/WSS/MWSS）优先尝试 443（支持同协议出口复用）
 * 2. 443 不可用/被占用时，从高可靠端口池随机抽取，不再从起始端口递增
 */
export function allocateTunnelChainPort(opts: AllocateTunnelPortOptions): number | null {
  const parsed = opts.parsedPorts ?? parsePorts(opts.nodePortRange);
  const exclude = opts.excludePorts;

  if (
    isTls443Protocol(opts.protocol) &&
    !exclude?.has(443) &&
    isPort443Eligible(opts.nodePortRange, parsed) &&
    canUsePort443OnNode(
      opts.db,
      opts.nodeId,
      opts.chainType,
      opts.protocol,
      opts.excludeTunnelId ?? 0,
      opts.reserved443,
    )
  ) {
    return 443;
  }

  return pickRandomReliablePort(parsed, opts.usedPorts, exclude);
}

/**
 * 编辑隧道时判断旧隧道通信端口是否应保留：
 * - 已是 443 且兼容 => 保留 443
 * - 旧端口是高位端口 (>= 10000) 且仍在范围内，且未刚从明文协议切换为 TLS 加密协议 => 保留（避免无意义换口）
 * - 旧端口是早期低位递增端口 (< 10000，如 1000/1001) 且新协议为 TLS 加密协议、节点具备 443 或高位端口 => 升级为 443/随机高端口
 */
export function shouldKeepExistingTunnelPort(opts: {
  oldPort: number;
  oldProtocol: string | null | undefined;
  newProtocol: string | null | undefined;
  chainType: number;
  nodePortRange: string;
  parsedPorts: readonly number[];
  inRange: ReadonlySet<number>;
  usedWithoutSelf: ReadonlySet<number>;
  canUse443: boolean;
}): boolean {
  const { oldPort, oldProtocol, newProtocol, nodePortRange, parsedPorts, inRange, usedWithoutSelf, canUse443 } = opts;
  if (oldPort <= 0) return false;

  const newIsTls = isTls443Protocol(newProtocol);
  const oldIsTls = isTls443Protocol(oldProtocol);
  const eligible443 = isPort443Eligible(nodePortRange, parsedPorts);

  if (oldPort === 443) {
    return newIsTls && eligible443 && canUse443;
  }

  if (!inRange.has(oldPort) || usedWithoutSelf.has(oldPort)) {
    return false;
  }

  if (newIsTls) {
    // 刚从非加密协议切到 AnyTLS/TLS 等加密协议且 443 可用：自动升级到 443
    if (!oldIsTls && eligible443 && canUse443) {
      return false;
    }
    // 历史低位递增端口（如 1000/1001）：当节点具备 443 或 10000–32767 高位池时，借编辑机会迁移到 443 / 随机高位端口
    if (oldPort < RELIABLE_TUNNEL_PORT_MIN) {
      if (eligible443 && canUse443) return false;
      const hasReliableTier = parsedPorts.some(
        (p) =>
          p >= RELIABLE_TUNNEL_PORT_MIN &&
          p <= RELIABLE_TUNNEL_PORT_MAX &&
          !AVOID_TUNNEL_PORTS.has(p) &&
          !usedWithoutSelf.has(p),
      );
      if (hasReliableTier) return false;
    }
  }

  return true;
}

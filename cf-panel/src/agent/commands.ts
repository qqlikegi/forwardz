import { sha256Hex } from "../crypto";
import type { ChainTunnelRow, ForwardRow, NodeRow, TunnelRow } from "../db/queries";
import { chainServiceName, isSharedExit443 } from "../utils/tunnel-port";
import { processServerAddress, speedToLimitRate, speedToMBps } from "../utils/validation";

export interface AgentResult {
  msg: string;
  data?: Record<string, unknown>;
}

export interface AgentMessenger {
  sendMsg(nodeId: number, data: unknown, typ: string): Promise<AgentResult>;
  nodeOnline(nodeId: number): boolean;
}

export function resultOk(r: AgentResult | null | undefined): boolean {
  return r != null && r.msg === "OK";
}

export function okIf(r: AgentResult, contains: string): AgentResult {
  if (r.msg.includes(contains)) {
    return { ...r, msg: "OK" };
  }
  return r;
}

export function nodeIface(n: NodeRow | undefined | null): string {
  return (n?.interfaceName ?? "").trim();
}

export function limiterData(name: string | number, rate: string): Record<string, unknown> {
  const trimmed = rate.trim();
  const token = /[a-zA-Z]$/.test(trimmed) ? trimmed : `${trimmed}MB`;
  return {
    name: String(name),
    limits: [`$ ${token} ${token}`],
  };
}

export async function agentAddLimiter(
  m: AgentMessenger,
  nodeId: number,
  name: string | number,
  rate: string,
): Promise<AgentResult> {
  return okIf(await m.sendMsg(nodeId, limiterData(name, rate), "AddLimiters"), "exists");
}

export async function agentUpdateLimiter(
  m: AgentMessenger,
  nodeId: number,
  name: string | number,
  rate: string,
): Promise<AgentResult> {
  const r = await m.sendMsg(
    nodeId,
    { limiter: String(name), data: limiterData(name, rate) },
    "UpdateLimiters",
  );
  if (r.msg.includes("not found")) {
    return agentAddLimiter(m, nodeId, name, rate);
  }
  return r;
}

export async function agentDeleteLimiter(
  m: AgentMessenger,
  nodeId: number,
  name: string | number,
): Promise<AgentResult> {
  return okIf(await m.sendMsg(nodeId, { limiter: String(name) }, "DeleteLimiters"), "not found");
}

export const CHAIN_FAIL_TIMEOUT_NS = 30_000_000_000; // 30s in nanoseconds
export const FORWARD_FAIL_TIMEOUT = "30s";
export const SERVICE_DIAL_TIMEOUT = "2500ms";
export const HANDSHAKE_TIMEOUT = "2500ms";
export const MUX_KEEPALIVE_INTERVAL = "5s";
export const MUX_KEEPALIVE_TIMEOUT = "15s";

const MUX_PROTOCOLS = new Set(["mtls", "mwss", "mtcp"]);
const HANDSHAKE_PROTOCOLS = new Set(["tls", "anytls", "wss", "ws", "mtls", "mwss", "mtcp"]);

/** 为 AnyTLS 隧道每一跳派生唯一且确定的认证密钥（入口与出口独立计算一致，且不暴露节点原始 secret） */
export function anytlsPassword(tunnelId: number, nodeSecret: string | null | undefined): string {
  return sha256Hex(`forwardz-anytls:${tunnelId}:${nodeSecret ?? ""}`).slice(0, 32);
}

/** 结合是否共享出口 443 派生 AnyTLS 认证密钥：共享 443 出口按节点密钥派生，保证多隧道无冲突复用 */
export function anytlsPasswordForChain(
  ct: Pick<ChainTunnelRow, "tunnelId" | "chainType" | "port" | "protocol">,
  nodeSecret: string | null | undefined,
): string {
  if (isSharedExit443(ct)) {
    return sha256Hex(`forwardz-anytls:shared:443:${nodeSecret ?? ""}`).slice(0, 32);
  }
  return anytlsPassword(ct.tunnelId, nodeSecret);
}

/** 根据下一跳节点数量计算自动故障切换重试次数（单节点不重试，多节点最多重试 3 次） */
export function chainRetries(nextCount: number): number {
  if (nextCount <= 1) return 0;
  return Math.min(nextCount - 1, 3);
}

export function chainData(
  nodeId: number,
  next: ChainTunnelRow[],
  nodes: Map<number, NodeRow>,
): Record<string, unknown> {
  const hopNodes = next.map((ct) => {
    const n = nodes.get(ct.nodeId)!;
    const proto = ct.protocol ?? "";
    const dialer: Record<string, unknown> = { type: proto };
    const dialerMeta: Record<string, unknown> = {};
    if (HANDSHAKE_PROTOCOLS.has(proto)) {
      dialerMeta.handshakeTimeout = HANDSHAKE_TIMEOUT;
    }
    if (MUX_PROTOCOLS.has(proto)) {
      dialerMeta["mux.keepaliveInterval"] = MUX_KEEPALIVE_INTERVAL;
      dialerMeta["mux.keepaliveTimeout"] = MUX_KEEPALIVE_TIMEOUT;
    }
    if (proto === "anytls") {
      dialerMeta.password = anytlsPasswordForChain(ct, n.secret);
    }
    if (Object.keys(dialerMeta).length > 0) {
      dialer.metadata = dialerMeta;
    }
    return {
      name: `node_${ct.nodeId}`,
      addr: processServerAddress(`${n.serverIp}:${ct.port ?? 0}`),
      connector: { type: "relay" },
      dialer,
    };
  });
  const first = next[0];
  const hop: Record<string, unknown> = {
    name: `hop_${first.tunnelId}`,
    selector: {
      strategy: first.strategy || "round",
      maxFails: 1,
      failTimeout: CHAIN_FAIL_TIMEOUT_NS,
    },
    nodes: hopNodes,
  };
  const selfIface = nodeIface(nodes.get(nodeId));
  if (selfIface) {
    hop.interface = selfIface;
  }
  return {
    name: `chains_${first.tunnelId}`,
    hops: [hop],
  };
}

export async function agentAddChains(
  m: AgentMessenger,
  nodeId: number,
  next: ChainTunnelRow[],
  nodes: Map<number, NodeRow>,
): Promise<AgentResult> {
  return okIf(await m.sendMsg(nodeId, chainData(nodeId, next, nodes), "AddChains"), "exists");
}

export async function agentDeleteChains(
  m: AgentMessenger,
  nodeId: number,
  name: string,
): Promise<AgentResult> {
  return okIf(await m.sendMsg(nodeId, { chain: name }, "DeleteChains"), "not found");
}

export function chainServiceData(
  nodeId: number,
  ct: ChainTunnelRow,
  nodes: Map<number, NodeRow>,
  retries = 0,
): Record<string, unknown> {
  const n = nodes.get(ct.nodeId)!;
  const proto = ct.protocol ?? "";
  const listener: Record<string, unknown> = { type: proto };
  const listenerMeta: Record<string, unknown> = {};
  if (MUX_PROTOCOLS.has(proto)) {
    listenerMeta["mux.keepaliveInterval"] = MUX_KEEPALIVE_INTERVAL;
    listenerMeta["mux.keepaliveTimeout"] = MUX_KEEPALIVE_TIMEOUT;
  }
  if (proto === "anytls") {
    listenerMeta.password = anytlsPasswordForChain(ct, n.secret);
  }
  if (Object.keys(listenerMeta).length > 0) {
    listener.metadata = listenerMeta;
  }
  const svc: Record<string, unknown> = {
    name: chainServiceName(ct),
    addr: `${n.tcpListenAddr}:${ct.port ?? 0}`,
    listener,
  };
  const meta: Record<string, unknown> = {};
  const selfIface = nodeIface(nodes.get(nodeId));
  if (ct.chainType === 3 && selfIface) {
    meta.interface = selfIface;
  }
  if (ct.chainType === 2) {
    meta.dialTimeout = SERVICE_DIAL_TIMEOUT;
  }
  if (Object.keys(meta).length > 0) {
    svc.metadata = meta;
  }
  const handler: Record<string, unknown> = { type: "relay" };
  if (ct.chainType === 2) {
    handler.chain = `chains_${ct.tunnelId}`;
    if (retries > 0) {
      handler.retries = retries;
    }
  }
  svc.handler = handler;
  return svc;
}

export async function agentAddChainService(
  m: AgentMessenger,
  nodeId: number,
  ct: ChainTunnelRow,
  nodes: Map<number, NodeRow>,
  retries = 0,
): Promise<AgentResult> {
  return okIf(
    await m.sendMsg(nodeId, [chainServiceData(nodeId, ct, nodes, retries)], "AddService"),
    "exists",
  );
}

export function forwarderData(remoteAddr: string, strategy: string): Record<string, unknown> {
  const nodes = remoteAddr.split(",").map((addr, i) => ({
    name: `node_${i + 1}`,
    addr,
  }));
  return {
    nodes,
    selector: {
      strategy: strategy || "fifo",
      maxFails: 1,
      failTimeout: FORWARD_FAIL_TIMEOUT,
    },
  };
}

export function forwardServicesData(
  name: string,
  limiter: string | number | null,
  node: NodeRow,
  f: ForwardRow,
  port: number,
  tunnel: TunnelRow,
  retries = 0,
): Record<string, unknown>[] {
  const services: Record<string, unknown>[] = [];
  for (const proto of ["tcp", "udp"] as const) {
    const listenAddr = proto === "udp" ? node.udpListenAddr : node.tcpListenAddr;
    const svc: Record<string, unknown> = {
      name: `${name}_${proto}`,
      addr: `${listenAddr}:${port}`,
    };
    const meta: Record<string, unknown> = { dialTimeout: SERVICE_DIAL_TIMEOUT };
    const iface = nodeIface(node);
    if (tunnel.type === 1 && iface) {
      meta.interface = iface;
    }
    svc.metadata = meta;
    if (limiter !== null) {
      svc.limiter = String(limiter);
    }
    const handler: Record<string, unknown> = { type: proto };
    if (tunnel.type === 2) {
      handler.chain = `chains_${f.tunnelId}`;
      if (retries > 0) {
        handler.retries = retries;
      }
    }
    svc.handler = handler;
    const listener: Record<string, unknown> = { type: proto };
    if (proto === "udp") {
      listener.metadata = { keepAlive: true };
    }
    svc.listener = listener;
    svc.forwarder = forwarderData(f.remoteAddr, f.strategy);
    services.push(svc);
  }
  return services;
}

export async function agentAddOrUpdateService(
  m: AgentMessenger,
  name: string,
  limiter: string | number | null,
  node: NodeRow,
  f: ForwardRow,
  port: number,
  tunnel: TunnelRow,
  method: "AddService" | "UpdateService",
  retries = 0,
): Promise<AgentResult> {
  return okIf(
    await m.sendMsg(
      node.id,
      forwardServicesData(name, limiter, node, f, port, tunnel, retries),
      method,
    ),
    "exists",
  );
}

export function forwardServiceNames(name: string): string[] {
  return [`${name}_tcp`, `${name}_udp`];
}

export async function agentDeleteService(
  m: AgentMessenger,
  nodeId: number,
  services: string[],
): Promise<AgentResult> {
  return okIf(await m.sendMsg(nodeId, { services }, "DeleteService"), "not found");
}

export async function agentPauseResume(
  m: AgentMessenger,
  nodeId: number,
  name: string,
  method: "PauseService" | "ResumeService",
): Promise<AgentResult> {
  return m.sendMsg(nodeId, { services: forwardServiceNames(name) }, method);
}

export { speedToLimitRate, speedToMBps };

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
)

// 下发给节点端的配置，名称规则与 CF 面板保持一致：
//   转发服务  {forwardId}_{userId}_{userTunnelId}_{tcp|udp}
//   隧道服务  {tunnelId}_tls      转发链  chains_{tunnelId}      限速器  u_{userId} / u_{userId}_t_{tunnelId}

func okIf(r *AgentResult, contains string) *AgentResult {
	if strings.Contains(r.Msg, contains) {
		r.Msg = "OK"
	}
	return r
}

func limiterData(name string, rate string) map[string]any {
	token := strings.TrimSpace(rate)
	if len(token) > 0 {
		last := token[len(token)-1]
		if !((last >= 'a' && last <= 'z') || (last >= 'A' && last <= 'Z')) {
			token += "MB"
		}
	}
	return map[string]any{
		"name":   name,
		"limits": []string{"$ " + token + " " + token},
	}
}

func agentAddLimiter(nodeID int64, name, rate string) *AgentResult {
	return okIf(sendMsg(nodeID, limiterData(name, rate), "AddLimiters"), "exists")
}

func agentUpdateLimiter(nodeID int64, name, rate string) *AgentResult {
	r := sendMsg(nodeID, map[string]any{"limiter": name, "data": limiterData(name, rate)}, "UpdateLimiters")
	if strings.Contains(r.Msg, "not found") {
		return agentAddLimiter(nodeID, name, rate)
	}
	return r
}

func agentDeleteLimiter(nodeID int64, name string) *AgentResult {
	return okIf(sendMsg(nodeID, map[string]any{"limiter": name}, "DeleteLimiters"), "not found")
}

const (
	chainFailTimeoutNs   = int64(30000000000) // 30 秒（纳秒）
	forwardFailTimeout   = "30s"
	serviceDialTimeout   = "2500ms"
	handshakeTimeout     = "2500ms"
	muxKeepaliveInterval = "5s"
	muxKeepaliveTimeout  = "15s"
)

func isMuxProtocol(proto string) bool {
	return proto == "mtls" || proto == "mwss" || proto == "mtcp"
}

func isHandshakeProtocol(proto string) bool {
	return proto == "tls" || proto == "anytls" || proto == "wss" || proto == "ws" || isMuxProtocol(proto)
}

// anytlsPassword 为 AnyTLS 隧道每一跳派生唯一且确定的认证密钥，与 CF 面板算法完全一致
func anytlsPassword(tunnelID int64, nodeSecret string) string {
	sum := sha256.Sum256([]byte(fmt.Sprintf("forwardz-anytls:%d:%s", tunnelID, nodeSecret)))
	return hex.EncodeToString(sum[:])[:32]
}

// anytlsPasswordForChain 结合是否共享出口 443 派生 AnyTLS 密钥，确保同协议多隧道复用 443 无冲突
func anytlsPasswordForChain(ct *ChainTunnel, nodeSecret string) string {
	if isSharedExit443(ct) {
		sum := sha256.Sum256([]byte(fmt.Sprintf("forwardz-anytls:shared:443:%s", nodeSecret)))
		return hex.EncodeToString(sum[:])[:32]
	}
	return anytlsPassword(ct.TunnelID, nodeSecret)
}

// chainRetries 根据下一跳节点数量计算自动故障切换重试次数（单节点不重试，多节点最多重试 3 次）
func chainRetries(nextCount int) int {
	if nextCount <= 1 {
		return 0
	}
	if nextCount-1 > 3 {
		return 3
	}
	return nextCount - 1
}

// chainData 节点 nodeID 上的转发链配置，指向下一跳的节点列表
func chainData(nodeID int64, next []*ChainTunnel, nodes map[int64]*Node) map[string]any {
	hopNodes := []any{}
	for _, ct := range next {
		n := nodes[ct.NodeID]
		proto := strOr(ct.Protocol, "")
		dialer := map[string]any{"type": proto}
		dialerMeta := map[string]any{}
		if isHandshakeProtocol(proto) {
			dialerMeta["handshakeTimeout"] = handshakeTimeout
		}
		if isMuxProtocol(proto) {
			dialerMeta["mux.keepaliveInterval"] = muxKeepaliveInterval
			dialerMeta["mux.keepaliveTimeout"] = muxKeepaliveTimeout
		}
		if proto == "anytls" {
			dialerMeta["password"] = anytlsPasswordForChain(ct, n.secret())
		}
		if len(dialerMeta) > 0 {
			dialer["metadata"] = dialerMeta
		}
		hopNodes = append(hopNodes, map[string]any{
			"name":      fmt.Sprintf("node_%d", ct.NodeID), // 同一跳内节点名唯一
			"addr":      processServerAddress(fmt.Sprintf("%s:%d", n.ServerIP, ct.port())),
			"connector": map[string]any{"type": "relay"},
			"dialer":    dialer,
		})
	}
	first := next[0]
	strategy := strOr(first.Strategy, "")
	if strategy == "" {
		strategy = "round"
	}
	hop := map[string]any{
		"name": fmt.Sprintf("hop_%d", first.TunnelID),
		"selector": map[string]any{
			"strategy":    strategy,
			"maxFails":    1,
			"failTimeout": chainFailTimeoutNs,
		},
		"nodes": hopNodes,
	}
	if self := nodes[nodeID]; self != nil && self.iface() != "" {
		hop["interface"] = self.iface()
	}
	return map[string]any{"name": fmt.Sprintf("chains_%d", first.TunnelID), "hops": []any{hop}}
}

// agentAddChains 在 nodeID 上创建转发链，指向下一跳的节点列表
func agentAddChains(nodeID int64, next []*ChainTunnel, nodes map[int64]*Node) *AgentResult {
	return okIf(sendMsg(nodeID, chainData(nodeID, next, nodes), "AddChains"), "exists")
}

func agentDeleteChains(nodeID int64, name string) *AgentResult {
	return okIf(sendMsg(nodeID, map[string]any{"chain": name}, "DeleteChains"), "not found")
}

// chainServiceData 中间跳 / 出口节点上的隧道监听服务配置
func chainServiceData(nodeID int64, ct *ChainTunnel, nodes map[int64]*Node, retries int) map[string]any {
	n := nodes[ct.NodeID]
	proto := strOr(ct.Protocol, "")
	listener := map[string]any{"type": proto}
	listenerMeta := map[string]any{}
	if isMuxProtocol(proto) {
		listenerMeta["mux.keepaliveInterval"] = muxKeepaliveInterval
		listenerMeta["mux.keepaliveTimeout"] = muxKeepaliveTimeout
	}
	if proto == "anytls" {
		listenerMeta["password"] = anytlsPasswordForChain(ct, n.secret())
	}
	if len(listenerMeta) > 0 {
		listener["metadata"] = listenerMeta
	}
	svc := map[string]any{
		"name":     chainServiceName(ct),
		"addr":     fmt.Sprintf("%s:%d", n.TCPListenAddr, ct.port()),
		"listener": listener,
	}
	meta := map[string]any{}
	if ct.ChainType == 3 && nodes[nodeID] != nil && nodes[nodeID].iface() != "" {
		meta["interface"] = nodes[nodeID].iface()
	}
	if ct.ChainType == 2 {
		meta["dialTimeout"] = serviceDialTimeout
	}
	if len(meta) > 0 {
		svc["metadata"] = meta
	}
	h := map[string]any{"type": "relay"}
	if ct.ChainType == 2 {
		h["chain"] = fmt.Sprintf("chains_%d", ct.TunnelID)
		if retries > 0 {
			h["retries"] = retries
		}
	}
	svc["handler"] = h
	return svc
}

func agentAddChainService(nodeID int64, ct *ChainTunnel, nodes map[int64]*Node, retries int) *AgentResult {
	return okIf(sendMsg(nodeID, []any{chainServiceData(nodeID, ct, nodes, retries)}, "AddService"), "exists")
}

// forwardServicesData 入口节点上的转发服务配置（tcp + udp 两个服务）
func forwardServicesData(name string, limiter string, node *Node, f *Forward, port int64, tunnel *Tunnel, retries int) []map[string]any {
	var services []map[string]any
	for _, proto := range []string{"tcp", "udp"} {
		listenAddr := node.TCPListenAddr
		if proto == "udp" {
			listenAddr = node.UDPListenAddr
		}
		svc := map[string]any{
			"name": name + "_" + proto,
			"addr": fmt.Sprintf("%s:%d", listenAddr, port),
		}
		meta := map[string]any{"dialTimeout": serviceDialTimeout}
		if tunnel.Type == 1 && node.iface() != "" {
			meta["interface"] = node.iface()
		}
		svc["metadata"] = meta
		if limiter != "" {
			svc["limiter"] = limiter
		}
		h := map[string]any{"type": proto}
		if tunnel.Type == 2 {
			h["chain"] = fmt.Sprintf("chains_%d", f.TunnelID)
			if retries > 0 {
				h["retries"] = retries
			}
		}
		svc["handler"] = h
		listener := map[string]any{"type": proto}
		if proto == "udp" {
			listener["metadata"] = map[string]any{"keepAlive": true}
		}
		svc["listener"] = listener
		svc["forwarder"] = forwarderData(f.RemoteAddr, f.Strategy)
		services = append(services, svc)
	}
	return services
}

// agentAddOrUpdateService 入口节点上的转发服务（tcp + udp），method 为 AddService / UpdateService
func agentAddOrUpdateService(name string, limiter string, node *Node, f *Forward, port int64, tunnel *Tunnel, method string, retries int) *AgentResult {
	return okIf(sendMsg(node.ID, forwardServicesData(name, limiter, node, f, port, tunnel, retries), method), "exists")
}

func forwarderData(remoteAddr, strategy string) map[string]any {
	nodes := []any{}
	for i, addr := range strings.Split(remoteAddr, ",") {
		nodes = append(nodes, map[string]any{"name": fmt.Sprintf("node_%d", i+1), "addr": addr})
	}
	if strategy == "" {
		strategy = "fifo"
	}
	return map[string]any{
		"nodes":    nodes,
		"selector": map[string]any{"strategy": strategy, "maxFails": 1, "failTimeout": forwardFailTimeout},
	}
}

func agentDeleteService(nodeID int64, services []string) *AgentResult {
	return okIf(sendMsg(nodeID, map[string]any{"services": services}, "DeleteService"), "not found")
}

func forwardServiceNames(name string) []string { return []string{name + "_tcp", name + "_udp"} }

// agentPauseResume method 为 PauseService / ResumeService
func agentPauseResume(nodeID int64, name, method string) *AgentResult {
	return sendMsg(nodeID, map[string]any{"services": forwardServiceNames(name)}, method)
}

func strOr(p *string, def string) string {
	if p == nil {
		return def
	}
	return *p
}

// speedToMBps Mbps -> MB/s，保留 1 位小数（四舍五入），与 Java 版输出一致（如 "12.5"、"125.0"）
func speedToMBps(speed int64) string {
	tenths := (20*speed + 8) / 16 // = round_half_up(speed / 8 * 10)
	return fmt.Sprintf("%d.%d", tenths/10, tenths%10)
}

// speedToLimitRate Mbps -> 整数字节每秒限速字符串（1 Mbps = 125000 B/s，如 100 Mbps -> "12500000B"），
// 兼容所有版本 Agent 的 alecthomas/units.ParseBase2Bytes（拒绝带小数点的速率）。
func speedToLimitRate(speed int64) string {
	if speed < 1 {
		speed = 1
	}
	return fmt.Sprintf("%dB", speed*125000)
}

package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// AgentResult 节点执行命令的结果（节点执行命令的返回）
type AgentResult struct {
	Msg  string
	Data map[string]any
}

func (g *AgentResult) ok() bool { return g != nil && g.Msg == "OK" }

type wsConn struct {
	conn    *websocket.Conn
	mu      sync.Mutex
	isNode  bool
	id      int64  // 节点 ID 或用户 ID
	secret  string // 节点密钥（用于加密）
	closed  bool
	version string
}

func (c *wsConn) send(msg []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return websocket.ErrCloseSent
	}
	if c.isNode {
		msg = encryptForNode(c.secret, msg)
	}
	_ = c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return c.conn.WriteMessage(websocket.TextMessage, msg)
}

// sendPlain 发送明文文本帧（用于 CF 协议标准的 ping -> pong 节能保活回复）
func (c *wsConn) sendPlain(msg []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return websocket.ErrCloseSent
	}
	_ = c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return c.conn.WriteMessage(websocket.TextMessage, msg)
}

func (c *wsConn) close() {
	c.mu.Lock()
	c.closed = true
	c.mu.Unlock()
	_ = c.conn.Close()
}

const nodeLastTelemetryKey = "node_last_telemetry"

type Hub struct {
	mu                sync.RWMutex
	nodes             map[int64]*wsConn
	admins            map[*wsConn]struct{}
	upgradeStates     map[int64]*NodeUpgradeState
	telemetry         map[int64]*NodeSystemInfo
	telemetryLoaded   bool
	telemetryDirty    bool
	lastTelemetrySave int64
	pending           sync.Map // requestId -> chan *AgentResult
	peerVerifyMu      sync.Mutex
	peerVerifyInUse   map[int64]bool
	peerVerifyLastMs  map[int64]int64
}

var hub = &Hub{
	nodes:            map[int64]*wsConn{},
	admins:           map[*wsConn]struct{}{},
	upgradeStates:    map[int64]*NodeUpgradeState{},
	telemetry:        map[int64]*NodeSystemInfo{},
	peerVerifyInUse:  map[int64]bool{},
	peerVerifyLastMs: map[int64]int64{},
}

func isAgentVersionAtLeast(ver string, major, minor int) bool {
	s := strings.TrimSpace(strings.TrimPrefix(ver, "v"))
	parts := strings.Split(s, ".")
	if len(parts) < 2 {
		return false
	}
	ma, err1 := strconv.Atoi(parts[0])
	miStr := parts[1]
	for i := 0; i < len(miStr); i++ {
		if miStr[i] < '0' || miStr[i] > '9' {
			miStr = miStr[:i]
			break
		}
	}
	mi, err2 := strconv.Atoi(miStr)
	if err1 != nil || err2 != nil {
		return false
	}
	return ma > major || (ma == major && mi >= minor)
}

func (h *Hub) ensureTelemetryLoadedLocked() {
	if h.telemetryLoaded || db == nil {
		return
	}
	h.telemetryLoaded = true
	raw := getSetting(nodeLastTelemetryKey)
	if raw == "" {
		return
	}
	var saved map[string]*NodeSystemInfo
	if json.Unmarshal([]byte(raw), &saved) != nil {
		return
	}
	for k, v := range saved {
		id, err := strconv.ParseInt(k, 10, 64)
		if err != nil || id <= 0 || v == nil {
			continue
		}
		cp := *v
		h.telemetry[id] = &cp
	}
}

func (h *Hub) getTelemetryMap() map[int64]*NodeSystemInfo {
	h.mu.Lock()
	h.ensureTelemetryLoadedLocked()
	out := make(map[int64]*NodeSystemInfo, len(h.telemetry))
	for id, v := range h.telemetry {
		if v != nil {
			cp := *v
			out[id] = &cp
		}
	}
	h.mu.Unlock()
	return out
}

func parseAnyFloat(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return 0, false
		}
		return x, true
	case string:
		f, err := strconv.ParseFloat(x, 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
	default:
		if v == nil {
			return 0, false
		}
		f, err := strconv.ParseFloat(fmt.Sprint(v), 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
	}
}

func parseAnyInt64(v any) int64 {
	if f, ok := parseAnyFloat(v); ok {
		return int64(f)
	}
	return 0
}

func (h *Hub) persistTelemetryLocked() {
	if db == nil {
		return
	}
	out := make(map[string]*NodeSystemInfo, len(h.telemetry))
	for id, v := range h.telemetry {
		if v != nil {
			out[strconv.FormatInt(id, 10)] = v
		}
	}
	if b, err := json.Marshal(out); err == nil {
		setSetting(nodeLastTelemetryKey, string(b))
	}
	h.telemetryDirty = false
	h.lastTelemetrySave = nowMs()
}

func (h *Hub) recordTelemetryFrame(nodeID int64, payload []byte) *NodeSystemInfo {
	var parsed map[string]any
	if json.Unmarshal(payload, &parsed) != nil {
		return nil
	}
	if _, ok := parsed["memory_usage"]; !ok {
		return nil
	}
	rawUp := maxInt64(0, parseAnyInt64(parsed["bytes_transmitted"]))
	rawDown := maxInt64(0, parseAnyInt64(parsed["bytes_received"]))
	curUptime := maxInt64(0, parseAnyInt64(parsed["uptime"]))
	cpuVal, cpuOK := parseAnyFloat(parsed["cpu_usage"])
	memVal, memOK := parseAnyFloat(parsed["memory_usage"])

	h.mu.Lock()
	h.ensureTelemetryLoadedLocked()
	prev := h.telemetry[nodeID]
	var offsetUp, offsetDown int64
	prevRawUp, prevRawDown := rawUp, rawDown
	rebooted := false
	wrapped := false
	if prev != nil {
		offsetUp = prev.TrafficOffsetUp
		offsetDown = prev.TrafficOffsetDown
		prevRawUp = prev.rawUpload()
		prevRawDown = prev.rawDownload()
		rebooted = prev.Uptime > 0 && curUptime > 0 && curUptime < prev.Uptime
		if rebooted || rawUp < prevRawUp {
			offsetUp = prev.UploadTraffic
			wrapped = true
		}
		if rebooted || rawDown < prevRawDown {
			offsetDown = prev.DownloadTraffic
			wrapped = true
		}
	}
	totalUp := offsetUp + rawUp
	totalDown := offsetDown + rawDown

	var upSpeed, downSpeed float64
	if prev != nil && prev.Uptime > 0 && !rebooted {
		dt := curUptime - prev.Uptime
		if dt > 0 && dt <= 120 {
			if rawUp >= prevRawUp {
				upSpeed = float64(rawUp-prevRawUp) / float64(dt)
			}
			if rawDown >= prevRawDown {
				downSpeed = float64(rawDown-prevRawDown) / float64(dt)
			}
		} else if dt == 0 {
			upSpeed = prev.UploadSpeed
			downSpeed = prev.DownloadSpeed
		}
	}
	if !cpuOK && prev != nil {
		cpuVal = prev.CPUUsage
	}
	if !memOK && prev != nil {
		memVal = prev.MemoryUsage
	}
	snap := &NodeSystemInfo{
		CPUUsage:           cpuVal,
		MemoryUsage:        memVal,
		UploadTraffic:      totalUp,
		DownloadTraffic:    totalDown,
		UploadSpeed:        upSpeed,
		DownloadSpeed:      downSpeed,
		Uptime:             curUptime,
		RawUploadTraffic:   rawUp,
		RawDownloadTraffic: rawDown,
		TrafficOffsetUp:    offsetUp,
		TrafficOffsetDown:  offsetDown,
	}
	h.telemetry[nodeID] = snap
	cp := *snap
	h.telemetryDirty = true
	now := nowMs()
	if prev == nil || wrapped || now-h.lastTelemetrySave >= 60_000 {
		h.persistTelemetryLocked()
	}
	h.mu.Unlock()
	return &cp
}

func (h *Hub) flushTelemetryCache() {
	h.mu.Lock()
	if h.telemetryDirty {
		h.persistTelemetryLocked()
	}
	h.mu.Unlock()
}

func (h *Hub) deleteNodeTelemetry(nodeID int64) {
	h.mu.Lock()
	h.ensureTelemetryLoadedLocked()
	if _, ok := h.telemetry[nodeID]; ok {
		delete(h.telemetry, nodeID)
		h.persistTelemetryLocked()
	}
	h.mu.Unlock()
}

func (h *Hub) isNodeOnline(nodeID int64) bool {
	h.mu.RLock()
	_, ok := h.nodes[nodeID]
	h.mu.RUnlock()
	return ok
}

func (h *Hub) onlineNodeCount() int {
	h.mu.RLock()
	n := len(h.nodes)
	h.mu.RUnlock()
	return n
}

func (h *Hub) hasAdmins() bool {
	h.mu.RLock()
	has := len(h.admins) > 0
	h.mu.RUnlock()
	return has
}

func (h *Hub) getUpgradeState(nodeID int64) *NodeUpgradeState {
	h.mu.RLock()
	st := h.upgradeStates[nodeID]
	h.mu.RUnlock()
	if st == nil {
		return nil
	}
	cp := *st
	return &cp
}

func (h *Hub) setUpgradeState(nodeID int64, st *NodeUpgradeState) {
	h.mu.Lock()
	if st == nil {
		delete(h.upgradeStates, nodeID)
	} else {
		cp := *st
		h.upgradeStates[nodeID] = &cp
	}
	h.mu.Unlock()
}

func buildReportIntervalPayload(intervalSec int, policy FlowReportPolicy) []byte {
	msg, _ := json.Marshal(map[string]any{
		"type": "SetReportInterval",
		"data": map[string]any{
			"intervalSec":        intervalSec,
			"flowIntervalSec":    policy.FlowIntervalSec,
			"flowThresholdBytes": policy.FlowThresholdBytes,
			"flowMinBytes":       policy.FlowMinBytes,
		},
	})
	return msg
}

func (h *Hub) desiredReportIntervalForNode(nodeID int64, activeDNS map[int64]bool, activeTraffic map[int64]bool) int {
	if h.hasAdmins() {
		return 2
	}
	if activeDNS == nil {
		activeDNS = activeStrategyDNSNodeSet()
	}
	if activeDNS[nodeID] {
		return 10
	}
	if activeTraffic == nil {
		activeTraffic = activeTrafficPauseNodeSet()
	}
	if activeTraffic[nodeID] {
		return 60
	}
	return 0
}

func (h *Hub) syncAllNodeReportIntervals(policy FlowReportPolicy) int {
	activeDNS := activeStrategyDNSNodeSet()
	activeTraffic := activeTrafficPauseNodeSet()
	h.mu.RLock()
	nodes := make([]*wsConn, 0, len(h.nodes))
	for _, n := range h.nodes {
		nodes = append(nodes, n)
	}
	h.mu.RUnlock()
	pushed := 0
	for _, n := range nodes {
		sec := h.desiredReportIntervalForNode(n.id, activeDNS, activeTraffic)
		if n.send(buildReportIntervalPayload(sec, policy)) == nil {
			pushed++
		}
	}
	return pushed
}

func (h *Hub) notifyTelemetryMode(intervalSec int) {
	policy := loadFlowReportPolicy()
	var activeDNS, activeTraffic map[int64]bool
	if intervalSec == 0 {
		activeDNS = activeStrategyDNSNodeSet()
		activeTraffic = activeTrafficPauseNodeSet()
	}
	h.mu.RLock()
	nodes := make([]*wsConn, 0, len(h.nodes))
	for _, n := range h.nodes {
		nodes = append(nodes, n)
	}
	h.mu.RUnlock()
	for _, n := range nodes {
		sec := intervalSec
		if sec == 0 {
			if activeDNS[n.id] {
				sec = 10
			} else if activeTraffic[n.id] {
				sec = 60
			}
		}
		_ = n.send(buildReportIntervalPayload(sec, policy))
	}
}

func (h *Hub) pushFlowPolicyToOnlineNodes(policy FlowReportPolicy) int {
	return h.syncAllNodeReportIntervals(policy)
}

var upgrader = websocket.Upgrader{
	CheckOrigin:     func(*http.Request) bool { return true },
	ReadBufferSize:  4096,
	WriteBufferSize: 4096,
}

func (h *Hub) handleWS(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	secret := q.Get("secret")
	c := &wsConn{}
	if q.Get("type") == "1" {
		node, err := queryOne(scanNode, "SELECT "+nodeCols+" FROM node WHERE secret = ?", secret)
		if err != nil || node == nil || secret == "" {
			log.Printf("节点验证失败：未找到匹配的 secret，IP: %s", clientIP(r))
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		c.isNode, c.id, c.secret, c.version = true, node.ID, secret, q.Get("version")
	} else {
		claims, valid := parseToken(secret)
		if !valid {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		c.id = claims.UserID
	}
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	conn.SetReadLimit(16 << 20)
	c.conn = conn

	if c.isNode {
		h.nodeOnline(c, q.Get("http"), q.Get("tls"), q.Get("socks"))
	} else {
		h.mu.Lock()
		prevAdmins := len(h.admins)
		h.admins[c] = struct{}{}
		h.mu.Unlock()
		if prevAdmins == 0 {
			h.notifyTelemetryMode(2)
		}
	}

	defer h.onClose(c)
	for {
		if c.isNode {
			readTimeout := 45 * time.Second
			if !isAgentVersionAtLeast(c.version, 1, 14) && h.desiredReportIntervalForNode(c.id, nil, nil) >= 60 {
				readTimeout = 75 * time.Second
			}
			_ = conn.SetReadDeadline(time.Now().Add(readTimeout))
		}
		_, msg, err := conn.ReadMessage()
		if err != nil {
			return
		}
		if len(bytes.TrimSpace(msg)) > 0 {
			h.onMessage(c, msg)
		}
	}
}

func (h *Hub) nodeOnline(c *wsConn, httpS, tlsS, socksS string) {
	prevNode := getNode(c.id)
	wasOffline := prevNode == nil || prevNode.Status != 1

	h.mu.Lock()
	old := h.nodes[c.id]
	h.nodes[c.id] = c
	h.mu.Unlock()
	if old != nil {
		log.Printf("节点 %d 已有连接，新连接将覆盖旧连接", c.id)
		old.close()
	}

	sets := "status = 1"
	args := []any{}
	if c.version != "" {
		sets += ", version = ?"
		args = append(args, c.version)
	}
	for col, v := range map[string]string{"http": httpS, "tls": tlsS, "socks": socksS} {
		if n, err := strconv.Atoi(v); err == nil {
			sets += ", " + col + " = ?"
			args = append(args, n)
		}
	}
	args = append(args, c.id)
	if _, err := db.Exec("UPDATE node SET "+sets+" WHERE id = ?", args...); err != nil {
		log.Printf("节点 %d 状态更新失败: %v", c.id, err)
		return
	}
	log.Printf("节点 %d 上线，版本: %s", c.id, c.version)
	h.broadcast(map[string]any{"id": strconv.FormatInt(c.id, 10), "type": "status", "data": 1})
	if wasOffline {
		nodeID := c.id
		go func() {
			syncNodeAvailabilityRouting(nodeID, true)
			dnsEngine.checkHealthAndFailover(0)
		}()
	}

	// 若该节点正处于远程升级中，重连上线即视为升级完成（与 CF 面板逻辑一致）
	if prevUp := h.getUpgradeState(c.id); prevUp != nil && isActiveUpgradeStatus(prevUp.Status) {
		newVer := normalizeVersion(c.version)
		if newVer == "" {
			newVer = prevUp.ToVersion
		}
		msg := "已重启并重新上线"
		if newVer != "" {
			msg = "已升级至 " + newVer + " 并重新上线"
		}
		h.setUpgradeState(c.id, &NodeUpgradeState{
			Status:      "success",
			FromVersion: prevUp.FromVersion,
			ToVersion:   newVer,
			Message:     msg,
			UpdatedAt:   nowMs(),
		})
	}

	// 与 CF 面板统一：有管理员看页=2s，策略 DNS 活跃入口=10s，周期流量暂停=60s，其余=0 节能保活并同步流量策略
	intervalSec := h.desiredReportIntervalForNode(c.id, nil, nil)
	_ = c.send(buildReportIntervalPayload(intervalSec, loadFlowReportPolicy()))
}

func (h *Hub) onClose(c *wsConn) {
	c.close()
	if !c.isNode {
		h.mu.Lock()
		delete(h.admins, c)
		remaining := len(h.admins)
		h.mu.Unlock()
		if remaining == 0 {
			h.flushTelemetryCache()
			flushTrafficPauseCache()
			dnsEngine.flush()
			h.notifyTelemetryMode(0)
		}
		return
	}
	h.mu.Lock()
	current := h.nodes[c.id] == c
	if current {
		delete(h.nodes, c.id)
	}
	h.mu.Unlock()
	if !current {
		return // 已被新连接替换，不改状态
	}
	h.flushTelemetryCache()
	flushTrafficPauseCache()
	dnsEngine.flush()
	if _, err := db.Exec("UPDATE node SET status = 0 WHERE id = ?", c.id); err != nil {
		log.Printf("节点 %d 离线状态更新失败: %v", c.id, err)
	}
	log.Printf("节点 %d 离线", c.id)
	h.broadcast(map[string]any{"id": strconv.FormatInt(c.id, 10), "type": "status", "data": 0})
	nodeID := c.id
	go func() {
		syncNodeAvailabilityRouting(nodeID, false)
		dnsEngine.checkHealthAndFailover(nodeID)
	}()
}

func (h *Hub) onMessage(c *wsConn, raw []byte) {
	// 0. 兼容 CF 协议标准：节点与管理端明文 ping -> 明文 pong 保活
	if bytes.Equal(bytes.TrimSpace(raw), []byte("ping")) {
		_ = c.sendPlain([]byte("pong"))
		return
	}

	payload := raw
	if c.isNode {
		payload = decryptIfNeeded(raw, c.secret)
	}

	// 1. 节点经加密 WebSocket 上报流量 / 配置 / 远程升级进度 / 对端探活跃迁事件（与 CF 面板协议完全一致）
	if c.isNode && (bytes.Contains(payload, []byte(`"FlowReport"`)) ||
		bytes.Contains(payload, []byte(`"ConfigReport"`)) ||
		bytes.Contains(payload, []byte(`"UpgradeStatus"`)) ||
		bytes.Contains(payload, []byte(`"PeerHealthEvent"`))) {
		var env struct {
			Type      string          `json:"type"`
			Data      json.RawMessage `json:"data"`
			RequestID string          `json:"requestId"`
		}
		if json.Unmarshal(payload, &env) == nil {
			switch env.Type {
			case "PeerHealthEvent":
				var d struct {
					NodeID  int64 `json:"nodeId"`
					Healthy bool  `json:"healthy"`
				}
				if json.Unmarshal(env.Data, &d) == nil && !d.Healthy && d.NodeID > 0 {
					go h.verifyNodeLivenessOnPeerReport(d.NodeID)
				}
				return
			case "UpgradeStatus":
				var d struct {
					Status      string `json:"status"`
					FromVersion string `json:"fromVersion"`
					ToVersion   string `json:"toVersion"`
					Message     string `json:"message"`
				}
				if json.Unmarshal(env.Data, &d) == nil {
					st := sanitizeUpgradeStatus(d.Status)
					msg := d.Message
					if msg == "" {
						msg = st
					}
					h.setUpgradeState(c.id, &NodeUpgradeState{
						Status:      st,
						FromVersion: normalizeVersion(d.FromVersion),
						ToVersion:   normalizeVersion(d.ToVersion),
						Message:     msg,
						UpdatedAt:   nowMs(),
					})
				}
				return
			case "FlowReport":
				var items []flowReportItem
				if json.Unmarshal(env.Data, &items) == nil {
					processFlowItems(items)
					if env.RequestID != "" {
						ack, _ := json.Marshal(map[string]any{
							"type":      "FlowReportAck",
							"requestId": env.RequestID,
							"message":   "OK",
						})
						_ = c.send(ack)
					}
				}
				return
			case "ConfigReport":
				cfgBytes := env.Data
				var asStr string
				if json.Unmarshal(env.Data, &asStr) == nil {
					cfgBytes = []byte(asStr)
				}
				if actual, err := stateFromReport(cfgBytes); err == nil {
					nodeID := c.id
					go func() {
						defer func() {
							if e := recover(); e != nil {
								log.Printf("节点 %d WS 配置对账异常: %v", nodeID, e)
							}
						}()
						reconcileNode(nodeID, actual)
					}()
				}
				return
			}
		}
	}

	if c.isNode && bytes.Contains(payload, []byte("memory_usage")) {
		if snap := h.recordTelemetryFrame(c.id, payload); snap != nil {
			go processNodeTrafficPauseSample(c.id, snap)
			go dnsEngine.onTelemetrySample(c.id, snap)
			// 仅将真实系统监控帧转发给管理员页，并写入跨重启累计不归零的总流量
			adminData, _ := json.Marshal(map[string]any{
				"uptime":            snap.Uptime,
				"bytes_transmitted": snap.UploadTraffic,
				"bytes_received":    snap.DownloadTraffic,
				"cpu_usage":         snap.CPUUsage,
				"memory_usage":      snap.MemoryUsage,
			})
			msg, _ := json.Marshal(map[string]any{"id": strconv.FormatInt(c.id, 10), "type": "info", "data": string(adminData)})
			h.mu.RLock()
			admins := make([]*wsConn, 0, len(h.admins))
			for a := range h.admins {
				admins = append(admins, a)
			}
			h.mu.RUnlock()
			for _, a := range admins {
				_ = a.send(msg)
			}
		}
		_ = c.send([]byte(`{"type":"call"}`))
	} else if c.isNode && bytes.Contains(payload, []byte("requestId")) {
		var resp struct {
			RequestID string          `json:"requestId"`
			Message   *string         `json:"message"`
			Type      string          `json:"type"`
			Data      json.RawMessage `json:"data"`
		}
		if err := json.Unmarshal(payload, &resp); err == nil && resp.RequestID != "" {
			if ch, ok := h.pending.LoadAndDelete(resp.RequestID); ok {
				result := &AgentResult{}
				if resp.Message != nil {
					result.Msg = *resp.Message
				} else if resp.Type == "PingResponse" {
					result.Msg = "OK"
				} else {
					result.Msg = "无响应消息"
				}
				var data map[string]any
				if len(resp.Data) > 0 && json.Unmarshal(resp.Data, &data) == nil {
					result.Data = data
				}
				ch.(chan *AgentResult) <- result
			}
		}
		log.Printf("收到节点 %d 响应: %s", c.id, truncate(payload, 500))
	}
}

func (h *Hub) broadcast(v any) {
	msg, _ := json.Marshal(v)
	h.mu.RLock()
	admins := make([]*wsConn, 0, len(h.admins))
	for a := range h.admins {
		admins = append(admins, a)
	}
	h.mu.RUnlock()
	for _, a := range admins {
		_ = a.send(msg)
	}
}

func (h *Hub) closeAll() {
	h.mu.Lock()
	conns := []*wsConn{}
	for _, c := range h.nodes {
		conns = append(conns, c)
	}
	for c := range h.admins {
		conns = append(conns, c)
	}
	h.mu.Unlock()
	for _, c := range conns {
		c.close()
	}
}

// verifyNodeLivenessOnPeerReport 收到入口/中转对端探测失败上报后，发 1 次 3 秒轻量 HealthPing 核验目标是否真断电/失联
func (h *Hub) verifyNodeLivenessOnPeerReport(targetNodeID int64) {
	now := nowMs()
	h.peerVerifyMu.Lock()
	if h.peerVerifyInUse[targetNodeID] || now-h.peerVerifyLastMs[targetNodeID] < 10_000 {
		h.peerVerifyMu.Unlock()
		return
	}
	h.peerVerifyInUse[targetNodeID] = true
	h.peerVerifyLastMs[targetNodeID] = now
	h.peerVerifyMu.Unlock()
	defer func() {
		h.peerVerifyMu.Lock()
		delete(h.peerVerifyInUse, targetNodeID)
		h.peerVerifyMu.Unlock()
	}()

	h.mu.RLock()
	origConn := h.nodes[targetNodeID]
	h.mu.RUnlock()
	if origConn == nil {
		return
	}

	r := sendMsgWithTimeout(targetNodeID, map[string]any{}, "HealthPing", 3*time.Second)
	isDead := r.Msg == "等待响应超时" || r.Msg == "节点不在线" || strings.HasPrefix(r.Msg, "发送消息失败")
	if !isDead {
		return
	}
	h.mu.RLock()
	curConn := h.nodes[targetNodeID]
	h.mu.RUnlock()
	if curConn == origConn {
		log.Printf("节点 %d 经对端异常上报 + 3s HealthPing 核验无响应，主动断开死连接", targetNodeID)
		curConn.close()
	}
}

// sendMsg 向节点发送命令并等待响应（最长 10 秒）
func sendMsg(nodeID int64, data any, typ string) *AgentResult {
	return sendMsgWithTimeout(nodeID, data, typ, 10*time.Second)
}

func sendMsgWithTimeout(nodeID int64, data any, typ string, timeout time.Duration) *AgentResult {
	hub.mu.RLock()
	c := hub.nodes[nodeID]
	hub.mu.RUnlock()
	if c == nil {
		return &AgentResult{Msg: "节点不在线"}
	}
	requestID := newUUID()
	ch := make(chan *AgentResult, 1)
	hub.pending.Store(requestID, ch)
	defer hub.pending.Delete(requestID)

	msg, _ := json.Marshal(map[string]any{"type": typ, "data": data, "requestId": requestID})
	if err := c.send(msg); err != nil {
		return &AgentResult{Msg: "发送消息失败: " + err.Error()}
	}
	select {
	case r := <-ch:
		log.Printf("节点 %d 执行 %s: %s", nodeID, typ, r.Msg)
		return r
	case <-time.After(timeout):
		log.Printf("节点 %d 执行 %s 响应超时", nodeID, typ)
		return &AgentResult{Msg: "等待响应超时"}
	}
}

func truncate(b []byte, n int) string {
	if len(b) <= n {
		return string(b)
	}
	return string(b[:n]) + "..."
}

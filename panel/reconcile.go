package main

// 节点配置对账：以数据库为准，计算每个节点“应该有”的限速器 / 转发链 / 服务，
// 与节点实际配置（或修改前的期望配置）逐项比较，只下发有差异的部分。
//
// 触发时机：
//   - 节点上报配置（/flow/config：节点端启动、每次连上面板、之后每 10 分钟）——
//     换了新机器重新安装、配置丢失、离线期间面板有改动，节点一上线就自动恢复；
//   - 修改节点（IP、端口范围、监听地址、网卡）——相关节点立即重建受影响的隧道和转发。

import (
	"encoding/json"
	"fmt"
	"log"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
)

type nodeState struct {
	limiters map[string]map[string]any
	chains   map[string]map[string]any
	services map[string]map[string]any
	paused   map[string]bool
}

func newNodeState() *nodeState {
	return &nodeState{
		limiters: map[string]map[string]any{},
		chains:   map[string]map[string]any{},
		services: map[string]map[string]any{},
		paused:   map[string]bool{},
	}
}

// reconcileMu 同一时间只对账一个节点，避免与自身并发
var reconcileMu sync.Mutex

// desiredStates 计算指定节点（nil 表示全部节点）应有的配置
func desiredStates(nodeIDs []int64) map[int64]*nodeState {
	return desiredStatesWithAllOptions(nodeIDs, nil, nowMs(), nil, nil)
}

func desiredStatesWithForcePaused(nodeIDs []int64, forcePaused map[int64]bool) map[int64]*nodeState {
	return desiredStatesWithAllOptions(nodeIDs, forcePaused, nowMs(), nil, nil)
}

func desiredStatesWithOptions(nodeIDs []int64, forcePaused map[int64]bool, speedNowMs int64) map[int64]*nodeState {
	return desiredStatesWithAllOptions(nodeIDs, forcePaused, speedNowMs, nil, nil)
}

func desiredStatesWithAvailability(nodeIDs []int64, forceOnline, forceOffline map[int64]bool) map[int64]*nodeState {
	return desiredStatesWithAllOptions(nodeIDs, nil, nowMs(), forceOnline, forceOffline)
}

func desiredStatesWithAllOptions(nodeIDs []int64, forcePaused map[int64]bool, speedNowMs int64, forceOnline, forceOffline map[int64]bool) map[int64]*nodeState {
	nodeList, err := queryList(scanNode, "SELECT "+nodeCols+" FROM node")
	must(err)
	nodes := map[int64]*Node{}
	for _, n := range nodeList {
		nodes[n.ID] = n
	}
	states := map[int64]*nodeState{}
	if nodeIDs == nil {
		for id := range nodes {
			states[id] = newNodeState()
		}
	} else {
		for _, id := range nodeIDs {
			states[id] = newNodeState()
		}
	}
	get := func(id int64) *nodeState { return states[id] } // 不关心的节点返回 nil

	tunnelList, err := queryList(scanTunnel, "SELECT "+tunnelCols+" FROM tunnel")
	must(err)
	tunnels := map[int64]*Tunnel{}
	for _, t := range tunnelList {
		tunnels[t.ID] = t
	}
	chainsByTunnel := map[int64][]*ChainTunnel{}
	for _, ct := range listChains("ORDER BY id") {
		chainsByTunnel[ct.TunnelID] = append(chainsByTunnel[ct.TunnelID], ct)
	}
	allExist := func(list []*ChainTunnel) bool {
		for _, ct := range list {
			if nodes[ct.NodeID] == nil {
				return false
			}
		}
		return len(list) > 0
	}

	pausedMap := loadNodePauseMap()
	now := nowMs()
	nodeIsPaused := func(nid int64) bool {
		return forcePaused[nid] || isNodePaused(pausedMap, nid, now)
	}
	nodeIsOffline := func(nid int64) bool {
		if forceOffline[nid] {
			return true
		}
		if forceOnline[nid] {
			return false
		}
		n := nodes[nid]
		return n == nil || n.Status != 1
	}
	// 路由优选顺序：在线且未暂停 > 未手动暂停（绝不误导流至配额/手动暂停节点） > 全列表
	activeNext := func(list []*ChainTunnel) []*ChainTunnel {
		var onlineActive []*ChainTunnel
		var nonPaused []*ChainTunnel
		for _, ct := range list {
			if !nodeIsPaused(ct.NodeID) {
				nonPaused = append(nonPaused, ct)
				if !nodeIsOffline(ct.NodeID) {
					onlineActive = append(onlineActive, ct)
				}
			}
		}
		if len(onlineActive) > 0 {
			return onlineActive
		}
		if len(nonPaused) > 0 {
			return nonPaused
		}
		return list
	}

	// 隧道转发：入口/中间跳的转发链，中间跳/出口的监听服务
	entryRetriesByTunnel := map[int64]int{}
	// 若隧道转发的任一下游阶段（任一中间跳 / 出口）所有节点均已暂停，则无可用下游路径，由入口转发同步跟随暂停；
	// 被暂停节点本身不做任何改动（保持正常监听状态），关机/离线也能完整生效，恢复时入口直接切回即可。
	tunnelBlockedByPause := map[int64]bool{}
	for tid, chains := range chainsByTunnel {
		t := tunnels[tid]
		if t == nil || t.Type != 2 {
			continue
		}
		in, hops, outs := groupChains(chains)
		if !allExist(outs) {
			continue
		}
		var downstreamStages [][]*ChainTunnel
		for _, h := range hops {
			if len(h) > 0 {
				downstreamStages = append(downstreamStages, h)
			}
		}
		if len(outs) > 0 {
			downstreamStages = append(downstreamStages, outs)
		}
		for _, st := range downstreamStages {
			allPaused := true
			for _, ct := range st {
				if !nodeIsPaused(ct.NodeID) {
					allPaused = false
					break
				}
			}
			if allPaused {
				tunnelBlockedByPause[tid] = true
				break
			}
		}
		nextOf := func(i int) []*ChainTunnel { // 第 i 跳（-1 为入口）的下一跳
			if i+1 < len(hops) {
				return hops[i+1]
			}
			return outs
		}
		firstRawNext := nextOf(-1)
		firstNext := activeNext(firstRawNext)
		// retries 按配置总节点数计算，避免暂停/恢复单个下游节点时引发入口端口不必要的 UpdateService 重启
		entryRetriesByTunnel[tid] = chainRetries(len(firstRawNext))
		for _, ct := range in {
			if s := get(ct.NodeID); s != nil && nodes[ct.NodeID] != nil && allExist(firstNext) {
				d := chainData(ct.NodeID, firstNext, nodes)
				s.chains[d["name"].(string)] = d
			}
		}
		for i, hop := range hops {
			for _, ct := range hop {
				s := get(ct.NodeID)
				if s == nil || nodes[ct.NodeID] == nil {
					continue
				}
				rawNext := nextOf(i)
				next := activeNext(rawNext)
				if allExist(next) {
					d := chainData(ct.NodeID, next, nodes)
					s.chains[d["name"].(string)] = d
				}
				svc := chainServiceData(ct.NodeID, ct, nodes, chainRetries(len(rawNext)))
				svcName := svc["name"].(string)
				s.services[svcName] = svc
			}
		}
		for _, ct := range outs {
			if s := get(ct.NodeID); s != nil {
				svc := chainServiceData(ct.NodeID, ct, nodes, 0)
				svcName := svc["name"].(string)
				s.services[svcName] = svc
			}
		}
	}

	// 转发与限速器：按「用户全局上限」与「隧道单用户规则」取 min 下发到入口节点，已暂停的转发保持暂停
	userList, err := queryList(scanUser, "SELECT "+userCols+" FROM user")
	must(err)
	usersByID := map[int64]*User{}
	for _, u := range userList {
		usersByID[u.ID] = u
	}
	speedRules := listTunnelSpeedRules("ORDER BY id ASC")

	uts, err := queryList(scanUserTunnel, "SELECT "+userTunnelCols+" FROM user_tunnel")
	must(err)
	utByKey := map[[2]int64]*UserTunnel{}
	for _, ut := range uts {
		utByKey[[2]int64{ut.UserID, ut.TunnelID}] = ut
	}
	portsByForward := map[int64]map[int64]int64{}
	for _, fp := range listForwardPorts("") {
		if portsByForward[fp.ForwardID] == nil {
			portsByForward[fp.ForwardID] = map[int64]int64{}
		}
		portsByForward[fp.ForwardID][fp.NodeID] = fp.Port
	}
	for _, f := range listForwards("") {
		t := tunnels[f.TunnelID]
		if t == nil {
			continue
		}
		ut := utByKey[[2]int64{f.UserID, f.TunnelID}]
		eff := resolveEffectiveSpeedLimit(f.UserID, usersByID[f.UserID], f.TunnelID, speedRules, speedNowMs)
		limiterName := ""
		if eff != nil {
			limiterName = eff.LimiterName
		}
		name := serviceName(f.ID, f.UserID, ut)
		retries := 0
		if t.Type == 2 {
			retries = entryRetriesByTunnel[f.TunnelID]
		}
		for _, ct := range chainsByTunnel[f.TunnelID] {
			if ct.ChainType != 1 {
				continue
			}
			s := get(ct.NodeID)
			node := nodes[ct.NodeID]
			port, hasPort := portsByForward[f.ID][ct.NodeID]
			if s == nil || node == nil || !hasPort {
				continue
			}
			if eff != nil {
				s.limiters[eff.LimiterName] = limiterData(eff.LimiterName, speedToLimitRate(eff.SpeedMbps))
			}
			tunnelPaused := tunnelBlockedByPause[f.TunnelID]
			for _, svc := range forwardServicesData(name, limiterName, node, f, port, t, retries) {
				n := svc["name"].(string)
				s.services[n] = svc
				s.paused[n] = f.Status == 0 || tunnelPaused
			}
		}
	}
	return states
}

// stateFromReport 把节点上报的转发配置转换为 nodeState
func stateFromReport(raw []byte) (*nodeState, error) {
	var cfg struct {
		Limiters []map[string]any `json:"limiters"`
		Chains   []map[string]any `json:"chains"`
		Services []map[string]any `json:"services"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return nil, err
	}
	s := newNodeState()
	for _, m := range cfg.Limiters {
		s.limiters[str(m["name"])] = m
	}
	for _, m := range cfg.Chains {
		s.chains[str(m["name"])] = m
	}
	for _, m := range cfg.Services {
		n := str(m["name"])
		s.services[n] = m
		runtimeState := ""
		if st, ok := m["status"].(map[string]any); ok {
			runtimeState = strings.ToLower(str(st["state"]))
		}
		// 若 metadata.paused=true 但运行时 status.state 仍为 ready/running（旧版 Agent 重启升级复活监听），
		// 必须按未暂停处理，让对账立即重新下发 PauseService 关掉端口。
		actuallyRunning := runtimeState == "ready" || runtimeState == "running"
		if md, ok := m["metadata"].(map[string]any); ok && md["paused"] == true && !actuallyRunning {
			s.paused[n] = true
		}
	}
	return s, nil
}

// ---------- 指纹：只比较面板下发的关键字段，忽略节点端补充的状态/默认值 ----------

func str(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}

func intStr(v any) string {
	if v == nil {
		return "0"
	}
	switch n := v.(type) {
	case int:
		return strconv.Itoa(n)
	case int64:
		return strconv.FormatInt(n, 10)
	case float64:
		return strconv.FormatInt(int64(n), 10)
	case string:
		s := strings.TrimSpace(n)
		if s == "" {
			return "0"
		}
		if parsed, err := strconv.ParseInt(s, 10, 64); err == nil {
			return strconv.FormatInt(parsed, 10)
		}
		return s
	default:
		return fmt.Sprint(v)
	}
}

// generic 把 map 统一成 json 解码后的形式，便于期望配置和上报配置用同一套规则取值
func generic(m map[string]any) map[string]any {
	b, _ := json.Marshal(m)
	var out map[string]any
	_ = json.Unmarshal(b, &out)
	return out
}

func sub(m map[string]any, key string) map[string]any {
	if v, ok := m[key].(map[string]any); ok {
		return v
	}
	return map[string]any{}
}

func list(m map[string]any, key string) []map[string]any {
	var out []map[string]any
	if arr, ok := m[key].([]any); ok {
		for _, v := range arr {
			if mm, ok := v.(map[string]any); ok {
				out = append(out, mm)
			}
		}
	}
	return out
}

func serviceFP(raw map[string]any) string {
	m := generic(raw)
	fwd := sub(m, "forwarder")
	handler := sub(m, "handler")
	listener := sub(m, "listener")
	listenerMeta := sub(listener, "metadata")
	meta := sub(m, "metadata")
	var targets []string
	for _, n := range list(fwd, "nodes") {
		targets = append(targets, str(n["addr"]))
	}
	return strings.Join([]string{
		str(m["addr"]), str(m["limiter"]),
		str(handler["type"]), str(handler["chain"]), intStr(handler["retries"]),
		str(listener["type"]), str(listenerMeta["mux.keepaliveTimeout"]), str(listenerMeta["password"]),
		strings.Join(targets, ","), str(sub(fwd, "selector")["strategy"]),
		str(meta["interface"]), str(meta["dialTimeout"]),
	}, "|")
}

func chainFP(raw map[string]any) string {
	m := generic(raw)
	var parts []string
	for _, hop := range list(m, "hops") {
		sel := sub(hop, "selector")
		parts = append(parts, "hop:"+str(sel["strategy"])+":"+intStr(sel["failTimeout"])+":"+str(hop["interface"]))
		for _, n := range list(hop, "nodes") {
			dialer := sub(n, "dialer")
			dMeta := sub(dialer, "metadata")
			parts = append(parts, str(n["addr"])+":"+str(dialer["type"])+":"+str(dMeta["handshakeTimeout"])+":"+str(dMeta["mux.keepaliveTimeout"])+":"+str(dMeta["password"])+":"+str(sub(n, "connector")["type"]))
		}
	}
	return strings.Join(parts, "|")
}

func limiterFP(raw map[string]any) string {
	m := generic(raw)
	var limits []string
	if arr, ok := m["limits"].([]any); ok {
		for _, v := range arr {
			limits = append(limits, str(v))
		}
	}
	return strings.Join(limits, ",")
}

// 面板管理的配置名称；不符合的（如 web_api）不会被删除
var (
	panelServiceRe = regexp.MustCompile(`^(\d+_\d+_\d+_(tcp|udp)|\d+_tls|shared_443_[a-z0-9]+_tls)$`)
	panelChainRe   = regexp.MustCompile(`^chains_\d+$`)
	panelLimiterRe = regexp.MustCompile(`^(\d+|u_\d+(_t_\d+)?)$`)
)

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

type diffNoteFn func(action, name string, r *AgentResult) bool

func syncLimiters(nodeID int64, have, want *nodeState, note diffNoteFn, touched map[string]bool) {
	for _, name := range sortedKeys(want.limiters) {
		d := want.limiters[name]
		if old, exists := have.limiters[name]; !exists {
			note("创建限速器", name, okIf(sendMsg(nodeID, d, "AddLimiters"), "exists"))
			if touched != nil {
				touched[name] = true
			}
		} else if limiterFP(old) != limiterFP(d) {
			r := sendMsg(nodeID, map[string]any{"limiter": name, "data": d}, "UpdateLimiters")
			if strings.Contains(r.Msg, "not found") {
				r = okIf(sendMsg(nodeID, d, "AddLimiters"), "exists")
			}
			note("更新限速器", name, r)
			if touched != nil {
				touched[name] = true
			}
		}
	}
}

func syncChains(nodeID int64, have, want *nodeState, mode string, note diffNoteFn, touched map[string]bool) {
	for _, name := range sortedKeys(want.chains) {
		d := want.chains[name]
		if old, exists := have.chains[name]; !exists {
			if mode == "update" {
				continue
			}
			note("创建转发链", name, okIf(sendMsg(nodeID, d, "AddChains"), "exists"))
			if touched != nil {
				touched[name] = true
			}
		} else if chainFP(old) != chainFP(d) {
			if mode == "add" {
				continue
			}
			r := sendMsg(nodeID, map[string]any{"chain": name, "data": d}, "UpdateChains")
			if strings.Contains(r.Msg, "not found") {
				r = okIf(sendMsg(nodeID, d, "AddChains"), "exists")
			}
			note("更新转发链", name, r)
			if touched != nil {
				touched[name] = true
			}
		}
	}
}

func syncServices(nodeID int64, have, want *nodeState, kind, pauseMode string, note diffNoteFn, restarted, touched map[string]bool) {
	for _, name := range sortedKeys(want.services) {
		isTLS := strings.HasSuffix(name, "_tls")
		if kind == "tls" && !isTLS {
			continue
		}
		if kind == "forward" && isTLS {
			continue
		}
		d := want.services[name]
		old, exists := have.services[name]
		pushed := false
		if pauseMode != "pause-only" {
			if !exists {
				if touched != nil {
					touched[name] = true
				}
				if !note("创建服务", name, okIf(sendMsg(nodeID, []any{d}, "AddService"), "exists")) {
					continue
				}
				pushed = true
			} else if serviceFP(old) != serviceFP(d) {
				if touched != nil {
					touched[name] = true
				}
				r := sendMsg(nodeID, []any{d}, "UpdateService")
				if strings.Contains(r.Msg, "not found") {
					r = okIf(sendMsg(nodeID, []any{d}, "AddService"), "exists")
				}
				if !note("更新服务", name, r) {
					continue
				}
				pushed = true
			}
			if pushed && restarted != nil {
				restarted[name] = true
			}
		}
		// 新建/更新后的服务处于运行状态；其余按上报的暂停状态比较
		running := pushed || (restarted != nil && restarted[name]) || !have.paused[name]
		if want.paused[name] && running && pauseMode != "resume-only" {
			if touched != nil {
				touched[name] = true
			}
			note("暂停服务", name, sendMsg(nodeID, map[string]any{"services": []string{name}}, "PauseService"))
		} else if !want.paused[name] && !running && pauseMode != "pause-only" {
			if touched != nil {
				touched[name] = true
			}
			note("恢复服务", name, sendMsg(nodeID, map[string]any{"services": []string{name}}, "ResumeService"))
		}
	}
}

func deleteExtras(nodeID int64, have, want *nodeState, note diffNoteFn) {
	var extraSvc []string
	for _, name := range sortedKeys(have.services) {
		if _, ok := want.services[name]; !ok && panelServiceRe.MatchString(name) {
			extraSvc = append(extraSvc, name)
		}
	}
	if len(extraSvc) > 0 {
		note("删除服务", strings.Join(extraSvc, ","), okIf(sendMsg(nodeID, map[string]any{"services": extraSvc}, "DeleteService"), "not found"))
	}
	for _, name := range sortedKeys(have.chains) {
		if _, ok := want.chains[name]; !ok && panelChainRe.MatchString(name) {
			note("删除转发链", name, okIf(sendMsg(nodeID, map[string]any{"chain": name}, "DeleteChains"), "not found"))
		}
	}
	for _, name := range sortedKeys(have.limiters) {
		if _, ok := want.limiters[name]; !ok && panelLimiterRe.MatchString(name) {
			note("删除限速器", name, okIf(sendMsg(nodeID, map[string]any{"limiter": name}, "DeleteLimiters"), "not found"))
		}
	}
}

// applyDiff 把节点从 have 调整到 want，返回失败信息（成功为空）
func applyDiff(nodeID int64, have, want *nodeState) []string {
	var errs []string
	changed := 0
	note := func(action, name string, r *AgentResult) bool {
		changed++
		if r.ok() {
			return true
		}
		errs = append(errs, fmt.Sprintf("%s %s: %s", action, name, r.Msg))
		return false
	}

	syncLimiters(nodeID, have, want, note, nil)
	syncChains(nodeID, have, want, "all", note, nil)
	syncServices(nodeID, have, want, "all", "all", note, nil, nil)
	deleteExtras(nodeID, have, want, note)

	if changed > 0 {
		log.Printf("节点 %d 配置同步：%d 项变更，%d 项失败", nodeID, changed, len(errs))
	}
	return errs
}

const syncDirtyNodesKey = "sync_dirty_nodes"

func loadDirtySyncNodes() map[int64]bool {
	out := map[int64]bool{}
	raw := strings.TrimSpace(getSetting(syncDirtyNodesKey))
	if raw == "" {
		return out
	}
	var ids []int64
	if err := json.Unmarshal([]byte(raw), &ids); err == nil {
		for _, id := range ids {
			if id > 0 {
				out[id] = true
			}
		}
	}
	return out
}

func saveDirtySyncNodes(m map[int64]bool) {
	ids := make([]int64, 0, len(m))
	for id := range m {
		if id > 0 {
			ids = append(ids, id)
		}
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	b, _ := json.Marshal(ids)
	setSetting(syncDirtyNodesKey, string(b))
}

func markNodesSyncDirty(ids []int64) {
	if len(ids) == 0 {
		return
	}
	m := loadDirtySyncNodes()
	changed := false
	for _, id := range ids {
		if id > 0 && !m[id] {
			m[id] = true
			changed = true
		}
	}
	if changed {
		saveDirtySyncNodes(m)
	}
}

func clearNodesSyncDirty(ids []int64) {
	if len(ids) == 0 {
		return
	}
	m := loadDirtySyncNodes()
	if len(m) == 0 {
		return
	}
	changed := false
	for _, id := range ids {
		if m[id] {
			delete(m, id)
			changed = true
		}
	}
	if changed {
		saveDirtySyncNodes(m)
	}
}

func recordPushSyncStatus(nodeIDs []int64, failed map[int64]bool) {
	var okIDs, failIDs []int64
	seen := map[int64]bool{}
	for _, id := range nodeIDs {
		if seen[id] {
			continue
		}
		seen[id] = true
		if failed[id] {
			failIDs = append(failIDs, id)
		} else if nodeOnline(id) {
			okIDs = append(okIDs, id)
		}
	}
	if len(failIDs) > 0 {
		markNodesSyncDirty(failIDs)
	}
	if len(okIDs) > 0 {
		clearNodesSyncDirty(okIDs)
	}
}

// reconcileNode 按节点上报的实际配置对账
func reconcileNode(nodeID int64, actual *nodeState) {
	forwardMu.Lock()
	defer forwardMu.Unlock()
	reconcileMu.Lock()
	defer reconcileMu.Unlock()
	want := desiredStates([]int64{nodeID})[nodeID]
	if want == nil {
		return
	}
	errs := applyDiff(nodeID, actual, want)
	if len(errs) > 0 {
		markNodesSyncDirty([]int64{nodeID})
		for _, e := range errs {
			log.Printf("节点 %d 配置同步失败: %s", nodeID, e)
		}
	} else {
		clearNodesSyncDirty([]int64{nodeID})
	}
}

type pushTouched struct {
	limiters map[int64]map[string]bool
	chains   map[int64]map[string]bool
	services map[int64]map[string]bool
}

func newPushTouched() *pushTouched {
	return &pushTouched{
		limiters: map[int64]map[string]bool{},
		chains:   map[int64]map[string]bool{},
		services: map[int64]map[string]bool{},
	}
}

func touchedNodeSet(m map[int64]map[string]bool, id int64) map[string]bool {
	if m == nil {
		return nil
	}
	s := m[id]
	if s == nil {
		s = map[string]bool{}
		m[id] = s
	}
	return s
}

func pausedSkipSet(ids []int64, pausedMap map[int64]int64, now int64) map[int64]bool {
	out := map[int64]bool{}
	for _, id := range ids {
		if isNodePaused(pausedMap, id, now) {
			out[id] = true
		}
	}
	return out
}

func recordPushSyncStatusWithSkip(nodeIDs []int64, failed map[int64]bool, skipped map[int64]bool) {
	var okIDs, dirtyIDs []int64
	seen := map[int64]bool{}
	for _, id := range nodeIDs {
		if seen[id] {
			continue
		}
		seen[id] = true
		if failed[id] || skipped[id] {
			dirtyIDs = append(dirtyIDs, id)
		} else if nodeOnline(id) {
			okIDs = append(okIDs, id)
		}
	}
	if len(dirtyIDs) > 0 {
		markNodesSyncDirty(dirtyIDs)
	}
	if len(okIDs) > 0 {
		clearNodesSyncDirty(okIDs)
	}
}

// pushChanges 数据库变更前后的期望配置对比，按三阶段安全下发到在线且未暂停的节点（已暂停/离线节点记脏待恢复或上线对账）：
// 1. 先创建/更新限速器、新建转发链和 *_tls 隧道监听服务，确保新加入的下游节点端口先就绪；
// 2. 再更新已有转发链与入口转发服务，避免入口先切路由再开端口导致的瞬时失败拉黑；
// 3. 最后删除废弃配置。
func pushChanges(before, after map[int64]*nodeState) []string {
	ids := make([]int64, 0, len(after))
	for id := range after {
		ids = append(ids, id)
	}
	skipped := pausedSkipSet(ids, loadNodePauseMap(), nowMs())
	errs, _, failed := pushChangesTracked(before, after, skipped)
	recordPushSyncStatusWithSkip(ids, failed, skipped)
	return errs
}

func pushChangesTracked(before, after map[int64]*nodeState, skipNodes map[int64]bool) ([]string, *pushTouched, map[int64]bool) {
	var errs []string
	var errMu sync.Mutex
	touched := newPushTouched()
	var touchedMu sync.Mutex
	failed := map[int64]bool{}
	ids := make([]int64, 0, len(after))
	for id := range after {
		if (skipNodes == nil || !skipNodes[id]) && nodeOnline(id) {
			ids = append(ids, id)
		}
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })

	stateOrEmpty := func(m map[int64]*nodeState, id int64) *nodeState {
		if s := m[id]; s != nil {
			return s
		}
		return newNodeState()
	}
	nodeNote := func(id int64) diffNoteFn {
		return func(action, name string, r *AgentResult) bool {
			if r.ok() {
				return true
			}
			errMu.Lock()
			failed[id] = true
			errs = append(errs, fmt.Sprintf("节点%d %s %s: %s", id, action, name, r.Msg))
			errMu.Unlock()
			return false
		}
	}

	restartedTLS := map[int64]map[string]bool{}
	for _, id := range ids {
		restartedTLS[id] = map[string]bool{}
		touchedNodeSet(touched.limiters, id)
		touchedNodeSet(touched.chains, id)
		touchedNodeSet(touched.services, id)
	}
	_ = touchedMu

	// Phase 1: 限速器 + 新建转发链 + 隧道监听服务 (*_tls) 启动/恢复（跨节点并发）
	var wg sync.WaitGroup
	for _, id := range ids {
		wg.Add(1)
		go func(nodeID int64) {
			defer wg.Done()
			have, want, note := stateOrEmpty(before, nodeID), after[nodeID], nodeNote(nodeID)
			syncLimiters(nodeID, have, want, note, touched.limiters[nodeID])
			syncChains(nodeID, have, want, "add", note, touched.chains[nodeID])
			syncServices(nodeID, have, want, "tls", "resume-only", note, restartedTLS[nodeID], touched.services[nodeID])
		}(id)
	}
	wg.Wait()

	// Phase 2: 更新已有转发链 + 入口转发服务（跨节点并发）
	for _, id := range ids {
		wg.Add(1)
		go func(nodeID int64) {
			defer wg.Done()
			have, want, note := stateOrEmpty(before, nodeID), after[nodeID], nodeNote(nodeID)
			syncChains(nodeID, have, want, "update", note, touched.chains[nodeID])
			syncServices(nodeID, have, want, "forward", "all", note, nil, touched.services[nodeID])
		}(id)
	}
	wg.Wait()

	// Phase 3: 暂停已被摘除的 *_tls 隧道监听服务 + 删除废弃配置（跨节点并发）
	for _, id := range ids {
		wg.Add(1)
		go func(nodeID int64) {
			defer wg.Done()
			have, want, note := stateOrEmpty(before, nodeID), after[nodeID], nodeNote(nodeID)
			syncServices(nodeID, have, want, "tls", "pause-only", note, restartedTLS[nodeID], touched.services[nodeID])
			deleteExtras(nodeID, have, want, note)
		}(id)
	}
	wg.Wait()

	return errs, touched, failed
}

// ensureTunnelSynced 隧道编辑后的零中断自愈校验（跨节点并发 + 批量 Pause/Resume + 跳过已暂停节点）
func ensureTunnelSynced(tunnelID int64, nodeIDs []int64, forwardIDs map[int64]bool, after map[int64]*nodeState, pushed *pushTouched, forceUpdateNodes map[int64]bool, failed map[int64]bool, skipNodes map[int64]bool, tlsSvcByNode map[int64]string) []string {
	var errs []string
	var mu sync.Mutex
	seen := map[int64]bool{}
	var onlineIDs []int64
	for _, id := range nodeIDs {
		if seen[id] || (skipNodes != nil && skipNodes[id]) || !nodeOnline(id) {
			continue
		}
		seen[id] = true
		onlineIDs = append(onlineIDs, id)
	}
	if len(onlineIDs) == 0 {
		return errs
	}
	sort.Slice(onlineIDs, func(i, j int) bool { return onlineIDs[i] < onlineIDs[j] })

	defaultTLSName := fmt.Sprintf("%d_tls", tunnelID)
	chainName := fmt.Sprintf("chains_%d", tunnelID)

	isTunnelForwardSvc := func(name string) bool {
		if strings.HasSuffix(name, "_tls") {
			return false
		}
		idx := strings.IndexByte(name, '_')
		if idx <= 0 {
			return false
		}
		fid, err := strconv.ParseInt(name[:idx], 10, 64)
		return err == nil && forwardIDs[fid]
	}

	markFail := func(id int64, msg string) {
		mu.Lock()
		if failed != nil {
			failed[id] = true
		}
		errs = append(errs, msg)
		mu.Unlock()
	}

	// Stage 1: 关联限速器 + 下游 *_tls 隧道监听服务（跨节点并发）
	var wg sync.WaitGroup
	for _, id := range onlineIDs {
		wg.Add(1)
		go func(nodeID int64) {
			defer wg.Done()
			want := after[nodeID]
			if want == nil {
				return
			}
			var touchedLim, touchedSvc map[string]bool
			if pushed != nil {
				touchedLim = pushed.limiters[nodeID]
				touchedSvc = pushed.services[nodeID]
			}
			forceUpdate := forceUpdateNodes != nil && forceUpdateNodes[nodeID]
			neededLimiters := map[string]bool{}
			for _, name := range sortedKeys(want.services) {
				if !isTunnelForwardSvc(name) {
					continue
				}
				lim := str(want.services[name]["limiter"])
				if lim != "" {
					if _, ok := want.limiters[lim]; ok {
						neededLimiters[lim] = true
					}
				}
			}
			for _, limName := range sortedKeys(neededLimiters) {
				if touchedLim != nil && touchedLim[limName] {
					continue
				}
				d := want.limiters[limName]
				r := sendMsg(nodeID, map[string]any{"limiter": limName, "data": d}, "UpdateLimiters")
				if strings.Contains(r.Msg, "not found") {
					r = okIf(sendMsg(nodeID, d, "AddLimiters"), "exists")
				}
				if !r.ok() {
					markFail(nodeID, fmt.Sprintf("节点%d 校验限速器 %s: %s", nodeID, limName, r.Msg))
				}
			}
			tlsName := defaultTLSName
			if tlsSvcByNode != nil && tlsSvcByNode[nodeID] != "" {
				tlsName = tlsSvcByNode[nodeID]
			}
			if d, ok := want.services[tlsName]; ok && (touchedSvc == nil || !touchedSvc[tlsName]) {
				if forceUpdate {
					r := sendMsg(nodeID, []any{d}, "UpdateService")
					if strings.Contains(r.Msg, "not found") {
						r = okIf(sendMsg(nodeID, []any{d}, "AddService"), "exists")
					}
					if !r.ok() {
						markFail(nodeID, fmt.Sprintf("节点%d 同步隧道服务 %s: %s", nodeID, tlsName, r.Msg))
					} else if want.paused[tlsName] {
						if pr := sendMsg(nodeID, map[string]any{"services": []string{tlsName}}, "PauseService"); !pr.ok() {
							markFail(nodeID, fmt.Sprintf("节点%d 暂停隧道服务 %s: %s", nodeID, tlsName, pr.Msg))
						}
					}
				} else {
					raw := sendMsg(nodeID, []any{d}, "AddService")
					created := raw.ok()
					r := okIf(raw, "exists")
					if !r.ok() {
						markFail(nodeID, fmt.Sprintf("节点%d 校验隧道服务 %s: %s", nodeID, tlsName, r.Msg))
					} else if created && want.paused[tlsName] {
						if pr := sendMsg(nodeID, map[string]any{"services": []string{tlsName}}, "PauseService"); !pr.ok() {
							markFail(nodeID, fmt.Sprintf("节点%d 暂停隧道服务 %s: %s", nodeID, tlsName, pr.Msg))
						}
					} else if !created && !want.paused[tlsName] {
						if rr := sendMsg(nodeID, map[string]any{"services": []string{tlsName}}, "ResumeService"); !rr.ok() {
							markFail(nodeID, fmt.Sprintf("节点%d 恢复隧道服务 %s: %s", nodeID, tlsName, rr.Msg))
						}
					}
				}
			}
		}(id)
	}
	wg.Wait()

	// Stage 2: 转发链 chains_{tunnelID}（跨节点并发，原子热更新路由）
	for _, id := range onlineIDs {
		wg.Add(1)
		go func(nodeID int64) {
			defer wg.Done()
			want := after[nodeID]
			if want == nil {
				return
			}
			d, ok := want.chains[chainName]
			if !ok {
				return
			}
			if pushed != nil && pushed.chains[nodeID] != nil && pushed.chains[nodeID][chainName] {
				return
			}
			r := sendMsg(nodeID, map[string]any{"chain": chainName, "data": d}, "UpdateChains")
			if strings.Contains(r.Msg, "not found") {
				r = okIf(sendMsg(nodeID, d, "AddChains"), "exists")
			}
			if !r.ok() {
				markFail(nodeID, fmt.Sprintf("节点%d 校验转发链 %s: %s", nodeID, chainName, r.Msg))
			}
		}(id)
	}
	wg.Wait()

	// Stage 3: 本隧道入口转发服务（跨节点并发 + 批量 PauseService/ResumeService）
	for _, id := range onlineIDs {
		wg.Add(1)
		go func(nodeID int64) {
			defer wg.Done()
			want := after[nodeID]
			if want == nil {
				return
			}
			var touchedSvc map[string]bool
			if pushed != nil {
				touchedSvc = pushed.services[nodeID]
			}
			forceUpdate := forceUpdateNodes != nil && forceUpdateNodes[nodeID]
			var toPause, toResume []string
			var listMu sync.Mutex
			sem := make(chan struct{}, 6)
			var svcWg sync.WaitGroup
			for _, name := range sortedKeys(want.services) {
				if !isTunnelForwardSvc(name) {
					continue
				}
				if touchedSvc != nil && touchedSvc[name] {
					continue
				}
				svcWg.Add(1)
				sem <- struct{}{}
				go func(svcName string) {
					defer svcWg.Done()
					defer func() { <-sem }()
					d := want.services[svcName]
					if forceUpdate {
						r := sendMsg(nodeID, []any{d}, "UpdateService")
						if strings.Contains(r.Msg, "not found") {
							r = okIf(sendMsg(nodeID, []any{d}, "AddService"), "exists")
						}
						if !r.ok() {
							markFail(nodeID, fmt.Sprintf("节点%d 同步服务 %s: %s", nodeID, svcName, r.Msg))
							return
						}
						if want.paused[svcName] {
							listMu.Lock()
							toPause = append(toPause, svcName)
							listMu.Unlock()
						}
						return
					}
					raw := sendMsg(nodeID, []any{d}, "AddService")
					created := raw.ok()
					r := okIf(raw, "exists")
					if !r.ok() {
						markFail(nodeID, fmt.Sprintf("节点%d 校验服务 %s: %s", nodeID, svcName, r.Msg))
						return
					}
					if created && want.paused[svcName] {
						listMu.Lock()
						toPause = append(toPause, svcName)
						listMu.Unlock()
					} else if !created && !want.paused[svcName] {
						listMu.Lock()
						toResume = append(toResume, svcName)
						listMu.Unlock()
					}
				}(name)
			}
			svcWg.Wait()
			if len(toPause) > 0 {
				if pr := sendMsg(nodeID, map[string]any{"services": toPause}, "PauseService"); !pr.ok() {
					markFail(nodeID, fmt.Sprintf("节点%d 批量暂停服务: %s", nodeID, pr.Msg))
				}
			}
			if len(toResume) > 0 {
				if rr := sendMsg(nodeID, map[string]any{"services": toResume}, "ResumeService"); !rr.ok() {
					markFail(nodeID, fmt.Sprintf("节点%d 批量恢复服务: %s", nodeID, rr.Msg))
				}
			}
		}(id)
	}
	wg.Wait()

	return errs
}

func nodeOnline(id int64) bool {
	hub.mu.RLock()
	defer hub.mu.RUnlock()
	return hub.nodes[id] != nil
}

// relatedNodeIDs 与该节点共用隧道的所有节点（含自身）
func relatedNodeIDs(nodeID int64) []int64 {
	set := map[int64]bool{nodeID: true}
	rows, err := db.Query(`SELECT DISTINCT b.node_id FROM chain_tunnel a JOIN chain_tunnel b ON a.tunnel_id = b.tunnel_id WHERE a.node_id = ?`, nodeID)
	must(err)
	for rows.Next() {
		var id int64
		if rows.Scan(&id) == nil {
			set[id] = true
		}
	}
	rows.Close()
	ids := make([]int64, 0, len(set))
	for id := range set {
		ids = append(ids, id)
	}
	return ids
}

type nodeSyncResult struct {
	NodeID      int64  `json:"nodeId"`
	Name        string `json:"name"`
	Status      string `json:"status"`
	SyncedItems int    `json:"syncedItems"`
	Message     string `json:"message"`
}

// forceSyncNodeStates 将数据库中的期望配置按「先下游监听 → 再转发链与入口转发」两阶段重新下发到所有在线节点
func forceSyncNodeStates(nodes []*Node, wantMap map[int64]*nodeState) []nodeSyncResult {
	type stat struct {
		synced int
		errs   []string
	}
	var online []*Node
	stats := map[int64]*stat{}
	for _, n := range nodes {
		if nodeOnline(n.ID) {
			online = append(online, n)
			stats[n.ID] = &stat{}
		}
	}
	record := func(nodeID int64, action, name string, r *AgentResult) bool {
		st := stats[nodeID]
		if r.ok() {
			st.synced++
			return true
		}
		st.errs = append(st.errs, fmt.Sprintf("%s %s: %s", action, name, r.Msg))
		return false
	}

	// Stage 1: 协议开关 + 限速器 + 隧道监听服务 (*_tls)
	for _, n := range online {
		want := wantMap[n.ID]
		if want == nil {
			want = newNodeState()
		}
		record(n.ID, "同步协议", "protocol", sendMsg(n.ID, map[string]any{"http": n.HTTP, "tls": n.TLS, "socks": n.Socks}, "SetProtocol"))
		for _, name := range sortedKeys(want.limiters) {
			d := want.limiters[name]
			r := sendMsg(n.ID, map[string]any{"limiter": name, "data": d}, "UpdateLimiters")
			if strings.Contains(r.Msg, "not found") {
				r = okIf(sendMsg(n.ID, d, "AddLimiters"), "exists")
			}
			record(n.ID, "同步限速器", name, r)
		}
		for _, name := range sortedKeys(want.services) {
			if !strings.HasSuffix(name, "_tls") {
				continue
			}
			d := want.services[name]
			r := sendMsg(n.ID, []any{d}, "UpdateService")
			if strings.Contains(r.Msg, "not found") {
				r = okIf(sendMsg(n.ID, []any{d}, "AddService"), "exists")
			}
			if !record(n.ID, "同步隧道服务", name, r) {
				continue
			}
			if want.paused[name] {
				record(n.ID, "暂停隧道服务", name, sendMsg(n.ID, map[string]any{"services": []string{name}}, "PauseService"))
			}
		}
	}

	// Stage 2: 转发链 + 入口转发服务及暂停态
	for _, n := range online {
		want := wantMap[n.ID]
		if want == nil {
			want = newNodeState()
		}
		for _, name := range sortedKeys(want.chains) {
			d := want.chains[name]
			r := sendMsg(n.ID, map[string]any{"chain": name, "data": d}, "UpdateChains")
			if strings.Contains(r.Msg, "not found") {
				r = okIf(sendMsg(n.ID, d, "AddChains"), "exists")
			}
			record(n.ID, "同步转发链", name, r)
		}
		for _, name := range sortedKeys(want.services) {
			if strings.HasSuffix(name, "_tls") {
				continue
			}
			d := want.services[name]
			r := sendMsg(n.ID, []any{d}, "UpdateService")
			if strings.Contains(r.Msg, "not found") {
				r = okIf(sendMsg(n.ID, []any{d}, "AddService"), "exists")
			}
			if !record(n.ID, "同步转发服务", name, r) {
				continue
			}
			if want.paused[name] {
				record(n.ID, "暂停转发服务", name, sendMsg(n.ID, map[string]any{"services": []string{name}}, "PauseService"))
			}
		}
	}

	out := make([]nodeSyncResult, 0, len(nodes))
	for _, n := range nodes {
		st := stats[n.ID]
		if st == nil {
			out = append(out, nodeSyncResult{
				NodeID:  n.ID,
				Name:    n.Name,
				Status:  "offline",
				Message: "节点离线（上线后自动对账）",
			})
			continue
		}
		if len(st.errs) > 0 {
			out = append(out, nodeSyncResult{
				NodeID:      n.ID,
				Name:        n.Name,
				Status:      "failed",
				SyncedItems: st.synced,
				Message:     strings.Join(st.errs, "；"),
			})
			continue
		}
		out = append(out, nodeSyncResult{
			NodeID:      n.ID,
			Name:        n.Name,
			Status:      "synced",
			SyncedItems: st.synced,
			Message:     fmt.Sprintf("已同步 %d 项配置", st.synced),
		})
	}
	var syncedIDs, failedIDs []int64
	for _, r := range out {
		switch r.Status {
		case "synced":
			syncedIDs = append(syncedIDs, r.NodeID)
		case "failed":
			failedIDs = append(failedIDs, r.NodeID)
		}
	}
	clearNodesSyncDirty(syncedIDs)
	markNodesSyncDirty(failedIDs)
	return out
}

// retryDirtyNodesSync 定时补偿同步：对历史同步失败且当前在线的节点自动重新下发完整期望配置
func retryDirtyNodesSync() int {
	dirty := loadDirtySyncNodes()
	if len(dirty) == 0 {
		return 0
	}
	forwardMu.Lock()
	defer forwardMu.Unlock()
	reconcileMu.Lock()
	defer reconcileMu.Unlock()

	curDirty := loadDirtySyncNodes()
	if len(curDirty) == 0 {
		return 0
	}
	pausedMap := loadNodePauseMap()
	now := nowMs()
	var targets []*Node
	var ids, staleIDs []int64
	for id := range curDirty {
		n := getNode(id)
		if n == nil {
			staleIDs = append(staleIDs, id)
		} else if !isNodePaused(pausedMap, id, now) && nodeOnline(id) {
			targets = append(targets, n)
			ids = append(ids, id)
		}
	}
	if len(staleIDs) > 0 {
		clearNodesSyncDirty(staleIDs)
	}
	if len(targets) == 0 {
		return 0
	}
	results := forceSyncNodeStates(targets, desiredStates(ids))
	okCount := 0
	for _, r := range results {
		if r.Status == "synced" {
			okCount++
		}
	}
	return okCount
}

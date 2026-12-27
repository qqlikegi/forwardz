package main

import (
	"encoding/json"
	"fmt"
	"log"
	"sort"
	"strconv"
	"strings"
)

const nodePauseMapKey = "node_pause_map"

// loadNodePauseMap 从 system_setting 读取节点暂停表（key=nodeID, val=0 永久暂停 / >0 自动恢复 UTC 毫秒时间戳）
func loadNodePauseMap() map[int64]int64 {
	raw := strings.TrimSpace(getSetting(nodePauseMapKey))
	out := map[int64]int64{}
	if raw == "" {
		return out
	}
	var obj map[string]int64
	if err := json.Unmarshal([]byte(raw), &obj); err != nil {
		return out
	}
	for k, v := range obj {
		id, err := strconv.ParseInt(k, 10, 64)
		if err == nil && id > 0 && v >= 0 {
			out[id] = v
		}
	}
	return out
}

func saveNodePauseMap(m map[int64]int64) {
	clean := make(map[string]int64, len(m))
	for id, until := range m {
		if id > 0 && until >= 0 {
			clean[strconv.FormatInt(id, 10)] = until
		}
	}
	b, err := json.Marshal(clean)
	if err != nil {
		return
	}
	setSetting(nodePauseMapKey, string(b))
}

func isNodePaused(m map[int64]int64, nodeID, now int64) bool {
	until, ok := m[nodeID]
	if !ok {
		return false
	}
	return until == 0 || until > now
}

func nodePausedUntil(m map[int64]int64, nodeID, now int64) *int64 {
	until, ok := m[nodeID]
	if !ok {
		return nil
	}
	if until == 0 || until > now {
		v := until
		return &v
	}
	return nil
}

func duePausedNodeIDs(m map[int64]int64, now int64) []int64 {
	var due []int64
	for id, until := range m {
		if until > 0 && until <= now {
			due = append(due, id)
		}
	}
	sort.Slice(due, func(i, j int) bool { return due[i] < due[j] })
	return due
}

// nodePause 暂停节点：仅在面板侧调度（上游摘除该节点路由、整段全停时同步暂停入口转发），不对被暂停节点本身下发操作；离线/关机同样可用
func nodePause(c *Ctx) any {
	var d struct {
		ID        Num  `json:"id"`
		Permanent bool `json:"permanent"`
		ResumeAt  Num  `json:"resumeAt"`
	}
	c.bind(&d)
	notNull(d.ID, "节点ID不能为空")
	id := d.ID.Int()

	var until int64
	if !d.Permanent {
		if !d.ResumeAt.Valid {
			return fail("请指定自动恢复时间或选择永久暂停")
		}
		until = d.ResumeAt.Int()
		now := nowMs()
		if until <= now+10_000 {
			return fail("自动恢复时间必须晚于当前时间")
		}
		if until > now+5*365*86400_000 {
			return fail("定时恢复时间不能超过 5 年，如需长期暂停请选择永久暂停")
		}
	}

	forwardMu.Lock()
	defer forwardMu.Unlock()
	reconcileMu.Lock()
	defer reconcileMu.Unlock()

	if getNode(id) == nil {
		return fail("节点不存在")
	}
	var otherNodes []int64
	for _, rid := range relatedNodeIDs(id) {
		if rid != id {
			otherNodes = append(otherNodes, rid)
		}
	}
	before := desiredStates(otherNodes)
	pausedMap := loadNodePauseMap()
	pausedMap[id] = until
	saveNodePauseMap(pausedMap)
	go dnsEngine.checkHealthAndFailover(id)
	if errs := pushChanges(before, desiredStates(otherNodes)); len(errs) > 0 {
		return fail("节点已标记暂停，但部分关联节点路由同步失败（重连后自动生效）：" + strings.Join(errs, "；"))
	}
	return ok(map[string]any{"id": id, "paused": true, "pausedUntil": until})
}

// nodeResume 恢复节点：清除暂停标记，立即将流量从上游/入口重新导向该节点（无需改动该节点本身）
func nodeResume(c *Ctx) any {
	id := c.params().int("id")
	forwardMu.Lock()
	defer forwardMu.Unlock()
	reconcileMu.Lock()
	defer reconcileMu.Unlock()

	node := getNode(id)
	if node == nil {
		return fail("节点不存在")
	}
	var otherNodes []int64
	for _, rid := range relatedNodeIDs(id) {
		if rid != id {
			otherNodes = append(otherNodes, rid)
		}
	}
	before := desiredStates(otherNodes)
	pausedMap := loadNodePauseMap()
	delete(pausedMap, id)
	saveNodePauseMap(pausedMap)
	markNodeTrafficPauseBypassOnResume(id)

	// 若该节点在暂停期间错过隧道/配置改动（被记脏），切入上游流量前先将其自身配置同步就绪
	var errs []string
	dirtyBefore := loadDirtySyncNodes()
	if dirtyBefore[id] && nodeOnline(id) {
		for _, rr := range forceSyncNodeStates([]*Node{node}, desiredStates([]int64{id})) {
			if rr.Status == "failed" {
				errs = append(errs, fmt.Sprintf("节点%d 恢复前补偿同步失败: %s", rr.NodeID, rr.Message))
			}
		}
	}
	errs = append(errs, pushChanges(before, desiredStates(otherNodes))...)
	if len(errs) > 0 {
		return fail("节点已标记恢复，但部分关联节点路由同步失败（后台将自动重试，重连也会自动对账）：" + strings.Join(errs, "；"))
	}
	return ok(map[string]any{"id": id, "paused": false, "pausedUntil": nil})
}

// resumeDuePausedNodes 扫描并自动恢复已到达恢复时间的节点，同时按北京时间滚转到期的流量统计周期
func resumeDuePausedNodes() int {
	rolloverTrafficPauseCycles()
	now := nowMs()
	if len(duePausedNodeIDs(loadNodePauseMap(), now)) == 0 {
		return 0
	}

	forwardMu.Lock()
	defer forwardMu.Unlock()
	reconcileMu.Lock()
	defer reconcileMu.Unlock()

	curNow := nowMs()
	pausedMap := loadNodePauseMap()
	dueIDs := duePausedNodeIDs(pausedMap, curNow)
	if len(dueIDs) == 0 {
		return 0
	}

	affectedSet := map[int64]bool{}
	forcePaused := map[int64]bool{}
	for _, id := range dueIDs {
		forcePaused[id] = true
	}
	for _, id := range dueIDs {
		for _, rid := range relatedNodeIDs(id) {
			if !forcePaused[rid] {
				affectedSet[rid] = true
			}
		}
	}
	related := make([]int64, 0, len(affectedSet))
	for rid := range affectedSet {
		related = append(related, rid)
	}

	before := desiredStatesWithForcePaused(related, forcePaused)
	for _, id := range dueIDs {
		delete(pausedMap, id)
	}
	saveNodePauseMap(pausedMap)

	dirtyBefore := loadDirtySyncNodes()
	var dirtyResumed []*Node
	var dirtyResumedIDs []int64
	for _, id := range dueIDs {
		if dirtyBefore[id] && nodeOnline(id) {
			if n := getNode(id); n != nil {
				dirtyResumed = append(dirtyResumed, n)
				dirtyResumedIDs = append(dirtyResumedIDs, id)
			}
		}
	}
	if len(dirtyResumed) > 0 {
		forceSyncNodeStates(dirtyResumed, desiredStates(dirtyResumedIDs))
	}

	after := desiredStates(related)
	errs := pushChanges(before, after)
	if len(errs) > 0 {
		log.Printf("定时自动恢复节点 %v 完成，但部分配置同步失败: %s", dueIDs, strings.Join(errs, "；"))
	} else {
		log.Printf("定时自动恢复节点 %v 成功", dueIDs)
	}
	return len(dueIDs)
}

// syncNodeAvailabilityRouting 节点意外离线/重新上线时的隧道自动跳过与自动恢复调度（始终生效）：
// - 离线时：立即将节点从关联隧道的上游转发链摘除；
// - 上线时：若未被手动/定时/流量暂停，先补偿同步离线期间错过的配置，再立即恢复回上游转发链；
// - 手动/定时/流量暂停中的节点上线或离线均不改变上游路由，绝不误恢复。
func syncNodeAvailabilityRouting(nodeID int64, becameOnline bool) {
	forwardMu.Lock()
	defer forwardMu.Unlock()
	reconcileMu.Lock()
	defer reconcileMu.Unlock()

	node := getNode(nodeID)
	if node == nil {
		return
	}
	pausedMap := loadNodePauseMap()
	now := nowMs()
	if isNodePaused(pausedMap, nodeID, now) {
		return
	}

	var otherNodes []int64
	for _, rid := range relatedNodeIDs(nodeID) {
		if rid != nodeID {
			otherNodes = append(otherNodes, rid)
		}
	}
	if len(otherNodes) == 0 {
		return
	}

	if becameOnline {
		dirtyBefore := loadDirtySyncNodes()
		if dirtyBefore[nodeID] && nodeOnline(nodeID) {
			forceSyncNodeStates([]*Node{node}, desiredStates([]int64{nodeID}))
		}
	}

	var before map[int64]*nodeState
	if becameOnline {
		before = desiredStatesWithAvailability(otherNodes, nil, map[int64]bool{nodeID: true})
	} else {
		before = desiredStatesWithAvailability(otherNodes, map[int64]bool{nodeID: true}, nil)
	}
	after := desiredStates(otherNodes)
	pausedSkip := pausedSkipSet(otherNodes, pausedMap, now)
	errs, _, failed := pushChangesTracked(before, after, pausedSkip)
	recordPushSyncStatusWithSkip(otherNodes, failed, pausedSkip)
	if len(errs) > 0 {
		log.Printf("节点 %d 上下线自动切换隧道路由（online=%v）部分失败: %s", nodeID, becameOnline, strings.Join(errs, "；"))
	}
}

package main

import (
	"encoding/json"
	"fmt"
	"log"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"
)

const nodeTrafficPauseMapKey = "node_traffic_pause_map"

type NodeTrafficPausePolicy struct {
	Enabled               bool    `json:"enabled"`
	CycleType             string  `json:"cycleType"` // natural_month | monthly_day | weekly | custom_days
	ResetDay              int     `json:"resetDay"`
	CycleDays             int     `json:"cycleDays"`
	AnchorDate            string  `json:"anchorDate"`
	ResetHour             int     `json:"resetHour"`
	ResetMinute           int     `json:"resetMinute"`
	CountMode             string  `json:"countMode"` // both | up | down
	LimitGB               float64 `json:"limitGb"`
	UsedOffsetGB          float64 `json:"usedOffsetGb"`
	CycleStartMs          int64   `json:"cycleStartMs"`
	CycleEndMs            int64   `json:"cycleEndMs"`
	UsedUpBytes           int64   `json:"usedUpBytes"`
	UsedDownBytes         int64   `json:"usedDownBytes"`
	LastSampleUpBytes     int64   `json:"lastSampleUpBytes"`
	LastSampleDownBytes   int64   `json:"lastSampleDownBytes"`
	LastSampleUptime      int64   `json:"lastSampleUptime"`
	TriggeredCycleStartMs int64   `json:"triggeredCycleStartMs"`
	BypassCycleStartMs    int64   `json:"bypassCycleStartMs"`
	UpdatedAt             int64   `json:"updatedAt"`
}

type NodeTrafficPauseView struct {
	NodeTrafficPausePolicy
	UsedBytes  int64 `json:"usedBytes"`
	LimitBytes int64 `json:"limitBytes"`
	Triggered  bool  `json:"triggered"`
	Bypassed   bool  `json:"bypassed"`
}

var (
	trafficPauseMu      sync.Mutex
	trafficPauseCache   map[int64]*NodeTrafficPausePolicy
	trafficPauseLoaded  bool
	trafficPauseDirty   bool
	lastTrafficSaveMs   int64
)

func formatBeijingDateYMD(utcMs int64) string {
	return time.UnixMilli(utcMs).In(beijingLoc).Format("2006-01-02")
}

func daysInBeijingMonth(year int, month time.Month) int {
	return time.Date(year, month+1, 0, 0, 0, 0, 0, beijingLoc).Day()
}

func monthlyBeijingBoundaryMs(year int, month time.Month, resetDay, hour, minute int) int64 {
	first := time.Date(year, month, 1, 0, 0, 0, 0, beijingLoc)
	d := resetDay
	if d < 1 {
		d = 1
	}
	maxD := daysInBeijingMonth(first.Year(), first.Month())
	if d > maxD {
		d = maxD
	}
	return time.Date(first.Year(), first.Month(), d, hour, minute, 0, 0, beijingLoc).UnixMilli()
}

// computeTrafficCycleWindow 计算给定规则在 nowMs 所属的北京时间（UTC+8）统计周期 [cycleStartMs, cycleEndMs)
func computeTrafficCycleWindow(p *NodeTrafficPausePolicy, nowMs int64) (int64, int64) {
	hh := p.ResetHour
	if hh < 0 {
		hh = 0
	} else if hh > 23 {
		hh = 23
	}
	mm := p.ResetMinute
	if mm < 0 {
		mm = 0
	} else if mm > 59 {
		mm = 59
	}
	t := time.UnixMilli(nowMs).In(beijingLoc)

	switch p.CycleType {
	case "natural_month", "monthly_day":
		rDay := 1
		if p.CycleType == "monthly_day" {
			rDay = p.ResetDay
			if rDay < 1 {
				rDay = 1
			} else if rDay > 31 {
				rDay = 31
			}
		}
		curStart := monthlyBeijingBoundaryMs(t.Year(), t.Month(), rDay, hh, mm)
		if nowMs >= curStart {
			return curStart, monthlyBeijingBoundaryMs(t.Year(), t.Month()+1, rDay, hh, mm)
		}
		return monthlyBeijingBoundaryMs(t.Year(), t.Month()-1, rDay, hh, mm), curStart

	case "weekly":
		dow := (int(t.Weekday()) + 6) % 7 // Mon=0..Sun=6
		curStart := time.Date(t.Year(), t.Month(), t.Day()-dow, hh, mm, 0, 0, beijingLoc).UnixMilli()
		const weekMs = int64(7 * 86400_000)
		if nowMs >= curStart {
			return curStart, curStart + weekMs
		}
		return curStart - weekMs, curStart

	default: // custom_days
		days := p.CycleDays
		if days < 1 {
			days = 30
		} else if days > 365 {
			days = 365
		}
		periodMs := int64(days) * 86400_000
		var anchorStart int64
		if parsed, err := time.ParseInLocation("2006-01-02", strings.TrimSpace(p.AnchorDate), beijingLoc); err == nil {
			anchorStart = time.Date(parsed.Year(), parsed.Month(), parsed.Day(), hh, mm, 0, 0, beijingLoc).UnixMilli()
		} else {
			anchorStart = time.Date(t.Year(), t.Month(), t.Day(), hh, mm, 0, 0, beijingLoc).UnixMilli()
		}
		diff := nowMs - anchorStart
		idx := diff / periodMs
		if diff < 0 && diff%periodMs != 0 {
			idx--
		}
		start := anchorStart + idx*periodMs
		return start, start + periodMs
	}
}

func normalizeTrafficPausePolicy(raw *NodeTrafficPausePolicy, nowMs int64) *NodeTrafficPausePolicy {
	if raw == nil {
		return nil
	}
	cp := *raw
	switch cp.CycleType {
	case "monthly_day", "weekly", "custom_days":
	default:
		cp.CycleType = "natural_month"
	}
	switch cp.CountMode {
	case "up", "down":
	default:
		cp.CountMode = "both"
	}
	if cp.ResetDay < 1 || cp.ResetDay > 31 {
		cp.ResetDay = 1
	}
	if cp.CycleDays < 1 || cp.CycleDays > 365 {
		cp.CycleDays = 30
	}
	if cp.ResetHour < 0 || cp.ResetHour > 23 {
		cp.ResetHour = 6
	}
	if cp.ResetMinute < 0 || cp.ResetMinute > 59 {
		cp.ResetMinute = 0
	}
	if _, err := time.ParseInLocation("2006-01-02", strings.TrimSpace(cp.AnchorDate), beijingLoc); err != nil {
		cp.AnchorDate = formatBeijingDateYMD(nowMs)
	} else {
		cp.AnchorDate = strings.TrimSpace(cp.AnchorDate)
	}
	if math.IsNaN(cp.LimitGB) || math.IsInf(cp.LimitGB, 0) || cp.LimitGB <= 0 {
		cp.LimitGB = 1000
	} else {
		cp.LimitGB = math.Round(cp.LimitGB*10) / 10
	}
	if math.IsNaN(cp.UsedOffsetGB) || math.IsInf(cp.UsedOffsetGB, 0) || cp.UsedOffsetGB < 0 {
		cp.UsedOffsetGB = 0
	} else {
		cp.UsedOffsetGB = math.Round(cp.UsedOffsetGB*100) / 100
	}
	if cp.UsedUpBytes < 0 {
		cp.UsedUpBytes = 0
	}
	if cp.UsedDownBytes < 0 {
		cp.UsedDownBytes = 0
	}
	if cp.LastSampleUpBytes < 0 {
		cp.LastSampleUpBytes = 0
	}
	if cp.LastSampleDownBytes < 0 {
		cp.LastSampleDownBytes = 0
	}
	if cp.LastSampleUptime < 0 {
		cp.LastSampleUptime = 0
	}
	if cp.CycleStartMs <= 0 || cp.CycleEndMs <= cp.CycleStartMs {
		cp.CycleStartMs, cp.CycleEndMs = computeTrafficCycleWindow(&cp, nowMs)
	}
	return &cp
}

func policyUsedBytes(p *NodeTrafficPausePolicy) int64 {
	var tracked int64
	switch p.CountMode {
	case "up":
		tracked = p.UsedUpBytes
	case "down":
		tracked = p.UsedDownBytes
	default:
		tracked = p.UsedUpBytes + p.UsedDownBytes
	}
	offset := int64(math.Round(p.UsedOffsetGB * float64(bytesPerGB)))
	if offset < 0 {
		offset = 0
	}
	return tracked + offset
}

func policyLimitBytes(p *NodeTrafficPausePolicy) int64 {
	v := int64(math.Round(p.LimitGB * float64(bytesPerGB)))
	if v < 1 {
		return 1
	}
	return v
}

func rolloverPolicyIfNeeded(p *NodeTrafficPausePolicy, nowMs int64, snap *NodeSystemInfo) bool {
	if p.CycleStartMs > 0 && p.CycleEndMs > p.CycleStartMs && nowMs < p.CycleEndMs {
		return false
	}
	p.CycleStartMs, p.CycleEndMs = computeTrafficCycleWindow(p, nowMs)
	p.UsedUpBytes = 0
	p.UsedDownBytes = 0
	p.UsedOffsetGB = 0
	p.TriggeredCycleStartMs = 0
	p.BypassCycleStartMs = 0
	if snap != nil {
		p.LastSampleUpBytes = maxInt64(0, snap.rawUpload())
		p.LastSampleDownBytes = maxInt64(0, snap.rawDownload())
		p.LastSampleUptime = maxInt64(0, snap.Uptime)
	} else {
		p.LastSampleUpBytes = 0
		p.LastSampleDownBytes = 0
		p.LastSampleUptime = 0
	}
	p.UpdatedAt = nowMs
	return true
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func ensureTrafficPauseLoadedLocked() {
	if trafficPauseLoaded || db == nil {
		return
	}
	trafficPauseLoaded = true
	trafficPauseCache = map[int64]*NodeTrafficPausePolicy{}
	raw := strings.TrimSpace(getSetting(nodeTrafficPauseMapKey))
	if raw == "" {
		return
	}
	var obj map[string]*NodeTrafficPausePolicy
	if err := json.Unmarshal([]byte(raw), &obj); err != nil {
		return
	}
	now := nowMs()
	for k, v := range obj {
		id, err := strconv.ParseInt(k, 10, 64)
		if err != nil || id <= 0 || v == nil {
			continue
		}
		if norm := normalizeTrafficPausePolicy(v, now); norm != nil {
			trafficPauseCache[id] = norm
		}
	}
}

func persistTrafficPauseLocked() {
	if db == nil {
		return
	}
	clean := make(map[string]*NodeTrafficPausePolicy, len(trafficPauseCache))
	for id, p := range trafficPauseCache {
		if id > 0 && p != nil {
			clean[strconv.FormatInt(id, 10)] = p
		}
	}
	if b, err := json.Marshal(clean); err == nil {
		setSetting(nodeTrafficPauseMapKey, string(b))
	}
	trafficPauseDirty = false
	lastTrafficSaveMs = nowMs()
}

func flushTrafficPauseCache() {
	trafficPauseMu.Lock()
	if trafficPauseDirty {
		persistTrafficPauseLocked()
	}
	trafficPauseMu.Unlock()
}

func activeTrafficPauseNodeSet() map[int64]bool {
	trafficPauseMu.Lock()
	ensureTrafficPauseLoadedLocked()
	out := map[int64]bool{}
	for id, p := range trafficPauseCache {
		if p != nil && p.Enabled {
			out[id] = true
		}
	}
	trafficPauseMu.Unlock()
	return out
}

func buildTrafficPauseView(p *NodeTrafficPausePolicy, nowMs int64) *NodeTrafficPauseView {
	if p == nil {
		return nil
	}
	cp := *p
	if cp.Enabled {
		rolloverPolicyIfNeeded(&cp, nowMs, nil)
	}
	return &NodeTrafficPauseView{
		NodeTrafficPausePolicy: cp,
		UsedBytes:              policyUsedBytes(&cp),
		LimitBytes:             policyLimitBytes(&cp),
		Triggered:              cp.Enabled && cp.CycleStartMs > 0 && cp.TriggeredCycleStartMs == cp.CycleStartMs,
		Bypassed:               cp.Enabled && cp.CycleStartMs > 0 && cp.BypassCycleStartMs == cp.CycleStartMs,
	}
}

func snapshotTrafficPauseViews(nowMs int64) map[int64]*NodeTrafficPauseView {
	trafficPauseMu.Lock()
	ensureTrafficPauseLoadedLocked()
	out := make(map[int64]*NodeTrafficPauseView, len(trafficPauseCache))
	for id, p := range trafficPauseCache {
		out[id] = buildTrafficPauseView(p, nowMs)
	}
	trafficPauseMu.Unlock()
	return out
}

func computePauseReason(paused bool, pausedUntil *int64, tp *NodeTrafficPauseView) string {
	if !paused {
		return ""
	}
	if tp != nil && tp.Triggered {
		return "traffic"
	}
	if pausedUntil != nil && *pausedUntil == 0 {
		return "permanent"
	}
	return "timed"
}

func deleteNodeTrafficPause(nodeID int64) {
	trafficPauseMu.Lock()
	ensureTrafficPauseLoadedLocked()
	if _, ok := trafficPauseCache[nodeID]; ok {
		delete(trafficPauseCache, nodeID)
		persistTrafficPauseLocked()
	}
	trafficPauseMu.Unlock()
}

func markNodeTrafficPauseBypassOnResume(nodeID int64) {
	trafficPauseMu.Lock()
	ensureTrafficPauseLoadedLocked()
	p := trafficPauseCache[nodeID]
	if p != nil && p.Enabled {
		now := nowMs()
		rolloverPolicyIfNeeded(p, now, nil)
		if p.CycleStartMs > 0 && p.TriggeredCycleStartMs == p.CycleStartMs {
			p.BypassCycleStartMs = p.CycleStartMs
			p.TriggeredCycleStartMs = 0
			p.UpdatedAt = now
			persistTrafficPauseLocked()
		}
	}
	trafficPauseMu.Unlock()
}

func rolloverTrafficPauseCycles() int {
	telemetry := hub.getTelemetryMap()
	now := nowMs()
	trafficPauseMu.Lock()
	ensureTrafficPauseLoadedLocked()
	rolled := 0
	for id, p := range trafficPauseCache {
		if p == nil || !p.Enabled {
			continue
		}
		if rolloverPolicyIfNeeded(p, now, telemetry[id]) {
			rolled++
		}
	}
	if rolled > 0 {
		persistTrafficPauseLocked()
	}
	trafficPauseMu.Unlock()
	return rolled
}

func processNodeTrafficPauseSample(nodeID int64, snap *NodeSystemInfo) {
	if snap == nil {
		return
	}
	now := nowMs()
	var shouldAutoPause bool
	var resumeAt int64

	trafficPauseMu.Lock()
	ensureTrafficPauseLoadedLocked()
	p := trafficPauseCache[nodeID]
	if p == nil || !p.Enabled {
		trafficPauseMu.Unlock()
		return
	}

	curUp := maxInt64(0, snap.rawUpload())
	curDown := maxInt64(0, snap.rawDownload())
	curUptime := maxInt64(0, snap.Uptime)

	rolledOver := rolloverPolicyIfNeeded(p, now, snap)
	changed := rolledOver
	if !rolledOver {
		noBaseline := p.LastSampleUptime <= 0 && p.LastSampleUpBytes == 0 && p.LastSampleDownBytes == 0
		if noBaseline {
			p.LastSampleUpBytes = curUp
			p.LastSampleDownBytes = curDown
			p.LastSampleUptime = curUptime
			p.UpdatedAt = now
			changed = true
		} else {
			rebooted := curUptime > 0 && p.LastSampleUptime > 0 && curUptime < p.LastSampleUptime
			deltaUp := curUp - p.LastSampleUpBytes
			if rebooted || curUp < p.LastSampleUpBytes {
				deltaUp = curUp
			}
			deltaDown := curDown - p.LastSampleDownBytes
			if rebooted || curDown < p.LastSampleDownBytes {
				deltaDown = curDown
			}
			if deltaUp > 0 || deltaDown > 0 || curUp != p.LastSampleUpBytes || curDown != p.LastSampleDownBytes || curUptime != p.LastSampleUptime {
				p.UsedUpBytes += deltaUp
				p.UsedDownBytes += deltaDown
				p.LastSampleUpBytes = curUp
				p.LastSampleDownBytes = curDown
				p.LastSampleUptime = curUptime
				p.UpdatedAt = now
				changed = true
			}
		}
	}

	exceeded := policyUsedBytes(p) >= policyLimitBytes(p)
	bypassed := p.CycleStartMs > 0 && p.BypassCycleStartMs == p.CycleStartMs
	alreadyTriggered := p.CycleStartMs > 0 && p.TriggeredCycleStartMs == p.CycleStartMs
	if exceeded && !bypassed && !alreadyTriggered {
		p.TriggeredCycleStartMs = p.CycleStartMs
		p.UpdatedAt = now
		shouldAutoPause = true
		resumeAt = p.CycleEndMs
		persistTrafficPauseLocked()
	} else if rolledOver {
		persistTrafficPauseLocked()
	} else if changed {
		trafficPauseDirty = true
		if now-lastTrafficSaveMs >= 60_000 {
			persistTrafficPauseLocked()
		}
	}
	trafficPauseMu.Unlock()

	if shouldAutoPause {
		autoPauseNodeByTraffic(nodeID, resumeAt)
	}
}

func autoPauseNodeByTraffic(nodeID, resumeAt int64) {
	forwardMu.Lock()
	reconcileMu.Lock()
	if getNode(nodeID) == nil {
		reconcileMu.Unlock()
		forwardMu.Unlock()
		return
	}
	pausedMap := loadNodePauseMap()
	if cur, exists := pausedMap[nodeID]; exists && (cur == 0 || cur >= resumeAt) {
		reconcileMu.Unlock()
		forwardMu.Unlock()
		return
	}
	var otherNodes []int64
	for _, rid := range relatedNodeIDs(nodeID) {
		if rid != nodeID {
			otherNodes = append(otherNodes, rid)
		}
	}
	before := desiredStates(otherNodes)
	pausedMap[nodeID] = resumeAt
	saveNodePauseMap(pausedMap)
	errs := pushChanges(before, desiredStates(otherNodes))
	reconcileMu.Unlock()
	forwardMu.Unlock()

	go dnsEngine.checkHealthAndFailover(nodeID)
	if len(errs) > 0 {
		log.Printf("节点 %d 达到周期流量上限自动暂停，但部分关联节点同步失败: %s", nodeID, strings.Join(errs, "；"))
	} else {
		log.Printf("节点 %d 达到周期流量上限已自动暂停，将于 %s（北京时间）自动恢复", nodeID, time.UnixMilli(resumeAt).In(beijingLoc).Format("2006-01-02 15:04"))
	}
}

func nodeTrafficPauseSave(c *Ctx) any {
	var d struct {
		ID           Num  `json:"id"`
		Enabled      bool `json:"enabled"`
		CycleType    Str  `json:"cycleType"`
		ResetDay     Num  `json:"resetDay"`
		CycleDays    Num  `json:"cycleDays"`
		AnchorDate   Str  `json:"anchorDate"`
		ResetHour    Num  `json:"resetHour"`
		ResetMinute  Num  `json:"resetMinute"`
		CountMode    Str  `json:"countMode"`
		LimitGB      Num  `json:"limitGb"`
		UsedOffsetGB Num  `json:"usedOffsetGb"`
		ResetCounter bool `json:"resetCounter"`
	}
	c.bind(&d)
	notNull(d.ID, "节点ID不能为空")
	id := d.ID.Int()

	cycleType := strings.TrimSpace(d.CycleType.V)
	switch cycleType {
	case "monthly_day", "weekly", "custom_days":
	default:
		cycleType = "natural_month"
	}
	countMode := strings.TrimSpace(d.CountMode.V)
	switch countMode {
	case "up", "down":
	default:
		countMode = "both"
	}

	resetDay := 1
	if d.ResetDay.Valid {
		resetDay = int(d.ResetDay.Int())
	}
	if cycleType == "monthly_day" && (resetDay < 1 || resetDay > 31) {
		return fail("每月重置日必须在 1–31 号之间")
	}
	cycleDays := 30
	if d.CycleDays.Valid {
		cycleDays = int(d.CycleDays.Int())
	}
	if cycleType == "custom_days" && (cycleDays < 1 || cycleDays > 365) {
		return fail("自定义周期天数必须在 1–365 天之间")
	}
	resetHour := 6
	if d.ResetHour.Valid {
		resetHour = int(d.ResetHour.Int())
	}
	if resetHour < 0 || resetHour > 23 {
		return fail("重置小时必须在 0–23 之间（北京时间）")
	}
	resetMinute := 0
	if d.ResetMinute.Valid {
		resetMinute = int(d.ResetMinute.Int())
	}
	if resetMinute < 0 || resetMinute > 59 {
		return fail("重置分钟必须在 0–59 之间（北京时间）")
	}

	now := nowMs()
	anchorDate := strings.TrimSpace(d.AnchorDate.V)
	if _, err := time.ParseInLocation("2006-01-02", anchorDate, beijingLoc); err != nil {
		anchorDate = formatBeijingDateYMD(now)
	}

	limitGB := 1000.0
	if d.LimitGB.Valid {
		limitGB = math.Round(d.LimitGB.V*10) / 10
	}
	if d.Enabled && (math.IsNaN(limitGB) || math.IsInf(limitGB, 0) || limitGB < 1 || limitGB > 1_000_000) {
		return fail("周期流量上限必须在 1–1000000 GB 之间")
	}
	offsetGB := 0.0
	if d.UsedOffsetGB.Valid && d.UsedOffsetGB.V > 0 {
		offsetGB = math.Round(d.UsedOffsetGB.V*100) / 100
	}
	if d.Enabled && (math.IsNaN(offsetGB) || math.IsInf(offsetGB, 0) || offsetGB > 1_000_000) {
		return fail("已用流量校准偏移不能超过 1000000 GB")
	}

	forwardMu.Lock()
	defer forwardMu.Unlock()
	reconcileMu.Lock()
	defer reconcileMu.Unlock()

	if getNode(id) == nil {
		return fail("节点不存在")
	}

	curNow := nowMs()
	snap := hub.getTelemetryMap()[id]
	pausedMap := loadNodePauseMap()

	trafficPauseMu.Lock()
	ensureTrafficPauseLoadedLocked()
	existing := trafficPauseCache[id]

	wasTrafficPaused := existing != nil && existing.Enabled && existing.CycleStartMs > 0 &&
		existing.TriggeredCycleStartMs == existing.CycleStartMs && pausedMap[id] >= 0
	if _, hasPause := pausedMap[id]; !hasPause {
		wasTrafficPaused = false
	}

	if cycleType == "natural_month" {
		resetDay = 1
	}
	next := &NodeTrafficPausePolicy{
		Enabled:      d.Enabled,
		CycleType:    cycleType,
		ResetDay:     resetDay,
		CycleDays:    cycleDays,
		AnchorDate:   anchorDate,
		ResetHour:    resetHour,
		ResetMinute:  resetMinute,
		CountMode:    countMode,
		LimitGB:      math.Max(1, limitGB),
		UsedOffsetGB: offsetGB,
		UpdatedAt:    curNow,
	}
	next.CycleStartMs, next.CycleEndMs = computeTrafficCycleWindow(next, curNow)

	// 若旧规则仍在有效周期内且未主动点“清零”，修改限额、账单日、周期类型或重置时刻后一律保留并合并历史已用流量
	existingActiveCycle := existing != nil && (existing.CycleEndMs <= 0 || curNow < existing.CycleEndMs)
	keepCounters := !d.ResetCounter && existingActiveCycle
	keepSampleBaseline := keepCounters && existing.Enabled
	if keepCounters {
		next.UsedUpBytes = existing.UsedUpBytes
		next.UsedDownBytes = existing.UsedDownBytes
	}
	if keepSampleBaseline {
		next.LastSampleUpBytes = existing.LastSampleUpBytes
		next.LastSampleDownBytes = existing.LastSampleDownBytes
		next.LastSampleUptime = existing.LastSampleUptime
	} else if snap != nil {
		next.LastSampleUpBytes = maxInt64(0, snap.rawUpload())
		next.LastSampleDownBytes = maxInt64(0, snap.rawDownload())
		next.LastSampleUptime = maxInt64(0, snap.Uptime)
	}

	var otherNodes []int64
	for _, rid := range relatedNodeIDs(id) {
		if rid != id {
			otherNodes = append(otherNodes, rid)
		}
	}

	var syncErrs []string
	pauseChanged := false
	if !d.Enabled {
		trafficPauseCache[id] = next
		persistTrafficPauseLocked()
		trafficPauseMu.Unlock()
		if wasTrafficPaused {
			before := desiredStates(otherNodes)
			delete(pausedMap, id)
			saveNodePauseMap(pausedMap)
			syncErrs = pushChanges(before, desiredStates(otherNodes))
			pauseChanged = true
		}
	} else {
		exceeded := policyUsedBytes(next) >= policyLimitBytes(next)
		if exceeded {
			next.TriggeredCycleStartMs = next.CycleStartMs
		}
		trafficPauseCache[id] = next
		persistTrafficPauseLocked()
		trafficPauseMu.Unlock()

		if exceeded {
			if cur, exists := pausedMap[id]; !exists || (cur != 0 && cur != next.CycleEndMs) {
				before := desiredStates(otherNodes)
				pausedMap[id] = next.CycleEndMs
				saveNodePauseMap(pausedMap)
				syncErrs = pushChanges(before, desiredStates(otherNodes))
				pauseChanged = true
			}
		} else if wasTrafficPaused {
			before := desiredStates(otherNodes)
			delete(pausedMap, id)
			saveNodePauseMap(pausedMap)
			syncErrs = pushChanges(before, desiredStates(otherNodes))
			pauseChanged = true
		}
	}

	go hub.syncAllNodeReportIntervals(loadFlowReportPolicy())
	if pauseChanged {
		go dnsEngine.checkHealthAndFailover(id)
	}
	if len(syncErrs) > 0 {
		return fail(fmt.Sprintf("流量暂停规则已保存，但部分关联节点路由同步失败（重连后自动生效）：%s", strings.Join(syncErrs, "；")))
	}
	finalPaused := isNodePaused(pausedMap, id, curNow)
	finalUntil := nodePausedUntil(pausedMap, id, curNow)
	view := buildTrafficPauseView(next, curNow)
	return ok(map[string]any{
		"id":           id,
		"paused":       finalPaused,
		"pausedUntil":  finalUntil,
		"pauseReason":  computePauseReason(finalPaused, finalUntil, view),
		"trafficPause": view,
	})
}

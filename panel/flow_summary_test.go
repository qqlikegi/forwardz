package main

import (
	"path/filepath"
	"testing"
	"time"
)

func TestComputeUserFlowSummary(t *testing.T) {
	dir := t.TempDir()
	if err := openDB(filepath.Join(dir, "flow.db")); err != nil {
		t.Fatal(err)
	}
	defer closeDB()

	loc := time.FixedZone("CST", 8*3600)

	// 1. 周六 2026-12-19 10:30（同月不同周）
	satNow := time.Date(2026, 12, 19, 10, 30, 0, 0, loc)
	satStart := time.Date(2026, 12, 19, 0, 0, 0, 0, loc).UnixMilli()

	// 25 小时前（昨日 09:30 前）不计入最近 24 小时；00:00:05 属于昨日但仍在 24 小时内；09:00 计入今日与 24 小时
	mustExec("INSERT INTO statistics_flow (user_id, flow, total_flow, time, created_time) VALUES (7, 777, 4001, '09:00', ?)", satNow.Add(-25*time.Hour).UnixMilli())
	mustExec("INSERT INTO statistics_flow (user_id, flow, total_flow, time, created_time) VALUES (7, 999, 5000, '00:00', ?)", satStart+5000)
	mustExec("INSERT INTO statistics_flow (user_id, flow, total_flow, time, created_time) VALUES (7, 300, 5300, '09:00', ?)", satStart+9*3600*1000)
	mustExec("INSERT INTO user_flow_daily (user_id, day, flow) VALUES (7, '2026-12-05', 2000)")
	mustExec("INSERT INTO user_flow_daily (user_id, day, flow) VALUES (7, '2026-12-14', 1000)")
	mustExec("INSERT INTO user_flow_daily (user_id, day, flow) VALUES (7, '2026-12-18', 500)")
	mustExec("INSERT INTO user_flow_daily (user_id, day, flow) VALUES (7, '2026-12-19', 300)")

	u := &User{
		ID:          7,
		InFlow:      3000,
		OutFlow:     2450, // total=5450 => pending=150
		CreatedTime: satStart - 10*86400*1000,
	}
	today, last24h, week, month := computeUserFlowSummary(u, satNow)
	if today != 450 || last24h != 1449 || week != 1950 || month != 3950 {
		t.Fatalf("周六统计异常: got today=%d last24h=%d week=%d month=%d, want 450/1449/1950/3950", today, last24h, week, month)
	}

	// 重置流量后新增 80：pending=80，已入账不丢失
	uReset := &User{ID: 7, InFlow: 50, OutFlow: 30, CreatedTime: u.CreatedTime}
	today, last24h, week, month = computeUserFlowSummary(uReset, satNow)
	if today != 380 || last24h != 1379 || week != 1880 || month != 3880 {
		t.Fatalf("重置后统计异常: got today=%d last24h=%d week=%d month=%d, want 380/1379/1880/3880", today, last24h, week, month)
	}

	// 2. 跨年跨月周五 2027-01-01 10:30（本周含 12-28..31，本月仅含 01-01）
	jan1Now := time.Date(2027, 1, 1, 10, 30, 0, 0, loc)
	jan1Start := time.Date(2027, 1, 1, 0, 0, 0, 0, loc).UnixMilli()
	mustExec("INSERT INTO statistics_flow (user_id, flow, total_flow, time, created_time) VALUES (8, 100, 100, '01:00', ?)", jan1Start+3600*1000)
	mustExec("INSERT INTO user_flow_daily (user_id, day, flow) VALUES (8, '2026-12-27', 5000)")
	mustExec("INSERT INTO user_flow_daily (user_id, day, flow) VALUES (8, '2026-12-28', 700)")
	mustExec("INSERT INTO user_flow_daily (user_id, day, flow) VALUES (8, '2026-12-31', 800)")
	uCross := &User{ID: 8, InFlow: 120, OutFlow: 30, CreatedTime: jan1Start - 30*86400*1000}
	today, last24h, week, month = computeUserFlowSummary(uCross, jan1Now)
	if today != 150 || last24h != 150 || week != 1650 || month != 150 {
		t.Fatalf("跨年统计异常: got today=%d last24h=%d week=%d month=%d, want 150/150/1650/150", today, last24h, week, month)
	}

	// 3. 今日新建用户尚无整点快照：实时显示已用流量
	uNew := &User{ID: 9, InFlow: 100, OutFlow: 200, CreatedTime: satStart + 600*1000}
	today, last24h, week, month = computeUserFlowSummary(uNew, satNow)
	if today != 300 || last24h != 300 || week != 300 || month != 300 {
		t.Fatalf("新用户首小时统计异常: got today=%d last24h=%d week=%d month=%d, want 300/300/300/300", today, last24h, week, month)
	}
}

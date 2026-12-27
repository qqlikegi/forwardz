package main

import (
	"reflect"
	"testing"
	"time"
)

func TestSpeedToLimitRateAndLimiterData(t *testing.T) {
	if got := speedToMBps(100); got != "12.5" {
		t.Fatalf("speedToMBps(100) = %q, want 12.5", got)
	}
	for _, tc := range []struct {
		mbps int64
		want string
	}{
		{0, "125000B"},
		{1, "125000B"},
		{10, "1250000B"},
		{80, "10000000B"},
		{100, "12500000B"},
		{1000, "125000000B"},
	} {
		if got := speedToLimitRate(tc.mbps); got != tc.want {
			t.Errorf("speedToLimitRate(%d) = %q, want %q", tc.mbps, got, tc.want)
		}
	}

	got := limiterData("u_7_t_3", speedToLimitRate(100))
	if got["name"] != "u_7_t_3" {
		t.Fatalf("limiterData name = %v, want u_7_t_3", got["name"])
	}
	wantLimits := []string{"$ 12500000B 12500000B"}
	if !reflect.DeepEqual(got["limits"], wantLimits) {
		t.Fatalf("limiterData limits = %#v, want %#v", got["limits"], wantLimits)
	}
}

func TestResolveEffectiveSpeedLimit(t *testing.T) {
	now := int64(1_800_000_000_000)
	admin := &User{ID: 1, RoleID: 0, SpeedLimit: 50}
	uGlobal := &User{ID: 2, RoleID: 1, SpeedLimit: 50}
	uFree := &User{ID: 3, RoleID: 1, SpeedLimit: 0}

	rules := []*TunnelSpeedRule{
		{ID: 1, TunnelID: 10, UserID: 1, Speed: 80, ExpireTime: 0},
		{ID: 2, TunnelID: 10, UserID: 2, Speed: 80, ExpireTime: 0},         // 高于全局 50 -> 受全局上限封顶
		{ID: 3, TunnelID: 11, UserID: 2, Speed: 30, ExpireTime: now + 60000}, // 低于全局 50 -> 取隧道 30
		{ID: 4, TunnelID: 12, UserID: 3, Speed: 40, ExpireTime: now - 1000},  // 已过期
	}

	// 管理员无隧道规则时不受全局上限影响（默认不限）
	if eff := resolveEffectiveSpeedLimit(1, admin, 99, rules, now); eff != nil {
		t.Fatalf("admin without rule = %+v, want nil", eff)
	}
	// 管理员在隧道 10 设置 80 Mbps
	if eff := resolveEffectiveSpeedLimit(1, admin, 10, rules, now); eff == nil || eff.SpeedMbps != 80 || eff.LimiterName != "u_1_t_10" {
		t.Fatalf("admin on tunnel 10 = %+v, want 80/u_1_t_10", eff)
	}
	// 普通用户隧道限速 80 > 全局上限 50 -> 实际 50 (u_2)
	if eff := resolveEffectiveSpeedLimit(2, uGlobal, 10, rules, now); eff == nil || eff.SpeedMbps != 50 || eff.LimiterName != "u_2" || eff.Source != "user" {
		t.Fatalf("uGlobal on tunnel 10 = %+v, want 50/u_2", eff)
	}
	// 普通用户隧道限速 30 < 全局上限 50 -> 实际 30 (u_2_t_11)
	if eff := resolveEffectiveSpeedLimit(2, uGlobal, 11, rules, now); eff == nil || eff.SpeedMbps != 30 || eff.LimiterName != "u_2_t_11" || eff.Source != "tunnel" {
		t.Fatalf("uGlobal on tunnel 11 = %+v, want 30/u_2_t_11", eff)
	}
	// 普通用户已到期规则在 now 时生效为 nil，但在 nowMs=0（before 快照）时仍计入
	if eff := resolveEffectiveSpeedLimit(3, uFree, 12, rules, now); eff != nil {
		t.Fatalf("expired rule at now = %+v, want nil", eff)
	}
	if eff := resolveEffectiveSpeedLimit(3, uFree, 12, rules, 0); eff == nil || eff.SpeedMbps != 40 || eff.LimiterName != "u_3_t_12" {
		t.Fatalf("expired rule with nowMs=0 = %+v, want 40/u_3_t_12", eff)
	}
}

func TestComputeTrafficCycleWindowBeijing(t *testing.T) {
	bj := func(y int, m time.Month, d, hh, mm int) int64 {
		return time.Date(y, m, d, hh, mm, 0, 0, beijingLoc).UnixMilli()
	}

	// 自然月：每月 1 日 06:00（北京时间）重置
	nat := &NodeTrafficPausePolicy{CycleType: "natural_month", ResetHour: 6, ResetMinute: 0}
	s1, e1 := computeTrafficCycleWindow(nat, bj(2026, 12, 24, 15, 0))
	if s1 != bj(2026, 12, 1, 6, 0) || e1 != bj(2027, 1, 1, 6, 0) {
		t.Fatalf("natural_month mid-Dec = [%v, %v)", s1, e1)
	}
	// 1 月 1 日 05:59 尚未跨过 06:00 重置点，仍属于 12 月周期
	s2, e2 := computeTrafficCycleWindow(nat, bj(2027, 1, 1, 5, 59))
	if s2 != bj(2026, 12, 1, 6, 0) || e2 != bj(2027, 1, 1, 6, 0) {
		t.Fatalf("natural_month before 06:00 = [%v, %v)", s2, e2)
	}
	// 1 月 1 日 06:00 整进入新周期
	s3, e3 := computeTrafficCycleWindow(nat, bj(2027, 1, 1, 6, 0))
	if s3 != bj(2027, 1, 1, 6, 0) || e3 != bj(2027, 2, 1, 6, 0) {
		t.Fatalf("natural_month at 06:00 = [%v, %v)", s3, e3)
	}

	// 每月指定日 31 号：1 月 31 日 -> 2 月 28 日（自动夹紧月末）
	mday := &NodeTrafficPausePolicy{CycleType: "monthly_day", ResetDay: 31, ResetHour: 6, ResetMinute: 0}
	s4, e4 := computeTrafficCycleWindow(mday, bj(2027, 1, 31, 6, 0))
	if s4 != bj(2027, 1, 31, 6, 0) || e4 != bj(2027, 2, 28, 6, 0) {
		t.Fatalf("monthly_day 31 clamp Feb = [%v, %v)", s4, e4)
	}
}

func TestAnyTLSChainAndServiceCommands(t *testing.T) {
	sec := "node-exit-secret-xyz"
	proto := "anytls"
	port := int64(8443)
	strategy := "round"
	nodes := map[int64]*Node{
		1: {ID: 1, ServerIP: "1.1.1.1", TCPListenAddr: "0.0.0.0"},
		2: {ID: 2, ServerIP: "2.2.2.2", TCPListenAddr: "0.0.0.0", Secret: &sec},
	}
	ct := &ChainTunnel{TunnelID: 7, ChainType: 3, NodeID: 2, Port: &port, Strategy: &strategy, Protocol: &proto}

	chain := chainData(1, []*ChainTunnel{ct}, nodes)
	hops := chain["hops"].([]any)
	hopNodes := hops[0].(map[string]any)["nodes"].([]any)
	dialer := hopNodes[0].(map[string]any)["dialer"].(map[string]any)
	dialerMeta := dialer["metadata"].(map[string]any)

	svc := chainServiceData(2, ct, nodes, 0)
	listener := svc["listener"].(map[string]any)
	listenerMeta := listener["metadata"].(map[string]any)

	if dialer["type"] != "anytls" || listener["type"] != "anytls" {
		t.Fatalf("unexpected types: dialer=%v listener=%v", dialer["type"], listener["type"])
	}
	if dialerMeta["handshakeTimeout"] != handshakeTimeout {
		t.Fatalf("missing handshakeTimeout: %#v", dialerMeta)
	}
	pwD, _ := dialerMeta["password"].(string)
	pwL, _ := listenerMeta["password"].(string)
	if len(pwD) != 32 || pwD != pwL || pwD == sec {
		t.Fatalf("invalid derived anytls password: dialer=%q listener=%q", pwD, pwL)
	}

	// 验证 serviceFP / chainFP 会检测 AnyTLS 密码变化，防止密钥漂移被对账漏掉
	svcAlt := chainServiceData(2, ct, map[int64]*Node{
		2: {ID: 2, ServerIP: "2.2.2.2", TCPListenAddr: "0.0.0.0", Secret: strPtrForTest("another-secret")},
	}, 0)
	if serviceFP(svc) == serviceFP(svcAlt) {
		t.Fatalf("serviceFP failed to detect AnyTLS password change")
	}
	chainAlt := chainData(1, []*ChainTunnel{ct}, map[int64]*Node{
		1: {ID: 1, ServerIP: "1.1.1.1", TCPListenAddr: "0.0.0.0"},
		2: {ID: 2, ServerIP: "2.2.2.2", TCPListenAddr: "0.0.0.0", Secret: strPtrForTest("another-secret")},
	})
	if chainFP(chain) == chainFP(chainAlt) {
		t.Fatalf("chainFP failed to detect AnyTLS password change")
	}

	if got := normalizeInIPList(" 1.1.1.1 \n 2.2.2.2 , 3.3.3.3 "); got != "1.1.1.1,2.2.2.2,3.3.3.3" {
		t.Fatalf("normalizeInIPList = %q", got)
	}
	if !isAgentVersionAtLeast("1.14", 1, 14) || !isAgentVersionAtLeast("v1.15-cf", 1, 14) || isAgentVersionAtLeast("1.13", 1, 14) {
		t.Fatalf("isAgentVersionAtLeast check failed")
	}
}

func TestRecordTelemetryFrameAccumulatesAcrossReboot(t *testing.T) {
	testHub := &Hub{
		nodes:            map[int64]*wsConn{},
		admins:           map[*wsConn]struct{}{},
		upgradeStates:    map[int64]*NodeUpgradeState{},
		telemetry:        map[int64]*NodeSystemInfo{},
		telemetryLoaded:  true,
		peerVerifyInUse:  map[int64]bool{},
		peerVerifyLastMs: map[int64]int64{},
	}
	const gb = int64(1024 * 1024 * 1024)
	s1 := testHub.recordTelemetryFrame(99, []byte(`{"uptime":10000,"bytes_transmitted":10737418240,"bytes_received":21474836480,"cpu_usage":10,"memory_usage":20}`))
	if s1 == nil || s1.UploadTraffic != 10*gb || s1.DownloadTraffic != 20*gb {
		t.Fatalf("frame 1 mismatch: %+v", s1)
	}
	s2 := testHub.recordTelemetryFrame(99, []byte(`{"uptime":10010,"bytes_transmitted":12884901888,"bytes_received":26843545600,"cpu_usage":12,"memory_usage":22}`))
	if s2 == nil || s2.UploadTraffic != 12*gb || s2.DownloadTraffic != 25*gb {
		t.Fatalf("frame 2 mismatch: %+v", s2)
	}
	// 模拟 VPS 意外断电重启：uptime 归小、内核网卡从 1GB/2GB 重新计数 -> 累计流量无缝接着累加，绝不归零
	s3 := testHub.recordTelemetryFrame(99, []byte(`{"uptime":15,"bytes_transmitted":1073741824,"bytes_received":2147483648,"cpu_usage":5,"memory_usage":15}`))
	if s3 == nil || s3.UploadTraffic != 13*gb || s3.DownloadTraffic != 27*gb || s3.rawUpload() != 1*gb || s3.rawDownload() != 2*gb {
		t.Fatalf("frame 3 post-reboot mismatch: %+v", s3)
	}
	s4 := testHub.recordTelemetryFrame(99, []byte(`{"uptime":25,"bytes_transmitted":3221225472,"bytes_received":5368709120,"cpu_usage":8,"memory_usage":18}`))
	if s4 == nil || s4.UploadTraffic != 15*gb || s4.DownloadTraffic != 30*gb {
		t.Fatalf("frame 4 post-reboot mismatch: %+v", s4)
	}
	if s4.UploadSpeed <= 0 || s4.DownloadSpeed <= 0 {
		t.Fatalf("expected positive post-reboot speed: %+v", s4)
	}
}

func strPtrForTest(s string) *string { return &s }

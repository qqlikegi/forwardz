package traffic

import (
	"context"
	"testing"
	"time"

	"github.com/alecthomas/units"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/limiter"
)

func TestParseRateBytes(t *testing.T) {
	// 验证面板下发的纯整数 B/s 格式可直接被底层旧版 alecthomas/units.ParseBase2Bytes 解析
	for _, tc := range []struct {
		raw  string
		want int
	}{
		{"125000B", 125_000},
		{"1250000B", 1_250_000},
		{"12500000B", 12_500_000},
		{"125000000B", 125_000_000},
	} {
		v, err := units.ParseBase2Bytes(tc.raw)
		if err != nil {
			t.Fatalf("units.ParseBase2Bytes(%q) failed: %v", tc.raw, err)
		}
		if int(v) != tc.want {
			t.Fatalf("units.ParseBase2Bytes(%q) = %d, want %d", tc.raw, int(v), tc.want)
		}
	}

	// 验证 parseRateBytes 同时兼容纯整数格式与历史小数格式（12.5MB / 10.0MB / 0.1MB）
	for _, tc := range []struct {
		raw  string
		want int
		ok   bool
	}{
		{"125000B", 125_000, true},
		{"12500000B", 12_500_000, true},
		{"1024KB", 1024 * 1024, true},
		{"10MB", 10 * 1024 * 1024, true},
		{"10MiB", 10 * 1024 * 1024, true},
		{"12.5MB", 13_107_200, true},
		{"10.0MB", 10_485_760, true},
		{"0.1MB", 104_858, true},
		{"1.5GB", 1_610_612_736, true},
		{"125.5KB", 128_512, true},
		{"", 0, false},
		{"0B", 0, false},
		{"-10MB", 0, false},
		{"abc", 0, false},
		{".MB", 0, false},
		{"12.5XYZ", 0, false},
	} {
		got, ok := parseRateBytes(tc.raw)
		if ok != tc.ok || got != tc.want {
			t.Errorf("parseRateBytes(%q) = (%d, %v), want (%d, %v)", tc.raw, got, ok, tc.want, tc.ok)
		}
	}
}

func TestTrafficLimiterServiceScope(t *testing.T) {
	ctx := context.Background()

	cases := []struct {
		rule string
		want int
	}{
		{"$ 12500000B 12500000B", 12_500_000},
		{"$ 12.5MB 12.5MB", 13_107_200},
		{"$ 10.0MB 10.0MB", 10_485_760},
	}
	for _, tc := range cases {
		tl := NewTrafficLimiter(LimitsOption(tc.rule))
		if closer, ok := tl.(interface{ Close() error }); ok {
			defer closer.Close()
		}
		in := tl.In(ctx, ServiceLimitKey, limiter.ScopeOption(limiter.ScopeService))
		out := tl.Out(ctx, ServiceLimitKey, limiter.ScopeOption(limiter.ScopeService))
		if in == nil || out == nil {
			t.Fatalf("rule %q produced nil limiter: in=%v out=%v", tc.rule, in, out)
		}
		if in.Limit() != tc.want || out.Limit() != tc.want {
			t.Fatalf("rule %q limit = (in=%d, out=%d), want %d", tc.rule, in.Limit(), out.Limit(), tc.want)
		}
	}
}

func TestLimiterThrottlesActualRate(t *testing.T) {
	ctx := context.Background()
	// 200 KB/s，初始突发 minLimiterBurst=64KB；先消耗突发，再请求 40KB 应耗时约 200ms
	lim := NewLimiter(200_000)
	if got := lim.Wait(ctx, minLimiterBurst); got != minLimiterBurst {
		t.Fatalf("initial burst wait = %d, want %d", got, minLimiterBurst)
	}
	start := time.Now()
	if got := lim.Wait(ctx, 40_000); got != 40_000 {
		t.Fatalf("throttled wait = %d, want 40000", got)
	}
	elapsed := time.Since(start)
	if elapsed < 150*time.Millisecond {
		t.Fatalf("expected throttling >= 150ms, got %v", elapsed)
	}
}

package main

import (
	"reflect"
	"testing"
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

	got := limiterData(7, speedToLimitRate(100))
	if got["name"] != "7" {
		t.Fatalf("limiterData name = %v, want 7", got["name"])
	}
	wantLimits := []string{"$ 12500000B 12500000B"}
	if !reflect.DeepEqual(got["limits"], wantLimits) {
		t.Fatalf("limiterData limits = %#v, want %#v", got["limits"], wantLimits)
	}
}

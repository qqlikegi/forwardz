package limiter

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/qqlikegi/forwardz/agent/x/lib/core/limiter"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/limiter/traffic"
	xtraffic "github.com/qqlikegi/forwardz/agent/x/limiter/traffic"
)

type stubTrafficLimiter struct {
	mu  sync.RWMutex
	in  traffic.Limiter
	out traffic.Limiter
}

func (s *stubTrafficLimiter) set(in, out traffic.Limiter) {
	s.mu.Lock()
	s.in = in
	s.out = out
	s.mu.Unlock()
}

func (s *stubTrafficLimiter) In(_ context.Context, _ string, _ ...limiter.Option) traffic.Limiter {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.in
}

func (s *stubTrafficLimiter) Out(_ context.Context, _ string, _ ...limiter.Option) traffic.Limiter {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.out
}

func TestCachedTrafficLimiterLiveUpdateAndClear(t *testing.T) {
	ctx := context.Background()
	stub := &stubTrafficLimiter{
		in:  xtraffic.NewLimiter(1_000_000),
		out: xtraffic.NewLimiter(1_000_000),
	}
	cached := NewCachedTrafficLimiter(stub)

	if defaultRefreshInterval != time.Second {
		t.Fatalf("defaultRefreshInterval = %v, want 1s", defaultRefreshInterval)
	}

	in1 := cached.In(ctx, "$", limiter.ScopeOption(limiter.ScopeService))
	out1 := cached.Out(ctx, "$", limiter.ScopeOption(limiter.ScopeService))
	if in1 == nil || in1.Limit() != 1_000_000 || out1 == nil || out1.Limit() != 1_000_000 {
		t.Fatalf("initial limits = (%v, %v), want 1000000", in1, out1)
	}

	// 动态调整速率，1s 缓存过期后应自动切换为新速率
	stub.set(xtraffic.NewLimiter(500_000), xtraffic.NewLimiter(500_000))
	time.Sleep(1100 * time.Millisecond)

	in2 := cached.In(ctx, "$", limiter.ScopeOption(limiter.ScopeService))
	out2 := cached.Out(ctx, "$", limiter.ScopeOption(limiter.ScopeService))
	if in2 == nil || in2.Limit() != 500_000 || out2 == nil || out2.Limit() != 500_000 {
		t.Fatalf("updated limits = (%v, %v), want 500000", in2, out2)
	}

	// 删除/清空限速器后应恢复 nil（不限速），不得永久保留旧限速器
	stub.set(nil, nil)
	time.Sleep(1100 * time.Millisecond)

	in3 := cached.In(ctx, "$", limiter.ScopeOption(limiter.ScopeService))
	out3 := cached.Out(ctx, "$", limiter.ScopeOption(limiter.ScopeService))
	if in3 != nil || out3 != nil {
		t.Fatalf("cleared limits = (%v, %v), want (nil, nil)", in3, out3)
	}
}

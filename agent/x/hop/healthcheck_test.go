package hop

import (
	"context"
	"io"
	"net"
	"testing"
	"time"

	"github.com/qqlikegi/forwardz/agent/x/lib/core/chain"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/logger"
	xs "github.com/qqlikegi/forwardz/agent/x/selector"
)

func startTCPListener(t *testing.T, addr string) net.Listener {
	t.Helper()
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatalf("listen %s failed: %v", addr, err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	return ln
}

func waitUntil(t *testing.T, timeout time.Duration, cond func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func TestRoundRobinBackgroundHealthCheckAndRecovery(t *testing.T) {
	lnA := startTCPListener(t, "127.0.0.1:0")
	addrA := lnA.Addr().String()
	lnB := startTCPListener(t, "127.0.0.1:0")
	addrB := lnB.Addr().String()
	defer lnB.Close()

	nodeA := chain.NewNode("nodeA", addrA)
	nodeB := chain.NewNode("nodeB", addrB)

	// 刻意把 failTimeout 设成 300ms、后台探活间隔设成 60ms：
	// 若后台探活不持续刷新 failTime，等待 500ms 后业务 Select 会再次选到已关闭的 nodeA。
	sel := xs.NewSelector(
		xs.RoundRobinStrategy[*chain.Node](),
		xs.FailFilter[*chain.Node](1, 300*time.Millisecond),
		xs.BackupFilter[*chain.Node](),
	)
	h := NewHop(
		NameOption("test-rr"),
		NodeOption(nodeA, nodeB),
		SelectorOption(sel),
		HealthCheckIntervalOption(60*time.Millisecond),
		HealthCheckTimeoutOption(150*time.Millisecond),
		LoggerOption(logger.LoggerGroup()),
	)
	defer func() {
		if c, ok := h.(io.Closer); ok {
			_ = c.Close()
		}
	}()

	ctx := context.Background()
	// 1. 正常状态：严格 1:1 交替轮询
	seen := map[string]int{}
	for i := 0; i < 10; i++ {
		n := h.Select(ctx)
		if n == nil {
			t.Fatal("expected non-nil node")
		}
		seen[n.Name]++
	}
	if seen["nodeA"] != 5 || seen["nodeB"] != 5 {
		t.Fatalf("expected 5/5 round-robin split, got %v", seen)
	}

	// 2. 关闭 nodeA：后台探活应主动标记 nodeA 失败并持续保活隔离（超过 failTimeout 300ms 后仍不打到 nodeA）
	_ = lnA.Close()
	waitUntil(t, 2*time.Second, func() bool {
		return nodeA.Marker().Count() > 0
	}, "nodeA marked unhealthy by background health check")

	// 等待超过 failTimeout(300ms)，确认后台协程持续刷新 failTime，业务流量 100% 走 nodeB
	time.Sleep(450 * time.Millisecond)
	for i := 0; i < 30; i++ {
		n := h.Select(ctx)
		if n == nil || n.Name != "nodeB" {
			t.Fatalf("expected only healthy nodeB while nodeA is down, got %v", n)
		}
	}

	// 3. 在原端口重新拉起 nodeA：后台协程探活成功后应自动 Reset 并恢复 1:1 轮询
	lnA2 := startTCPListener(t, addrA)
	defer lnA2.Close()

	waitUntil(t, 2*time.Second, func() bool {
		return nodeA.Marker().Count() == 0
	}, "nodeA recovered by background health check")

	recovered := map[string]int{}
	for i := 0; i < 10; i++ {
		n := h.Select(ctx)
		if n == nil {
			t.Fatal("expected non-nil node after recovery")
		}
		recovered[n.Name]++
	}
	if recovered["nodeA"] != 5 || recovered["nodeB"] != 5 {
		t.Fatalf("expected 5/5 round-robin after recovery, got %v", recovered)
	}
}

func TestFIFOPrimaryBackupOrderAndFailover(t *testing.T) {
	ln1 := startTCPListener(t, "127.0.0.1:0")
	addr1 := ln1.Addr().String()
	ln2 := startTCPListener(t, "127.0.0.1:0")
	addr2 := ln2.Addr().String()
	defer ln2.Close()
	ln3 := startTCPListener(t, "127.0.0.1:0")
	addr3 := ln3.Addr().String()
	defer ln3.Close()

	primary := chain.NewNode("primary", addr1)
	backup1 := chain.NewNode("backup1", addr2)
	backup2 := chain.NewNode("backup2", addr3)

	sel := xs.NewSelector(
		xs.FIFOStrategy[*chain.Node](),
		xs.FailFilter[*chain.Node](1, 300*time.Millisecond),
		xs.BackupFilter[*chain.Node](),
	)
	h := NewHop(
		NameOption("test-fifo"),
		NodeOption(primary, backup1, backup2),
		SelectorOption(sel),
		HealthCheckIntervalOption(60*time.Millisecond),
		HealthCheckTimeoutOption(150*time.Millisecond),
		LoggerOption(logger.LoggerGroup()),
	)
	defer func() {
		if c, ok := h.(io.Closer); ok {
			_ = c.Close()
		}
	}()

	ctx := context.Background()
	// 1. 正常状态始终走 primary（同时验证 3 节点顺序稳定不乱序）
	for i := 0; i < 20; i++ {
		if n := h.Select(ctx); n == nil || n.Name != "primary" {
			t.Fatalf("expected primary, got %v", n)
		}
	}

	// 2. 主节点宕机 -> 后台探活隔离 -> 稳定走 backup1（超过 failTimeout 后不抖动回死主节点）
	_ = ln1.Close()
	waitUntil(t, 2*time.Second, func() bool {
		return primary.Marker().Count() > 0
	}, "primary marked unhealthy")
	time.Sleep(400 * time.Millisecond)
	for i := 0; i < 20; i++ {
		if n := h.Select(ctx); n == nil || n.Name != "backup1" {
			t.Fatalf("expected backup1 while primary down, got %v", n)
		}
	}

	// 3. 主节点恢复 -> 自动切回 primary
	ln1Back := startTCPListener(t, addr1)
	defer ln1Back.Close()
	waitUntil(t, 2*time.Second, func() bool {
		return primary.Marker().Count() == 0
	}, "primary recovered")
	for i := 0; i < 10; i++ {
		if n := h.Select(ctx); n == nil || n.Name != "primary" {
			t.Fatalf("expected primary after recovery, got %v", n)
		}
	}
}

func TestRandomStrategyAndAllFailedFallback(t *testing.T) {
	nodeA := chain.NewNode("nodeA", "127.0.0.1:1")
	nodeB := chain.NewNode("nodeB", "127.0.0.1:2")

	sel := xs.NewSelector(
		xs.RandomStrategy[*chain.Node](),
		xs.FailFilter[*chain.Node](1, 30*time.Second),
		xs.BackupFilter[*chain.Node](),
	)
	h := NewHop(
		NameOption("test-rand"),
		NodeOption(nodeA, nodeB),
		SelectorOption(sel),
		LoggerOption(logger.LoggerGroup()),
	)
	defer func() {
		if c, ok := h.(io.Closer); ok {
			_ = c.Close()
		}
	}()

	ctx := context.Background()
	seen := map[string]int{}
	for i := 0; i < 100; i++ {
		n := h.Select(ctx)
		if n == nil {
			t.Fatal("expected non-nil node")
		}
		seen[n.Name]++
	}
	if seen["nodeA"] == 0 || seen["nodeB"] == 0 {
		t.Fatalf("expected random strategy to hit both nodes, got %v", seen)
	}

	// 标记 nodeA 失败 -> 100% 走 nodeB
	nodeA.Marker().Mark()
	for i := 0; i < 30; i++ {
		if n := h.Select(ctx); n == nil || n.Name != "nodeB" {
			t.Fatalf("expected only nodeB when nodeA failed, got %v", n)
		}
	}

	// 全部标记失败 -> FailFilter 应回退返回原列表，绝不返回 nil 导致绕过隧道直连
	nodeB.Marker().Mark()
	for i := 0; i < 10; i++ {
		if n := h.Select(ctx); n == nil {
			t.Fatal("expected fallback non-nil node when all nodes are marked failed")
		}
	}
}

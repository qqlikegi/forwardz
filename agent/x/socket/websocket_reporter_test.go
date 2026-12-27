package socket

import (
	"net"
	"strings"
	"testing"
	"time"
)

func TestTcpPingHostSuccessAndErrorDetail(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen failed: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	go func() {
		for {
			c, aErr := ln.Accept()
			if aErr != nil {
				return
			}
			_ = c.Close()
		}
	}()

	avg, loss, err := tcpPingHost("127.0.0.1", port, 2, 500)
	if err != nil {
		t.Fatalf("expected open port ping to succeed, got err: %v", err)
	}
	if loss != 0 || avg < 0 {
		t.Fatalf("unexpected ping stats: avg=%v loss=%v", avg, loss)
	}

	_ = ln.Close()
	_, loss, err = tcpPingHost("127.0.0.1", port, 1, 300)
	if err == nil {
		t.Fatalf("expected closed port ping to fail")
	}
	if loss != 100.0 {
		t.Fatalf("expected 100%% loss, got %v", loss)
	}
	if !strings.Contains(err.Error(), "所有TCP连接尝试都失败 (") {
		t.Fatalf("expected underlying dial error in message, got: %v", err)
	}
}

func TestRouteCommandTcpPingIsNonBlocking(t *testing.T) {
	w := NewWebSocketReporter("ws://127.0.0.1:1", "secret")
	defer w.Stop()

	start := time.Now()
	// TEST-NET-1 (192.0.2.1) or local blackhole with 800ms timeout; routeCommand must return immediately
	w.routeCommand(CommandMessage{
		Type:      "TcpPing",
		RequestId: "req-nonblock",
		Data: map[string]interface{}{
			"ip":      "192.0.2.1",
			"port":    65001,
			"count":   1,
			"timeout": 800,
		},
	})
	elapsed := time.Since(start)
	if elapsed > 200*time.Millisecond {
		t.Fatalf("expected routeCommand(TcpPing) to return immediately without blocking, took %v", elapsed)
	}
}

func TestRouteCommandHealthPingIsImmediate(t *testing.T) {
	w := NewWebSocketReporter("ws://127.0.0.1:1", "secret")
	defer w.Stop()

	start := time.Now()
	w.routeCommand(CommandMessage{
		Type:      "HealthPing",
		RequestId: "req-health",
		Data:      map[string]interface{}{},
	})
	if time.Since(start) > 100*time.Millisecond {
		t.Fatalf("expected HealthPing to return immediately")
	}
}

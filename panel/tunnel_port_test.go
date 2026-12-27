package main

import (
	"testing"
)

func TestTunnelPort443EligibilityAndRandomReliableRange(t *testing.T) {
	if !isPort443Eligible("1000-65535", nil) {
		t.Fatalf("default 1000-65535 should be 443-eligible")
	}
	if !isPort443Eligible("443,10000-20000", nil) {
		t.Fatalf("explicit 443 should be 443-eligible")
	}
	if isPort443Eligible("20000-20050", nil) {
		t.Fatalf("narrow custom range 20000-20050 should not force 443")
	}
	if isPort443Eligible("1000-2000", nil) {
		t.Fatalf("narrow low range 1000-2000 should not force 443")
	}

	ports := parsePorts("1000-65535")
	used := map[int64]bool{}
	seen := map[int64]bool{}
	for i := 0; i < 30; i++ {
		p, ok := pickRandomReliablePort(ports, used, nil)
		if !ok {
			t.Fatalf("expected reliable port")
		}
		if p < reliableTunnelPortMin || p > reliableTunnelPortMax {
			t.Fatalf("picked port %d outside reliable tier [%d, %d]", p, reliableTunnelPortMin, reliableTunnelPortMax)
		}
		if avoidTunnelPorts[p] {
			t.Fatalf("picked avoided port %d", p)
		}
		seen[p] = true
	}
	if len(seen) < 5 {
		t.Fatalf("expected randomized ports rather than fixed/incremental port, got %d unique values", len(seen))
	}

	// 验证共享 443 出口服务命名和密码一致性
	p443 := int64(443)
	proto := "anytls"
	sec := "exit-secret-shared"
	ct1 := &ChainTunnel{TunnelID: 1, ChainType: 3, NodeID: 2, Port: &p443, Protocol: &proto}
	ct2 := &ChainTunnel{TunnelID: 2, ChainType: 3, NodeID: 2, Port: &p443, Protocol: &proto}
	if chainServiceName(ct1) != "shared_443_anytls_tls" || chainServiceName(ct2) != "shared_443_anytls_tls" {
		t.Fatalf("shared 443 exit service names mismatch: %q vs %q", chainServiceName(ct1), chainServiceName(ct2))
	}
	if anytlsPasswordForChain(ct1, sec) != anytlsPasswordForChain(ct2, sec) {
		t.Fatalf("shared 443 exits on same node must derive identical AnyTLS password")
	}
	if !panelServiceRe.MatchString("shared_443_anytls_tls") || !panelServiceRe.MatchString("shared_443_mtls_tls") {
		t.Fatalf("panelServiceRe must match shared_443_*_tls")
	}

	// 验证编辑历史低位端口（1000）切/用 TLS 族协议时自动升级，而高位端口保持稳定
	parsed := parsePorts("1000-65535")
	inRange := map[int64]bool{}
	for _, p := range parsed {
		inRange[p] = true
	}
	if shouldKeepExistingTunnelPort(1000, "tls", "anytls", "1000-65535", parsed, inRange, map[int64]bool{}, true) {
		t.Fatalf("legacy low port 1000 should upgrade to 443 on edit")
	}
	if !shouldKeepExistingTunnelPort(23456, "anytls", "anytls", "1000-65535", parsed, inRange, map[int64]bool{}, true) {
		t.Fatalf("existing reliable high port 23456 should remain stable on edit")
	}
	if !isBindConflictError("create service shared_443_anytls_tls failed: listen tcp 0.0.0.0:443: bind: address already in use") {
		t.Fatalf("expected bind conflict error detection")
	}
}

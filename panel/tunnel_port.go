package main

import (
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"strings"
)

const (
	reliableTunnelPortMin int64 = 10000
	reliableTunnelPortMax int64 = 32767
)

var avoidTunnelPorts = map[int64]bool{
	10086: true,
	11211: true,
	25565: true,
	27017: true,
	27018: true,
	27019: true,
}

func normalizeProtocol(proto string) string {
	return strings.ToLower(strings.TrimSpace(proto))
}

func isTLS443Protocol(proto string) bool {
	switch normalizeProtocol(proto) {
	case "anytls", "tls", "mtls", "wss", "mwss":
		return true
	default:
		return false
	}
}

func isSharedExit443(ct *ChainTunnel) bool {
	if ct == nil || ct.Port == nil {
		return false
	}
	return ct.ChainType == 3 && *ct.Port == 443 && isTLS443Protocol(strOr(ct.Protocol, ""))
}

func chainServiceName(ct *ChainTunnel) string {
	if isSharedExit443(ct) {
		return fmt.Sprintf("shared_443_%s_tls", normalizeProtocol(strOr(ct.Protocol, "")))
	}
	return fmt.Sprintf("%d_tls", ct.TunnelID)
}

func isPort443Eligible(portRange string, parsed []int64) bool {
	ports := parsed
	if len(ports) == 0 {
		ports = parsePorts(portRange)
	}
	if len(ports) == 0 {
		return false
	}
	for _, p := range ports {
		if p == 443 {
			return true
		}
	}
	return ports[0] <= 1024 && ports[len(ports)-1] >= 60000
}

func isBindConflictError(msg string) bool {
	s := strings.ToLower(msg)
	if s == "" {
		return false
	}
	return strings.Contains(s, "address already in use") ||
		strings.Contains(s, "permission denied") ||
		strings.Contains(s, "bind:") ||
		strings.Contains(s, "cannot assign requested address") ||
		strings.Contains(s, "only one usage of each socket address")
}

type port443Reservation struct {
	chainType int64
	protocol  string
}

func usedPortsExcludingTunnel(nodeID, excludeTunnelID int64) map[int64]bool {
	used := map[int64]bool{}
	for _, fp := range listForwardPorts("WHERE node_id = ?", nodeID) {
		if fp.Port > 0 {
			used[fp.Port] = true
		}
	}
	for _, ct := range listChains("WHERE node_id = ? AND port IS NOT NULL", nodeID) {
		if excludeTunnelID > 0 && ct.TunnelID == excludeTunnelID {
			continue
		}
		if ct.Port != nil && *ct.Port > 0 {
			used[*ct.Port] = true
		}
	}
	return used
}

func canUsePort443OnNode(nodeID, chainType int64, protocol string, excludeTunnelID int64, reserved443 map[int64][]port443Reservation) bool {
	proto := normalizeProtocol(protocol)
	if !isTLS443Protocol(proto) {
		return false
	}
	for _, fp := range listForwardPorts("WHERE node_id = ? AND port = 443", nodeID) {
		if fp.Port == 443 {
			return false
		}
	}
	var occupants []port443Reservation
	for _, ct := range listChains("WHERE node_id = ? AND port = 443", nodeID) {
		if excludeTunnelID > 0 && ct.TunnelID == excludeTunnelID {
			continue
		}
		occupants = append(occupants, port443Reservation{
			chainType: ct.ChainType,
			protocol:  normalizeProtocol(strOr(ct.Protocol, "")),
		})
	}
	if reserved443 != nil {
		occupants = append(occupants, reserved443[nodeID]...)
	}
	if len(occupants) == 0 {
		return true
	}
	if chainType != 3 {
		return false
	}
	for _, o := range occupants {
		if o.chainType != 3 || o.protocol != proto {
			return false
		}
	}
	return true
}

func cryptoRandIdx(n int) int {
	if n <= 1 {
		return 0
	}
	var b [4]byte
	_, _ = rand.Read(b[:])
	return int(binary.BigEndian.Uint32(b[:]) % uint32(n))
}

func pickRandomReliablePort(parsed []int64, used map[int64]bool, exclude map[int64]bool) (int64, bool) {
	var free []int64
	for _, p := range parsed {
		if p <= 0 || p > 65535 || used[p] || (exclude != nil && exclude[p]) {
			continue
		}
		free = append(free, p)
	}
	if len(free) == 0 {
		return 0, false
	}

	var tier1 []int64
	for _, p := range free {
		if p >= reliableTunnelPortMin && p <= reliableTunnelPortMax && !avoidTunnelPorts[p] {
			tier1 = append(tier1, p)
		}
	}
	if len(tier1) > 0 {
		return tier1[cryptoRandIdx(len(tier1))], true
	}

	var tier2 []int64
	for _, p := range free {
		if p >= 1024 && !avoidTunnelPorts[p] {
			tier2 = append(tier2, p)
		}
	}
	if len(tier2) > 0 {
		return tier2[cryptoRandIdx(len(tier2))], true
	}

	return free[cryptoRandIdx(len(free))], true
}

func allocateTunnelChainPort(
	nodeID int64,
	nodePortRange string,
	parsed []int64,
	chainType int64,
	protocol string,
	used map[int64]bool,
	excludeTunnelID int64,
	excludePorts map[int64]bool,
	reserved443 map[int64][]port443Reservation,
) (int64, bool) {
	if len(parsed) == 0 {
		parsed = parsePorts(nodePortRange)
	}
	if isTLS443Protocol(protocol) &&
		(excludePorts == nil || !excludePorts[443]) &&
		isPort443Eligible(nodePortRange, parsed) &&
		canUsePort443OnNode(nodeID, chainType, protocol, excludeTunnelID, reserved443) {
		return 443, true
	}
	return pickRandomReliablePort(parsed, used, excludePorts)
}

func shouldKeepExistingTunnelPort(
	oldPort int64,
	oldProtocol string,
	newProtocol string,
	nodePortRange string,
	parsed []int64,
	inRange map[int64]bool,
	usedWithoutSelf map[int64]bool,
	canUse443 bool,
) bool {
	if oldPort <= 0 {
		return false
	}
	newIsTLS := isTLS443Protocol(newProtocol)
	oldIsTLS := isTLS443Protocol(oldProtocol)
	eligible443 := isPort443Eligible(nodePortRange, parsed)

	if oldPort == 443 {
		return newIsTLS && eligible443 && canUse443
	}
	if !inRange[oldPort] || usedWithoutSelf[oldPort] {
		return false
	}
	if newIsTLS {
		if !oldIsTLS && eligible443 && canUse443 {
			return false
		}
		if oldPort < reliableTunnelPortMin {
			if eligible443 && canUse443 {
				return false
			}
			for _, p := range parsed {
				if p >= reliableTunnelPortMin && p <= reliableTunnelPortMax && !avoidTunnelPorts[p] && !usedWithoutSelf[p] {
					return false
				}
			}
		}
	}
	return true
}

func hasOtherTunnelUsingService(nodeID, excludeTunnelID int64, svcName string) bool {
	for _, other := range listChains("WHERE node_id = ? AND tunnel_id != ?", nodeID, excludeTunnelID) {
		if other.ChainType != 1 && chainServiceName(other) == svcName {
			return true
		}
	}
	return false
}

package anytls

import (
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"net"
	"strings"

	"github.com/anytls/sing-anytls/padding"
	corelogger "github.com/qqlikegi/forwardz/agent/x/lib/core/logger"
	singlogger "github.com/sagernet/sing/common/logger"
)

const DefaultPassword = "forwardz-anytls-default"

var (
	sniPrefixes = []string{
		"cdn", "static", "assets", "edge", "api", "media", "cloud", "img",
		"files", "dl", "res", "cache", "web", "app", "gw", "sync",
	}
	sniDomains = []string{
		"edgeassets", "cloudstatic", "webmedia", "netcache", "fastcdn",
		"contenthub", "datacdn", "globaledge", "staticflow", "apigate",
		"mediahost", "cloudnode", "assetgrid", "edgecache", "webstatic", "streamhub",
	}
	sniTLDs = []string{"com", "net", "org", "io", "co", "cloud"}
)

// PasswordHash returns the 32-byte SHA-256 hash required by the AnyTLS wire handshake.
func PasswordHash(password string) [32]byte {
	if password == "" {
		password = DefaultPassword
	}
	return sha256.Sum256([]byte(password))
}

// ResolveSNI picks a valid FQDN SNI for uTLS.
// Per RFC 6066, IP literals cannot be used as TLS SNI; when the target is an IP
// and no explicit SNI is configured, a deterministic realistic hostname is derived
// so every connection to the same tunnel hop presents a consistent, valid SNI.
func ResolveSNI(configuredSNI, addr, password string) string {
	sni := strings.TrimSpace(configuredSNI)
	if sni != "" && net.ParseIP(sni) == nil {
		return sni
	}

	host := strings.TrimSpace(addr)
	if h, _, err := net.SplitHostPort(host); err == nil && h != "" {
		host = h
	}
	if host != "" && net.ParseIP(host) == nil {
		return host
	}

	return DisguisedSNI(host, password)
}

// DisguisedSNI deterministically derives a realistic FQDN from host + password.
func DisguisedSNI(host, password string) string {
	sum := sha256.Sum256([]byte("forwardz-anytls-sni:" + host + ":" + password))
	a := binary.BigEndian.Uint32(sum[0:4])
	b := binary.BigEndian.Uint32(sum[4:8])
	c := binary.BigEndian.Uint32(sum[8:12])
	d := binary.BigEndian.Uint32(sum[12:16])

	prefix := sniPrefixes[int(a)%len(sniPrefixes)]
	num := 100 + int(b%900)
	domain := sniDomains[int(c)%len(sniDomains)]
	tld := sniTLDs[int(d)%len(sniTLDs)]
	return fmt.Sprintf("%s%d.%s.%s", prefix, num, domain, tld)
}

// ParsePaddingScheme parses a custom padding scheme or falls back to AnyTLS DefaultPaddingScheme.
func ParsePaddingScheme(raw string) *padding.PaddingFactory {
	if trimmed := strings.TrimSpace(raw); trimmed != "" {
		if f := padding.NewPaddingFactory([]byte(trimmed)); f != nil {
			return f
		}
	}
	return padding.NewPaddingFactory(padding.DefaultPaddingScheme)
}

// LoggerAdapter bridges agent/x logger.Logger to sing's logger.Logger.
type LoggerAdapter struct {
	L corelogger.Logger
}

var _ singlogger.Logger = (*LoggerAdapter)(nil)

func (a LoggerAdapter) Trace(args ...any) {
	if a.L != nil {
		a.L.Trace(args...)
	}
}

func (a LoggerAdapter) Debug(args ...any) {
	if a.L != nil {
		a.L.Debug(args...)
	}
}

func (a LoggerAdapter) Info(args ...any) {
	if a.L != nil {
		a.L.Info(args...)
	}
}

func (a LoggerAdapter) Warn(args ...any) {
	if a.L != nil {
		a.L.Warn(args...)
	}
}

func (a LoggerAdapter) Error(args ...any) {
	if a.L != nil {
		a.L.Error(args...)
	}
}

func (a LoggerAdapter) Fatal(args ...any) {
	if a.L != nil {
		a.L.Error(args...)
	}
}

func (a LoggerAdapter) Panic(args ...any) {
	if a.L != nil {
		a.L.Error(args...)
	}
}

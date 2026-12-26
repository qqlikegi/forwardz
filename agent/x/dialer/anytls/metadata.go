package anytls

import (
	"time"

	mdata "github.com/qqlikegi/forwardz/agent/x/lib/core/metadata"
	mdutil "github.com/qqlikegi/forwardz/agent/x/metadata/util"
)

const (
	defaultHandshakeTimeout         = 5 * time.Second
	defaultIdleSessionCheckInterval = 30 * time.Second
	defaultIdleSessionTimeout       = 30 * time.Second
)

type metadata struct {
	handshakeTimeout         time.Duration
	password                 string
	sni                      string
	idleSessionCheckInterval time.Duration
	idleSessionTimeout       time.Duration
	minIdleSession           int
	paddingScheme            string
}

func (d *anytlsDialer) parseMetadata(md mdata.Metadata) error {
	d.md.handshakeTimeout = mdutil.GetDuration(md, "handshakeTimeout", "anytls.handshakeTimeout")
	if d.md.handshakeTimeout <= 0 {
		d.md.handshakeTimeout = defaultHandshakeTimeout
	}

	d.md.password = mdutil.GetString(md, "password", "anytls.password")
	d.md.sni = mdutil.GetString(md, "sni", "serverName", "anytls.sni")

	d.md.idleSessionCheckInterval = mdutil.GetDuration(md, "idleSessionCheckInterval", "anytls.idleSessionCheckInterval")
	if d.md.idleSessionCheckInterval <= 0 {
		d.md.idleSessionCheckInterval = defaultIdleSessionCheckInterval
	}

	d.md.idleSessionTimeout = mdutil.GetDuration(md, "idleSessionTimeout", "anytls.idleSessionTimeout")
	if d.md.idleSessionTimeout <= 0 {
		d.md.idleSessionTimeout = defaultIdleSessionTimeout
	}

	d.md.minIdleSession = mdutil.GetInt(md, "minIdleSession", "anytls.minIdleSession")
	if d.md.minIdleSession < 0 {
		d.md.minIdleSession = 0
	}

	d.md.paddingScheme = mdutil.GetString(md, "paddingScheme", "anytls.paddingScheme")
	return nil
}

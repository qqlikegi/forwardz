package anytls

import (
	"time"

	mdata "github.com/qqlikegi/forwardz/agent/x/lib/core/metadata"
	mdutil "github.com/qqlikegi/forwardz/agent/x/metadata/util"
)

const (
	defaultBacklog          = 128
	defaultHandshakeTimeout = 10 * time.Second
)

type metadata struct {
	backlog          int
	mptcp            bool
	password         string
	handshakeTimeout time.Duration
	paddingScheme    string
}

func (l *anytlsListener) parseMetadata(md mdata.Metadata) error {
	l.md.backlog = mdutil.GetInt(md, "backlog")
	if l.md.backlog <= 0 {
		l.md.backlog = defaultBacklog
	}

	l.md.mptcp = mdutil.GetBool(md, "mptcp")
	l.md.password = mdutil.GetString(md, "password", "anytls.password")

	l.md.handshakeTimeout = mdutil.GetDuration(md, "handshakeTimeout", "anytls.handshakeTimeout")
	if l.md.handshakeTimeout <= 0 {
		l.md.handshakeTimeout = defaultHandshakeTimeout
	}

	l.md.paddingScheme = mdutil.GetString(md, "paddingScheme", "anytls.paddingScheme")
	return nil
}

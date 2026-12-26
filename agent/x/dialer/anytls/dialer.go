package anytls

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"github.com/anytls/sing-anytls/padding"
	"github.com/anytls/sing-anytls/session"
	utls "github.com/refraction-networking/utls"
	singatomic "github.com/sagernet/sing/common/atomic"

	anytls_util "github.com/qqlikegi/forwardz/agent/x/internal/util/anytls"
	corenet "github.com/qqlikegi/forwardz/agent/x/lib/core/common/net"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/dialer"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/logger"
	md "github.com/qqlikegi/forwardz/agent/x/lib/core/metadata"
	"github.com/qqlikegi/forwardz/agent/x/registry"
)

func init() {
	registry.DialerRegistry().Register("anytls", NewDialer)
}

type anytlsDialer struct {
	mu           sync.Mutex
	closed       bool
	clients      map[string]*clientEntry
	passwordHash [32]byte
	padding      singatomic.TypedValue[*padding.PaddingFactory]
	logger       logger.Logger
	md           metadata
	options      dialer.Options
}

type clientEntry struct {
	d            *anytlsDialer
	client       *session.Client
	dialMu       sync.RWMutex
	addr         string
	netDialer    corenet.Dialer
	dialAttempts atomic.Uint64
}

func NewDialer(opts ...dialer.Option) dialer.Dialer {
	options := dialer.Options{}
	for _, opt := range opts {
		opt(&options)
	}
	return &anytlsDialer{
		clients: make(map[string]*clientEntry),
		logger:  options.Logger,
		options: options,
	}
}

func (d *anytlsDialer) Init(md md.Metadata) error {
	if err := d.parseMetadata(md); err != nil {
		return err
	}
	d.passwordHash = anytls_util.PasswordHash(d.md.password)
	d.padding.Store(anytls_util.ParsePaddingScheme(d.md.paddingScheme))
	return nil
}

// Multiplex implements dialer.Multiplexer so multi-hop chains attach upstream routes cleanly.
func (d *anytlsDialer) Multiplex() bool {
	return true
}

func (d *anytlsDialer) getOrCreateClient(key, addr string, nd corenet.Dialer) (*clientEntry, error) {
	d.mu.Lock()
	defer d.mu.Unlock()

	if d.closed {
		return nil, net.ErrClosed
	}

	if entry, ok := d.clients[key]; ok {
		entry.setTarget(addr, nd)
		return entry, nil
	}

	entry := &clientEntry{
		d:         d,
		addr:      addr,
		netDialer: nd,
	}
	entry.client = session.NewClient(
		context.Background(),
		anytls_util.LoggerAdapter{L: d.logger},
		entry.dialOut,
		&d.padding,
		d.md.idleSessionCheckInterval,
		d.md.idleSessionTimeout,
		d.md.minIdleSession,
		false,
	)
	d.clients[key] = entry
	return entry, nil
}

func (e *clientEntry) setTarget(addr string, nd corenet.Dialer) {
	e.dialMu.Lock()
	e.addr = addr
	e.netDialer = nd
	e.dialMu.Unlock()
}

func (e *clientEntry) getTarget() (string, corenet.Dialer) {
	e.dialMu.RLock()
	defer e.dialMu.RUnlock()
	return e.addr, e.netDialer
}

func (e *clientEntry) dialOut(ctx context.Context) (net.Conn, error) {
	e.dialAttempts.Add(1)

	addr, nd := e.getTarget()
	var rawConn net.Conn
	var err error
	if nd != nil {
		rawConn, err = nd.Dial(ctx, "tcp", addr)
	} else {
		var std net.Dialer
		rawConn, err = std.DialContext(ctx, "tcp", addr)
	}
	if err != nil {
		return nil, err
	}

	configuredSNI := e.d.md.sni
	if configuredSNI == "" && e.d.options.TLSConfig != nil {
		configuredSNI = e.d.options.TLSConfig.ServerName
	}
	sni := anytls_util.ResolveSNI(configuredSNI, addr, e.d.md.password)

	insecureSkipVerify := true
	var rootCAs = (*tls.Config)(nil)
	if e.d.options.TLSConfig != nil {
		insecureSkipVerify = e.d.options.TLSConfig.InsecureSkipVerify
		rootCAs = e.d.options.TLSConfig
	}

	utlsCfg := &utls.Config{
		ServerName:         sni,
		InsecureSkipVerify: insecureSkipVerify,
		MinVersion:         tls.VersionTLS12,
	}
	if rootCAs != nil && rootCAs.RootCAs != nil {
		utlsCfg.RootCAs = rootCAs.RootCAs
	}

	uConn := utls.UClient(rawConn, utlsCfg, utls.HelloChrome_Auto)
	if err := uConn.HandshakeContext(ctx); err != nil {
		_ = rawConn.Close()
		return nil, err
	}

	// Send AnyTLS initial authentication frame (packet 0):
	// [32-byte SHA256(password)][2-byte big-endian paddingLen][paddingLen zero bytes]
	var padLen int
	if pf := e.d.padding.Load(); pf != nil {
		if sizes := pf.GenerateRecordPayloadSizes(0); len(sizes) > 0 && sizes[0] > 0 {
			padLen = sizes[0]
			if padLen > 0xFFFF {
				padLen = 0xFFFF
			}
		}
	}

	hdr := make([]byte, 32+2+padLen)
	copy(hdr[:32], e.d.passwordHash[:])
	binary.BigEndian.PutUint16(hdr[32:34], uint16(padLen))

	if deadline, ok := ctx.Deadline(); ok {
		_ = uConn.SetWriteDeadline(deadline)
	} else if e.d.md.handshakeTimeout > 0 {
		_ = uConn.SetWriteDeadline(time.Now().Add(e.d.md.handshakeTimeout))
	}
	if _, err := uConn.Write(hdr); err != nil {
		_ = uConn.Close()
		return nil, err
	}
	_ = uConn.SetWriteDeadline(time.Time{})

	return uConn, nil
}

func (d *anytlsDialer) Dial(ctx context.Context, addr string, opts ...dialer.DialOption) (net.Conn, error) {
	var options dialer.DialOptions
	for _, opt := range opts {
		opt(&options)
	}

	key := options.Host
	if key == "" {
		key = addr
	}

	entry, err := d.getOrCreateClient(key, addr, options.Dialer)
	if err != nil {
		return nil, err
	}

	streamCtx := ctx
	var cancel context.CancelFunc
	if d.md.handshakeTimeout > 0 {
		if deadline, hasDeadline := ctx.Deadline(); !hasDeadline || time.Until(deadline) > d.md.handshakeTimeout {
			streamCtx, cancel = context.WithTimeout(ctx, d.md.handshakeTimeout)
			defer cancel()
		}
	}

	beforeDials := entry.dialAttempts.Load()
	stream, err := entry.client.CreateStream(streamCtx)
	if err != nil && entry.dialAttempts.Load() == beforeDials && streamCtx.Err() == nil {
		// Stale idle session popped from pool (e.g. peer restarted or NAT expired):
		// transparently retry once so a fresh TLS session is established.
		stream, err = entry.client.CreateStream(streamCtx)
	}
	if err != nil {
		if d.logger != nil {
			d.logger.Error(err)
		}
		return nil, err
	}
	return stream, nil
}

// Close shuts down all pooled AnyTLS client sessions cleanly when the chain is removed or updated.
func (d *anytlsDialer) Close() error {
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		return nil
	}
	d.closed = true
	entries := make([]*clientEntry, 0, len(d.clients))
	for _, entry := range d.clients {
		entries = append(entries, entry)
	}
	d.clients = make(map[string]*clientEntry)
	d.mu.Unlock()

	for _, entry := range entries {
		if entry.client != nil {
			_ = entry.client.Close()
		}
	}
	return nil
}

package anytls

import (
	"context"
	"crypto/subtle"
	"crypto/tls"
	"encoding/binary"
	"io"
	"net"
	"sync"
	"time"

	"github.com/anytls/sing-anytls/padding"
	"github.com/anytls/sing-anytls/session"
	singatomic "github.com/sagernet/sing/common/atomic"

	admission "github.com/qqlikegi/forwardz/agent/x/admission/wrapper"
	xnet "github.com/qqlikegi/forwardz/agent/x/internal/net"
	"github.com/qqlikegi/forwardz/agent/x/internal/net/proxyproto"
	anytls_util "github.com/qqlikegi/forwardz/agent/x/internal/util/anytls"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/limiter"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/listener"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/logger"
	md "github.com/qqlikegi/forwardz/agent/x/lib/core/metadata"
	climiter "github.com/qqlikegi/forwardz/agent/x/limiter/conn/wrapper"
	limiter_wrapper "github.com/qqlikegi/forwardz/agent/x/limiter/traffic/wrapper"
	metrics "github.com/qqlikegi/forwardz/agent/x/metrics/wrapper"
	stats "github.com/qqlikegi/forwardz/agent/x/observer/stats/wrapper"
	"github.com/qqlikegi/forwardz/agent/x/registry"
)

func init() {
	registry.ListenerRegistry().Register("anytls", NewListener)
}

type anytlsListener struct {
	ln           net.Listener
	tlsConfig    *tls.Config
	passwordHash [32]byte
	padding      singatomic.TypedValue[*padding.PaddingFactory]

	cqueue  chan net.Conn
	errChan chan error

	closeOnce  sync.Once
	closed     chan struct{}
	sessionsMu sync.Mutex
	sessions   map[*session.Session]struct{}

	logger  logger.Logger
	md      metadata
	options listener.Options
}

func NewListener(opts ...listener.Option) listener.Listener {
	options := listener.Options{}
	for _, opt := range opts {
		opt(&options)
	}
	return &anytlsListener{
		logger:   options.Logger,
		options:  options,
		closed:   make(chan struct{}),
		sessions: make(map[*session.Session]struct{}),
	}
}

func (l *anytlsListener) Init(md md.Metadata) error {
	if err := l.parseMetadata(md); err != nil {
		return err
	}

	l.passwordHash = anytls_util.PasswordHash(l.md.password)
	l.padding.Store(anytls_util.ParsePaddingScheme(l.md.paddingScheme))

	network := "tcp"
	if xnet.IsIPv4(l.options.Addr) {
		network = "tcp4"
	}

	lc := net.ListenConfig{}
	if l.md.mptcp {
		lc.SetMultipathTCP(true)
		if l.logger != nil {
			l.logger.Debugf("mptcp enabled: %v", lc.MultipathTCP())
		}
	}
	ln, err := lc.Listen(context.Background(), network, l.options.Addr)
	if err != nil {
		return err
	}

	ln = proxyproto.WrapListener(l.options.ProxyProtocol, ln, 10*time.Second)
	ln = metrics.WrapListener(l.options.Service, ln)
	ln = stats.WrapListener(ln, l.options.Stats)
	ln = admission.WrapListener(l.options.Admission, ln)
	ln = limiter_wrapper.WrapListener(l.options.Service, ln, l.options.TrafficLimiter)
	ln = climiter.WrapListener(l.options.ConnLimiter, ln)
	l.ln = ln

	var tlsCfg *tls.Config
	if l.options.TLSConfig != nil {
		tlsCfg = l.options.TLSConfig.Clone()
	} else {
		tlsCfg = &tls.Config{}
	}
	if len(tlsCfg.NextProtos) == 0 {
		tlsCfg.NextProtos = []string{"h2", "http/1.1"}
	}
	if tlsCfg.MinVersion == 0 {
		tlsCfg.MinVersion = tls.VersionTLS12
	}
	l.tlsConfig = tlsCfg

	l.cqueue = make(chan net.Conn, l.md.backlog)
	l.errChan = make(chan error, 1)

	go l.listenLoop()
	return nil
}

func (l *anytlsListener) Addr() net.Addr {
	return l.ln.Addr()
}

func (l *anytlsListener) Close() error {
	var err error
	l.closeOnce.Do(func() {
		close(l.closed)
		if l.ln != nil {
			err = l.ln.Close()
		}
		l.sessionsMu.Lock()
		active := make([]*session.Session, 0, len(l.sessions))
		for s := range l.sessions {
			active = append(active, s)
		}
		l.sessions = make(map[*session.Session]struct{})
		l.sessionsMu.Unlock()

		for _, s := range active {
			_ = s.Close()
		}
	})
	return err
}

func (l *anytlsListener) Accept() (conn net.Conn, err error) {
	var ok bool
	select {
	case conn = <-l.cqueue:
		conn = limiter_wrapper.WrapConn(
			conn,
			l.options.TrafficLimiter,
			conn.RemoteAddr().String(),
			limiter.ScopeOption(limiter.ScopeConn),
			limiter.ServiceOption(l.options.Service),
			limiter.NetworkOption(conn.LocalAddr().Network()),
			limiter.SrcOption(conn.RemoteAddr().String()),
		)
	case err, ok = <-l.errChan:
		if !ok {
			err = listener.ErrClosed
		}
	case <-l.closed:
		err = listener.ErrClosed
	}
	return
}

func (l *anytlsListener) listenLoop() {
	for {
		rawConn, err := l.ln.Accept()
		if err != nil {
			select {
			case l.errChan <- err:
			default:
			}
			close(l.errChan)
			return
		}
		go l.handleConn(rawConn)
	}
}

func (l *anytlsListener) handleConn(rawConn net.Conn) {
	defer rawConn.Close()

	// Handshake + AnyTLS auth share a bounded deadline so slow probes cannot stall goroutines.
	_ = rawConn.SetDeadline(time.Now().Add(l.md.handshakeTimeout))

	tlsConn := tls.Server(rawConn, l.tlsConfig)
	if err := tlsConn.Handshake(); err != nil {
		// Silent close on non-TLS / malformed probe traffic.
		return
	}

	var gotHash [32]byte
	if _, err := io.ReadFull(tlsConn, gotHash[:]); err != nil {
		return
	}
	if subtle.ConstantTimeCompare(gotHash[:], l.passwordHash[:]) != 1 {
		// Silent close on unauthorized probes without leaking protocol errors.
		return
	}

	var padLenBuf [2]byte
	if _, err := io.ReadFull(tlsConn, padLenBuf[:]); err != nil {
		return
	}
	padLen := binary.BigEndian.Uint16(padLenBuf[:])
	if padLen > 0 {
		if _, err := io.CopyN(io.Discard, tlsConn, int64(padLen)); err != nil {
			return
		}
	}

	_ = tlsConn.SetDeadline(time.Time{})

	select {
	case <-l.closed:
		return
	default:
	}

	sess := session.NewServerSession(
		tlsConn,
		func(stream *session.Stream) {
			// Immediately send cmdSYNACK (AnyTLS v2) so reused idle sessions pass the
			// client's 3-second liveness check without waiting for downstream dials.
			_ = stream.HandshakeSuccess()

			select {
			case <-l.closed:
				_ = stream.Close()
			case l.cqueue <- stream:
			default:
				_ = stream.Close()
				if l.logger != nil {
					l.logger.Warnf("anytls: connection queue is full, client %s discarded", stream.RemoteAddr())
				}
			}
		},
		&l.padding,
		anytls_util.LoggerAdapter{L: l.logger},
	)

	l.sessionsMu.Lock()
	select {
	case <-l.closed:
		l.sessionsMu.Unlock()
		_ = sess.Close()
		return
	default:
		l.sessions[sess] = struct{}{}
	}
	l.sessionsMu.Unlock()

	defer func() {
		l.sessionsMu.Lock()
		delete(l.sessions, sess)
		l.sessionsMu.Unlock()
		_ = sess.Close()
	}()

	sess.Run()
}

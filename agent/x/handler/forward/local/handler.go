package local

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"time"

	"github.com/qqlikegi/forwardz/agent/x/lib/core/chain"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/handler"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/hop"
	md "github.com/qqlikegi/forwardz/agent/x/lib/core/metadata"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/observer/stats"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/recorder"
	ctxvalue "github.com/qqlikegi/forwardz/agent/x/ctx"
	xnet "github.com/qqlikegi/forwardz/agent/x/internal/net"
	"github.com/qqlikegi/forwardz/agent/x/internal/util/forwarder"
	"github.com/qqlikegi/forwardz/agent/x/internal/util/sniffing"
	tls_util "github.com/qqlikegi/forwardz/agent/x/internal/util/tls"
	rate_limiter "github.com/qqlikegi/forwardz/agent/x/limiter/rate"
	xstats "github.com/qqlikegi/forwardz/agent/x/observer/stats"
	stats_wrapper "github.com/qqlikegi/forwardz/agent/x/observer/stats/wrapper"
	xrecorder "github.com/qqlikegi/forwardz/agent/x/recorder"
	"github.com/qqlikegi/forwardz/agent/x/registry"
)

func init() {
	registry.HandlerRegistry().Register("tcp", NewHandler)
	registry.HandlerRegistry().Register("udp", NewHandler)
	registry.HandlerRegistry().Register("forward", NewHandler)
}

type forwardHandler struct {
	hop      hop.Hop
	md       metadata
	options  handler.Options
	recorder recorder.RecorderObject
	certPool tls_util.CertPool
}

func NewHandler(opts ...handler.Option) handler.Handler {
	options := handler.Options{}
	for _, opt := range opts {
		opt(&options)
	}

	return &forwardHandler{
		options: options,
	}
}

func (h *forwardHandler) Init(md md.Metadata) (err error) {
	if err = h.parseMetadata(md); err != nil {
		return
	}

	for _, ro := range h.options.Recorders {
		if ro.Record == xrecorder.RecorderServiceHandler {
			h.recorder = ro
			break
		}
	}

	if h.md.certificate != nil && h.md.privateKey != nil {
		h.certPool = tls_util.NewMemoryCertPool()
	}

	return
}

// Forward implements handler.Forwarder.
func (h *forwardHandler) Forward(hop hop.Hop) {
	h.hop = hop
}

// Close stops background reload / health check goroutines on the forwarder hop.
func (h *forwardHandler) Close() error {
	if closer, ok := h.hop.(io.Closer); ok {
		return closer.Close()
	}
	return nil
}

func (h *forwardHandler) Handle(ctx context.Context, conn net.Conn, opts ...handler.HandleOption) (err error) {
	defer conn.Close()

	start := time.Now()

	ro := &xrecorder.HandlerRecorderObject{
		Service:    h.options.Service,
		RemoteAddr: conn.RemoteAddr().String(),
		LocalAddr:  conn.LocalAddr().String(),
		Network:    "tcp",
		Time:       start,
		SID:        string(ctxvalue.SidFromContext(ctx)),
	}

	ro.ClientIP = conn.RemoteAddr().String()
	if clientAddr := ctxvalue.ClientAddrFromContext(ctx); clientAddr != "" {
		ro.ClientIP = string(clientAddr)
	} else {
		ctx = ctxvalue.ContextWithClientAddr(ctx, ctxvalue.ClientAddr(conn.RemoteAddr().String()))
	}

	if h, _, _ := net.SplitHostPort(ro.ClientIP); h != "" {
		ro.ClientIP = h
	}

	network := "tcp"
	if conn.RemoteAddr().Network() == "udp" {
		network = "udp"
	}
	ro.Network = network

	pStats := xstats.Stats{}
	conn = stats_wrapper.WrapConn(conn, &pStats)

	defer func() {
		if err != nil {
			ro.Err = err.Error()
		}
		ro.InputBytes = pStats.Get(stats.KindInputBytes)
		ro.OutputBytes = pStats.Get(stats.KindOutputBytes)
		ro.Duration = time.Since(start)

	}()

	if !h.checkRateLimit(conn.RemoteAddr()) {
		return rate_limiter.ErrRateLimit
	}

	var proto string
	if network == "tcp" && h.md.sniffing {
		if h.md.sniffingTimeout > 0 {
			conn.SetReadDeadline(time.Now().Add(h.md.sniffingTimeout))
		}

		br := bufio.NewReader(conn)
		proto, _ = sniffing.Sniff(ctx, br)
		ro.Proto = proto

		if h.md.sniffingTimeout > 0 {
			conn.SetReadDeadline(time.Time{})
		}

		dial := func(ctx context.Context, network, address string) (net.Conn, error) {
			var buf bytes.Buffer
			cc, err := h.options.Router.Dial(ctxvalue.ContextWithBuffer(ctx, &buf), "tcp", address)
			ro.Route = buf.String()
			return cc, err
		}
		sniffer := &forwarder.Sniffer{
			Websocket:           h.md.sniffingWebsocket,
			WebsocketSampleRate: h.md.sniffingWebsocketSampleRate,
			Recorder:            h.recorder.Recorder,
			RecorderOptions:     h.recorder.Options,
			Certificate:         h.md.certificate,
			PrivateKey:          h.md.privateKey,
			NegotiatedProtocol:  h.md.alpn,
			CertPool:            h.certPool,
			MitmBypass:          h.md.mitmBypass,
			ReadTimeout:         h.md.readTimeout,
		}

		conn = xnet.NewReadWriteConn(br, conn, conn)
		switch proto {
		case sniffing.ProtoHTTP:
			return sniffer.HandleHTTP(ctx, conn,
				forwarder.WithDial(dial),
				forwarder.WithHop(h.hop),
				forwarder.WithBypass(h.options.Bypass),
				forwarder.WithHTTPKeepalive(h.md.httpKeepalive),
				forwarder.WithRecorderObject(ro),
			)
		case sniffing.ProtoTLS:
			return sniffer.HandleTLS(ctx, conn,
				forwarder.WithDial(dial),
				forwarder.WithHop(h.hop),
				forwarder.WithBypass(h.options.Bypass),
				forwarder.WithRecorderObject(ro),
			)
		}
	}

	directForward := h.options.Router.Options() == nil || h.options.Router.Options().Chain == nil
	attempts := 1
	if directForward && h.hop != nil {
		if nl, ok := h.hop.(hop.NodeList); ok {
			if n := len(nl.Nodes()); n > 1 {
				attempts = n
				if attempts > 4 {
					attempts = 4
				}
			}
		}
	}

	var cc net.Conn
	for i := 0; i < attempts; i++ {
		target := &chain.Node{}
		if h.hop != nil {
			target = h.hop.Select(ctx,
				hop.ProtocolSelectOption(proto),
			)
		}
		if target == nil {
			err = errors.New("node not available")
			return err
		}

		targetNetwork := network
		addr := target.Addr
		if opts := target.Options(); opts != nil {
			switch opts.Network {
			case "unix":
				targetNetwork = opts.Network
			default:
				if _, _, splitErr := net.SplitHostPort(addr); splitErr != nil {
					addr += ":0"
				}
			}
		}

		ro.Network = targetNetwork
		ro.Host = addr

		var buf bytes.Buffer
		cc, err = h.options.Router.Dial(ctxvalue.ContextWithBuffer(ctx, &buf), targetNetwork, addr)
		ro.Route = buf.String()
		if err == nil {
			if marker := target.Marker(); marker != nil {
				marker.Reset()
			}
			break
		}
		// 仅直连转发（无隧道链）时才标记目标节点失败，避免链节点宕机误标健康的目标地址
		if directForward {
			if marker := target.Marker(); marker != nil {
				marker.Mark()
			}
		}
	}
	if err != nil {
		return err
	}
	defer cc.Close()

	xnet.Transport(conn, cc)

	return nil
}

func (h *forwardHandler) checkRateLimit(addr net.Addr) bool {
	if h.options.RateLimiter == nil {
		return true
	}
	host, _, _ := net.SplitHostPort(addr.String())
	if limiter := h.options.RateLimiter.Limiter(host); limiter != nil {
		return limiter.Allow(1)
	}

	return true
}

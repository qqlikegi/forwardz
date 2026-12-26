package anytls

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"io"
	"math/big"
	"net"
	"sync"
	"testing"
	"time"

	xchain "github.com/qqlikegi/forwardz/agent/x/chain"
	relay_connector "github.com/qqlikegi/forwardz/agent/x/connector/relay"
	relay_handler "github.com/qqlikegi/forwardz/agent/x/handler/relay"
	net_dialer "github.com/qqlikegi/forwardz/agent/x/internal/net/dialer"
	anytls_util "github.com/qqlikegi/forwardz/agent/x/internal/util/anytls"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/chain"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/connector"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/dialer"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/handler"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/listener"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/logger"
	anytls_listener "github.com/qqlikegi/forwardz/agent/x/listener/anytls"
	mdx "github.com/qqlikegi/forwardz/agent/x/metadata"
)

func init() {
	if logger.Default() == nil {
		logger.SetDefault(logger.LoggerGroup())
	}
}

func testTLSConfig(t *testing.T, onClientHello func(*tls.ClientHelloInfo)) *tls.Config {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "cdn100.edgeassets.com"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatalf("create cert: %v", err)
	}
	cert := tls.Certificate{
		Certificate: [][]byte{der},
		PrivateKey:  key,
	}
	cfg := &tls.Config{
		Certificates: []tls.Certificate{cert},
	}
	if onClientHello != nil {
		cfg.GetConfigForClient = func(chi *tls.ClientHelloInfo) (*tls.Config, error) {
			onClientHello(chi)
			return nil, nil
		}
	}
	return cfg
}

func startAnyTLSListener(t *testing.T, password string, onHello func(*tls.ClientHelloInfo)) (listener.Listener, string) {
	t.Helper()
	ln := anytls_listener.NewListener(
		listener.AddrOption("127.0.0.1:0"),
		listener.TLSConfigOption(testTLSConfig(t, onHello)),
		listener.LoggerOption(logger.Default()),
	)
	meta := mdx.NewMetadata(map[string]any{
		"password": password,
	})
	if err := ln.Init(meta); err != nil {
		t.Fatalf("listener init: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	return ln, ln.Addr().String()
}

func newTestDialer(t *testing.T, password string) *anytlsDialer {
	t.Helper()
	d := NewDialer(
		dialer.TLSConfigOption(&tls.Config{InsecureSkipVerify: true}),
		dialer.LoggerOption(logger.Default()),
	).(*anytlsDialer)
	meta := mdx.NewMetadata(map[string]any{
		"password":         password,
		"handshakeTimeout": "5s",
	})
	if err := d.Init(meta); err != nil {
		t.Fatalf("dialer init: %v", err)
	}
	t.Cleanup(func() { _ = d.Close() })
	return d
}

func TestResolveSNI_NeverUsesIPLiteral(t *testing.T) {
	sni1 := anytls_util.ResolveSNI("", "8.134.96.165:443", "secret-a")
	sni2 := anytls_util.ResolveSNI("8.134.96.165", "8.134.96.165:443", "secret-a")
	if sni1 == "" || net.ParseIP(sni1) != nil {
		t.Fatalf("expected FQDN SNI, got %q", sni1)
	}
	if sni1 != sni2 {
		t.Fatalf("expected deterministic SNI for IP serverName vs empty, got %q != %q", sni1, sni2)
	}
	if got := anytls_util.ResolveSNI("example.com", "8.134.96.165:443", "secret-a"); got != "example.com" {
		t.Fatalf("expected explicit SNI preserved, got %q", got)
	}
	if got := anytls_util.ResolveSNI("", "node.example.org:8443", "secret-a"); got != "node.example.org" {
		t.Fatalf("expected domain addr preserved as SNI, got %q", got)
	}
}

func TestAnyTLS_EndToEnd_uTLS_And_SessionReuse(t *testing.T) {
	const password = "test-tunnel-password-001"

	var helloMu sync.Mutex
	var observedSNI string
	var observedProtos []string

	ln, addr := startAnyTLSListener(t, password, func(chi *tls.ClientHelloInfo) {
		helloMu.Lock()
		observedSNI = chi.ServerName
		observedProtos = append([]string(nil), chi.SupportedProtos...)
		helloMu.Unlock()
	})

	// Echo server loop on AnyTLS listener
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	d := newTestDialer(t, password)
	nd := &net_dialer.Dialer{}

	// Stream 1: establishes fresh TLS session via uTLS Chrome fingerprint
	c1, err := d.Dial(context.Background(), addr, dialer.HostDialOption(addr), dialer.NetDialerDialOption(nd))
	if err != nil {
		t.Fatalf("stream 1 dial: %v", err)
	}
	msg1 := []byte("hello anytls stream 1")
	if _, err := c1.Write(msg1); err != nil {
		t.Fatalf("stream 1 write: %v", err)
	}
	buf1 := make([]byte, len(msg1))
	if _, err := io.ReadFull(c1, buf1); err != nil {
		t.Fatalf("stream 1 read: %v", err)
	}
	if !bytes.Equal(buf1, msg1) {
		t.Fatalf("stream 1 mismatch: got %q", buf1)
	}
	_ = c1.Close()

	helloMu.Lock()
	sni := observedSNI
	protos := observedProtos
	helloMu.Unlock()
	if sni == "" || net.ParseIP(sni) != nil {
		t.Fatalf("expected non-IP disguised SNI in ClientHello, got %q", sni)
	}
	if len(protos) == 0 {
		t.Fatalf("expected Chrome ALPN protocols in ClientHello, got empty")
	}

	// Stream 2: should reuse the idle TLS session (dialAttempts stays 1)
	time.Sleep(50 * time.Millisecond)
	c2, err := d.Dial(context.Background(), addr, dialer.HostDialOption(addr), dialer.NetDialerDialOption(nd))
	if err != nil {
		t.Fatalf("stream 2 dial: %v", err)
	}
	defer c2.Close()

	d.mu.Lock()
	attempts := d.clients[addr].dialAttempts.Load()
	d.mu.Unlock()
	if attempts != 1 {
		t.Fatalf("expected idle session reuse (dialAttempts=1), got %d", attempts)
	}

	// Wait >3.2s before writing on reused stream to prove cmdSYNACK cleared AnyTLS v2's 3s synDone timer.
	time.Sleep(3200 * time.Millisecond)
	msg2 := []byte("hello reused stream 2 after 3.2s")
	if _, err := c2.Write(msg2); err != nil {
		t.Fatalf("stream 2 write after 3.2s: %v", err)
	}
	buf2 := make([]byte, len(msg2))
	if _, err := io.ReadFull(c2, buf2); err != nil {
		t.Fatalf("stream 2 read after 3.2s: %v", err)
	}
	if !bytes.Equal(buf2, msg2) {
		t.Fatalf("stream 2 mismatch: got %q", buf2)
	}
}

func TestAnyTLS_ConcurrentLargePayloads(t *testing.T) {
	const password = "test-large-concurrent-pwd"
	ln, addr := startAnyTLSListener(t, password, nil)

	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	d := newTestDialer(t, password)
	nd := &net_dialer.Dialer{}

	const workers = 16
	const payloadSize = 150 * 1024 // > 65535 maxFrameDataLen
	var wg sync.WaitGroup
	errCh := make(chan error, workers)

	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			payload := make([]byte, payloadSize)
			if _, err := rand.Read(payload); err != nil {
				errCh <- err
				return
			}
			wantSum := sha256.Sum256(payload)

			c, err := d.Dial(context.Background(), addr, dialer.HostDialOption(addr), dialer.NetDialerDialOption(nd))
			if err != nil {
				errCh <- err
				return
			}
			defer c.Close()

			writeErr := make(chan error, 1)
			go func() {
				_, err := c.Write(payload)
				writeErr <- err
			}()

			got := make([]byte, payloadSize)
			if _, err := io.ReadFull(c, got); err != nil {
				errCh <- err
				return
			}
			if err := <-writeErr; err != nil {
				errCh <- err
				return
			}
			if sha256.Sum256(got) != wantSum {
				errCh <- io.ErrUnexpectedEOF
			}
		}()
	}

	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent large transfer failed: %v", err)
	}
}

func TestAnyTLS_ActiveProbingRejectedSilently(t *testing.T) {
	const password = "super-secret-anytls-key"
	ln, addr := startAnyTLSListener(t, password, nil)

	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	// Probe 1: Plaintext HTTP GET
	raw, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("raw dial: %v", err)
	}
	_ = raw.SetDeadline(time.Now().Add(2 * time.Second))
	_, _ = raw.Write([]byte("GET / HTTP/1.1\r\nHost: example.com\r\n\r\n"))
	resp, _ := io.ReadAll(raw)
	_ = raw.Close()
	if len(resp) != 0 {
		t.Fatalf("expected silent close (0 bytes) for plaintext probe, got %d bytes", len(resp))
	}

	// Probe 2: Valid TLS + wrong password
	badTLS, err := tls.Dial("tcp", addr, &tls.Config{InsecureSkipVerify: true})
	if err != nil {
		t.Fatalf("bad tls dial: %v", err)
	}
	_ = badTLS.SetDeadline(time.Now().Add(2 * time.Second))
	wrongHash := sha256.Sum256([]byte("wrong-password"))
	_, _ = badTLS.Write(append(wrongHash[:], 0, 0))
	resp2, _ := io.ReadAll(badTLS)
	_ = badTLS.Close()
	if len(resp2) != 0 {
		t.Fatalf("expected silent close (0 bytes) for wrong password, got %d bytes", len(resp2))
	}

	// Legitimate client must still connect cleanly right after probes
	d := newTestDialer(t, password)
	c, err := d.Dial(context.Background(), addr, dialer.HostDialOption(addr), dialer.NetDialerDialOption(&net_dialer.Dialer{}))
	if err != nil {
		t.Fatalf("authorized dial after probes failed: %v", err)
	}
	defer c.Close()
	msg := []byte("authorized-ok")
	if _, err := c.Write(msg); err != nil {
		t.Fatalf("write: %v", err)
	}
	got := make([]byte, len(msg))
	if _, err := io.ReadFull(c, got); err != nil {
		t.Fatalf("read: %v", err)
	}
	if !bytes.Equal(got, msg) {
		t.Fatalf("mismatch: %q", got)
	}
}

func TestAnyTLS_RelayForwardIntegration(t *testing.T) {
	// Simulate an SS landing TCP server on localhost
	targetLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("target listen: %v", err)
	}
	defer targetLn.Close()
	go func() {
		for {
			c, err := targetLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	const password = "relay-integration-secret"
	ln, tunnelAddr := startAnyTLSListener(t, password, nil)

	h := relay_handler.NewHandler(
		handler.LoggerOption(logger.Default()),
		handler.RouterOption(xchain.NewRouter()),
	)
	if err := h.Init(mdx.NewMetadata(nil)); err != nil {
		t.Fatalf("relay handler init: %v", err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				_ = h.Handle(context.Background(), conn)
			}(c)
		}
	}()

	d := newTestDialer(t, password)
	cr := relay_connector.NewConnector(connector.LoggerOption(logger.Default()))
	if err := cr.Init(mdx.NewMetadata(nil)); err != nil {
		t.Fatalf("relay connector init: %v", err)
	}

	tr := xchain.NewTransport(d, cr, chain.AddrTransportOption(tunnelAddr))
	defer tr.Close()

	// Forward two sequential TCP connections through AnyTLS + Relay to target server
	for round := 0; round < 2; round++ {
		cc, err := tr.Dial(context.Background(), tunnelAddr)
		if err != nil {
			t.Fatalf("round %d dial: %v", round, err)
		}
		cn, err := tr.Handshake(context.Background(), cc)
		if err != nil {
			t.Fatalf("round %d handshake: %v", round, err)
		}
		conn, err := tr.Connect(context.Background(), cn, "tcp", targetLn.Addr().String())
		if err != nil {
			t.Fatalf("round %d connect: %v", round, err)
		}
		payload := []byte("simulated-ss-encrypted-client-payload")
		if _, err := conn.Write(payload); err != nil {
			t.Fatalf("round %d write: %v", round, err)
		}
		got := make([]byte, len(payload))
		if _, err := io.ReadFull(conn, got); err != nil {
			t.Fatalf("round %d read: %v", round, err)
		}
		if !bytes.Equal(got, payload) {
			t.Fatalf("round %d payload mismatch", round)
		}
		_ = conn.Close()
		time.Sleep(30 * time.Millisecond)
	}
}

func TestAnyTLS_StaleIdleSessionRetry(t *testing.T) {
	const password = "stale-retry-secret"
	ln1, addr := startAnyTLSListener(t, password, nil)

	// Echo on listener 1
	go func() {
		for {
			c, err := ln1.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	d := newTestDialer(t, password)
	nd := &net_dialer.Dialer{}

	// First stream warms up an idle session in the pool
	c1, err := d.Dial(context.Background(), addr, dialer.HostDialOption(addr), dialer.NetDialerDialOption(nd))
	if err != nil {
		t.Fatalf("warm dial: %v", err)
	}
	if _, err := c1.Write([]byte("ping")); err != nil {
		t.Fatalf("warm write: %v", err)
	}
	buf := make([]byte, 4)
	if _, err := io.ReadFull(c1, buf); err != nil {
		t.Fatalf("warm read: %v", err)
	}
	_ = c1.Close()
	time.Sleep(40 * time.Millisecond)

	// Simulate exit restart on the same address: close ln1 and start ln2 on the same host:port
	_ = ln1.Close()
	time.Sleep(50 * time.Millisecond)

	ln2 := anytls_listener.NewListener(
		listener.AddrOption(addr),
		listener.TLSConfigOption(testTLSConfig(t, nil)),
		listener.LoggerOption(logger.Default()),
	)
	if err := ln2.Init(mdx.NewMetadata(map[string]any{"password": password})); err != nil {
		t.Fatalf("listener 2 init on %s: %v", addr, err)
	}
	defer ln2.Close()
	go func() {
		for {
			c, err := ln2.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	// Dial again: should recover from dead pooled session seamlessly
	c2, err := d.Dial(context.Background(), addr, dialer.HostDialOption(addr), dialer.NetDialerDialOption(nd))
	if err != nil {
		t.Fatalf("dial after exit restart failed: %v", err)
	}
	defer c2.Close()
	if _, err := c2.Write([]byte("pong")); err != nil {
		t.Fatalf("write after restart: %v", err)
	}
	buf2 := make([]byte, 4)
	if _, err := io.ReadFull(c2, buf2); err != nil {
		t.Fatalf("read after restart: %v", err)
	}
	if string(buf2) != "pong" {
		t.Fatalf("got %q, want pong", buf2)
	}
}

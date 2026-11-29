package service

import (
	"context"
	"io"
	"net"
	"testing"
	"time"

	"github.com/qqlikegi/forwardz/agent/x/lib/core/handler"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/logger"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/metadata"
)

type testListener struct {
	net.Listener
}

func (l *testListener) Init(metadata.Metadata) error { return nil }

type blockingHandler struct {
	accepted chan struct{}
}

func (h *blockingHandler) Init(metadata.Metadata) error { return nil }

func (h *blockingHandler) Handle(_ context.Context, conn net.Conn, _ ...handler.HandleOption) error {
	defer conn.Close()
	select {
	case h.accepted <- struct{}{}:
	default:
	}
	buf := make([]byte, 16)
	_, err := conn.Read(buf)
	return err
}

func TestPausedServicePlaceholder(t *testing.T) {
	svc := NewPausedService("99_tls")
	if svc.Addr() != nil {
		t.Fatalf("expected nil Addr on paused placeholder, got %v", svc.Addr())
	}
	if err := svc.Serve(); err != nil {
		t.Fatalf("expected nil Serve error, got %v", err)
	}
	if err := svc.Close(); err != nil {
		t.Fatalf("expected nil Close error, got %v", err)
	}
	ss, ok := svc.(interface{ Status() *Status })
	if !ok {
		t.Fatalf("paused service must expose Status()")
	}
	if got := ss.Status().State(); got != StateClosed {
		t.Fatalf("expected StateClosed, got %q", got)
	}
}

func TestDefaultServiceCloseConnections(t *testing.T) {
	rawLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	h := &blockingHandler{accepted: make(chan struct{}, 1)}
	svc := NewService("test_svc", &testListener{Listener: rawLn}, h, LoggerOption(logger.LoggerGroup()))

	serveDone := make(chan struct{})
	go func() {
		defer close(serveDone)
		_ = svc.Serve()
	}()

	client, err := net.DialTimeout("tcp", rawLn.Addr().String(), 2*time.Second)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer client.Close()

	select {
	case <-h.accepted:
	case <-time.After(2 * time.Second):
		t.Fatalf("handler did not accept connection in time")
	}

	_ = svc.Close()
	if cc, ok := svc.(interface{ CloseConnections() }); ok {
		cc.CloseConnections()
	} else {
		t.Fatalf("defaultService must expose CloseConnections()")
	}

	_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 1)
	if _, err := client.Read(buf); err == nil {
		t.Fatalf("expected active connection to be closed after CloseConnections()")
	} else if err != io.EOF {
		// Any connection reset / closed error is expected; ensure it wasn't a timeout.
		if ne, ok := err.(net.Error); ok && ne.Timeout() {
			t.Fatalf("active connection stayed open until read timeout: %v", err)
		}
	}

	select {
	case <-serveDone:
	case <-time.After(2 * time.Second):
		t.Fatalf("Serve() did not exit after Close() + CloseConnections()")
	}
}

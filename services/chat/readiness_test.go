package main

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
)

func TestChatReadinessChecksHistoryOverGRPC(t *testing.T) {
	listener, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	rpc := grpc.NewServer()
	historyHealth := health.NewServer()
	service := historyv1.HistoryService_ServiceDesc.ServiceName
	historyHealth.SetServingStatus(service, healthpb.HealthCheckResponse_NOT_SERVING)
	healthpb.RegisterHealthServer(rpc, historyHealth)
	served := make(chan error, 1)
	go func() { served <- rpc.Serve(listener) }()
	t.Cleanup(rpc.Stop)

	conn, err := newHistoryConn(listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	cfg := testConfig(t)
	var ready atomic.Bool
	ready.Store(true)
	logger := newLogger(io.Discard, "chat", cfg.LogLevel)
	ws := newWSEndpoint(cfg, &ready, defaultWSTiming(), historyv1.NewHistoryServiceClient(conn), healthpb.NewHealthClient(conn), logger)
	t.Cleanup(ws.stopAccepting)
	handler := newServiceHandler(logger, ws)

	check := func(path string, want int) {
		t.Helper()
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, httptest.NewRequest(http.MethodGet, path, nil))
		if result.Code != want {
			t.Fatalf("%s = %d, want %d: %s", path, result.Code, want, result.Body.String())
		}
	}
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	token := signTestToken(t, time.Now().Add(time.Minute))
	checkUpgrade := func(token, origin string, want int, code string) {
		t.Helper()
		dialer := websocket.Dialer{HandshakeTimeout: 3 * time.Second}
		headers := testWSHeaders(token)
		headers.Set("Origin", origin)
		socket, resp, err := dialer.DialContext(t.Context(), "ws"+strings.TrimPrefix(server.URL, "http")+"/ws", headers)
		if socket != nil {
			_ = socket.Close()
		}
		if resp == nil || resp.StatusCode != want {
			t.Fatalf("upgrade response = %v, want %d (err: %v)", resp, want, err)
		}
		defer func() { _ = resp.Body.Close() }()
		if want != http.StatusSwitchingProtocols {
			assertHandshakeError(t, resp, want, code, token)
		}
	}
	check("/readyz", http.StatusServiceUnavailable)
	checkUpgrade(token, testOrigin, http.StatusServiceUnavailable, "service_unavailable")
	checkUpgrade("invalid", testOrigin, http.StatusUnauthorized, "unauthorized")
	checkUpgrade(token, "https://foreign.invalid", http.StatusForbidden, "origin_not_allowed")
	historyHealth.SetServingStatus(service, healthpb.HealthCheckResponse_SERVING)
	time.Sleep(historyNotReadyTTL)
	check("/readyz", http.StatusOK)
	checkUpgrade(token, testOrigin, http.StatusSwitchingProtocols, "")
	rpc.Stop()
	if err := <-served; err != nil {
		t.Fatal(err)
	}
	time.Sleep(historyReadyTTL)
	check("/readyz", http.StatusServiceUnavailable)
	checkUpgrade(token, testOrigin, http.StatusServiceUnavailable, "service_unavailable")
	check("/healthz", http.StatusOK)
}

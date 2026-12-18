package main

import (
	"context"
	"crypto/rand"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"time"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/internal/metrics"
	"github.com/prometheus/client_golang/prometheus"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
)

type requestLoggerKey struct{}

var validRequestID = regexp.MustCompile("^[A-Za-z0-9._-]{1,64}$")

func newLogger(output io.Writer, service string, level slog.Level) *slog.Logger {
	return slog.New(slog.NewJSONHandler(output, &slog.HandlerOptions{Level: level})).
		With("service", service)
}

// Handlers use this logger so that their records include request_id.
func loggerFromContext(ctx context.Context) *slog.Logger {
	if logger, ok := ctx.Value(requestLoggerKey{}).(*slog.Logger); ok {
		return logger
	}
	return slog.Default()
}

func requestLogging(logger *slog.Logger, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := r.Header.Get("X-Request-ID")
		if !validRequestID.MatchString(id) {
			id = rand.Text()
		}
		w.Header().Set("X-Request-ID", id)
		requestLogger := logger.With("request_id", id)
		r = r.WithContext(context.WithValue(r.Context(), requestLoggerKey{}, requestLogger))
		start := time.Now()
		defer func() {
			// No query, credentials, headers or body are written to access logs.
			requestLogger.InfoContext(r.Context(), "http request",
				"method", r.Method, "path", r.URL.Path,
				"duration_ms", time.Since(start).Milliseconds())
		}()
		// Recovery tracks the response while preserving Flush and Hijack support.
		next.ServeHTTP(w, r)
	})
}

// WebSocket authentication runs inside the endpoint, before the HTTP upgrade.
func newServiceHandler(logger *slog.Logger, ws *wsEndpoint) http.Handler {
	mux := http.NewServeMux()
	connections := prometheus.NewGaugeFunc(prometheus.GaugeOpts{
		Name: "chat_active_websocket_connections",
		Help: "Number of WebSocket connections registered in the Chat hub.",
	}, func() float64 { return float64(ws.hub.size()) })
	collectors := []prometheus.Collector{connections, ws.sendRejections}
	collectors = append(collectors, ws.hub.metrics.collectors...)
	if ws.redis != nil {
		collectors = append(collectors, ws.redis.Collectors()...)
	}
	mux.Handle("GET /metrics", metrics.NewHandler(collectors...))
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeHealth(w, r, http.StatusOK, "{\"status\":\"ok\"}\n")
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		if !ws.ready.Load() || !ws.historyReady(r.Context()) || !ws.ready.Load() ||
			(ws.redis != nil && (!ws.redis.Ready() || !ws.state.presenceReady())) {
			writeHealth(w, r, http.StatusServiceUnavailable, "{\"status\":\"not_ready\"}\n")
			return
		}
		writeHealth(w, r, http.StatusOK, "{\"status\":\"ready\"}\n")
	})
	mux.Handle("/ws", ws)
	return requestLogging(logger, recoverPanic(mux))
}

// Use the same bounded gRPC service check for HTTP readiness and socket admission.
func (ws *wsEndpoint) historyReady(ctx context.Context) bool {
	if ws.historyHealth == nil {
		return true
	}
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	result, err := ws.historyHealth.Check(ctx, &healthpb.HealthCheckRequest{
		Service: historyv1.HistoryService_ServiceDesc.ServiceName,
	})
	return err == nil && result.GetStatus() == healthpb.HealthCheckResponse_SERVING
}

func writeHealth(w http.ResponseWriter, r *http.Request, status int, body string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if _, err := io.WriteString(w, body); err != nil {
		loggerFromContext(r.Context()).ErrorContext(r.Context(), "write health response", "error", err)
	}
}

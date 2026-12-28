package main

import (
	"context"
	"crypto/rand"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"github.com/messenger-go-team/messenger/internal/metrics"
	"github.com/prometheus/client_golang/prometheus"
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
		id, path, method := r.Header.Get("X-Request-ID"), r.URL.Path, r.Method
		groupLinkRequest := path == "/groups" || strings.HasPrefix(path, "/groups/")
		if groupLinkRequest {
			// A malformed client may place the link in a path, request ID
			// or even method instead of X-Group-Link. Log only safe metadata.
			path = "/groups"
			switch method {
			case http.MethodGet, http.MethodHead, http.MethodPost:
			default:
				method = "OTHER"
			}
			w.Header().Set("Cache-Control", "private, no-store")
		}
		if groupLinkRequest || !validRequestID.MatchString(id) {
			id = rand.Text()
		}
		w.Header().Set("X-Request-ID", id)
		requestLogger := logger.With("request_id", id)
		r = r.WithContext(context.WithValue(r.Context(), requestLoggerKey{}, requestLogger))
		start := time.Now()
		defer func() {
			// No query, credentials, headers or body are written to access logs.
			requestLogger.InfoContext(r.Context(), "http request",
				"method", method, "path", path,
				"duration_ms", time.Since(start).Milliseconds())
		}()
		// Recovery tracks the response while preserving Flush and Hijack support.
		next.ServeHTTP(w, r)
	})
}

type historyHTTPRoutes struct {
	mux        *http.ServeMux
	membership *http.ServeMux
	requests   *metrics.Requests
}

func newHistoryHTTPRoutes() *historyHTTPRoutes {
	return &historyHTTPRoutes{
		mux:        http.NewServeMux(),
		membership: http.NewServeMux(),
		requests:   metrics.NewRequests("history", "http"),
	}
}

func (r *historyHTTPRoutes) handle(pattern string, handler http.Handler) {
	r.mux.Handle(pattern, handler)
	r.requests.InitializeHTTPCounters(pattern)
}

func (r *historyHTTPRoutes) handleMembership(pattern string, handler http.Handler) {
	r.membership.Handle(pattern, handler)
	r.requests.InitializeHTTPCounters(pattern)
}

func newHandler(ready *atomic.Bool, logger *slog.Logger) http.Handler {
	return newServiceHandlerWithReadiness(ready, logger, newHistoryHTTPRoutes(), nil)
}

// Public infrastructure routes bypass application authentication. Services mount
// their protected application mux through jwtauth.Middleware before passing it here.
func newServiceHandlerWithReadiness(ready *atomic.Bool, logger *slog.Logger, application *historyHTTPRoutes, check func(context.Context) error, collectors ...prometheus.Collector) http.Handler {
	requests := application.requests
	mux := http.NewServeMux()
	mux.Handle("GET /metrics", metrics.NewHandler(append(requests.Collectors(), collectors...)...))
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeHealth(w, r, http.StatusOK, "{\"status\":\"ok\"}\n")
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		available := ready.Load()
		if available && check != nil {
			ctx, cancel := context.WithTimeout(r.Context(), time.Second)
			available = check(ctx) == nil
			cancel()
		}
		if !available || !ready.Load() {
			writeHealth(w, r, http.StatusServiceUnavailable, "{\"status\":\"not_ready\"}\n")
			return
		}
		writeHealth(w, r, http.StatusOK, "{\"status\":\"ready\"}\n")
	})
	router := http.NewServeMux()
	for _, path := range []string{"/healthz", "/readyz", "/metrics"} {
		router.Handle(path, mux)
	}
	// The public group roster and attachments patterns intersect syntactically
	// at invalid IDs such as /chats/groups/attachments/members. Go ServeMux
	// rejects registering both on one mux, before either can validate UUIDs.
	// Dispatch only the two exact membership shapes through a separate mux.
	router.Handle(groupMembersPath, application.membership)
	router.Handle(groupMemberPeriodPath, application.membership)
	router.Handle("/", application.mux)
	return requestLogging(logger, recoverPanic(router, requests.ObserveHTTP))
}

func writeHealth(w http.ResponseWriter, r *http.Request, status int, body string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if _, err := io.WriteString(w, body); err != nil {
		loggerFromContext(r.Context()).ErrorContext(r.Context(), "write health response", "error", err)
	}
}

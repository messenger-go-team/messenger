package main

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/prometheus/common/expfmt"
	"github.com/prometheus/common/model"
)

func TestMetricsRoute(t *testing.T) {
	var ready atomic.Bool
	ready.Store(true)
	handler := newHandler(&ready, newLogger(io.Discard, "test", slog.LevelInfo))
	request := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	request.Header.Set("Accept", "text/plain; version=0.0.4")
	request.Header.Set("X-Request-ID", "scrape-test")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK || response.Header().Get("X-Request-ID") != "scrape-test" {
		t.Fatalf("unexpected metrics response: %d %v", response.Code, response.Header())
	}
	parser := expfmt.NewTextParser(model.LegacyValidation)
	families, err := parser.TextToMetricFamilies(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	if families["go_goroutines"] == nil || families["process_cpu_seconds_total"] == nil {
		t.Fatal("base metrics did not reach the service route")
	}
	for _, tt := range []struct {
		method string
		path   string
		status int
		body   string
	}{
		{http.MethodPost, "/metrics", http.StatusMethodNotAllowed, ""},
		{http.MethodGet, "/healthz", http.StatusOK, "{\"status\":\"ok\"}\n"},
		{http.MethodGet, "/readyz", http.StatusOK, "{\"status\":\"ready\"}\n"},
	} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(tt.method, tt.path, nil))
		if response.Code != tt.status || tt.body != "" && response.Body.String() != tt.body {
			t.Fatalf("%s %s: %d %s", tt.method, tt.path, response.Code, response.Body)
		}
	}
}

func TestHistoryHTTPCounterBeforeFirstRejection(t *testing.T) {
	verifier, err := jwtauth.New(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	handler := newServiceHandlerWithReadiness(&atomic.Bool{}, newLogger(io.Discard, "test", slog.LevelInfo),
		chatRoutes(nil, verifier, nil, nil), nil)
	scrape := func() string {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/metrics", nil))
		if w.Code != http.StatusOK {
			t.Fatalf("GET /metrics: %d", w.Code)
		}
		return w.Body.String()
	}
	initial := scrape()
	if strings.Contains(initial, "history_http_request_duration_seconds") {
		t.Fatal("request latency histogram exists before an observation")
	}
	routes := []struct{ method, path, operation string }{
		{"GET", "/later", "GET /later"},
		{"POST", "/later", "POST /later"},
		{"PATCH", "/later/" + missing, "PATCH /later/{later_id}"},
		{"POST", "/later/" + missing + "/done", "POST /later/{later_id}/done"},
		{"GET", "/chats/" + missing + "/messages", "GET /chats/{chat_id}/messages"},
	}
	for _, route := range routes {
		for _, result := range []string{"2xx", "4xx", "5xx", "aborted"} {
			want := `history_http_requests_total{operation="` + route.operation + `",result="` + result + `"} 0` + "\n"
			if !strings.Contains(initial, want) {
				t.Errorf("missing initial counter: %s", want)
			}
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(route.method, route.path, nil))
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s: %d", route.method, route.path, w.Code)
		}
	}
	after := scrape()
	for _, route := range routes {
		want := `history_http_requests_total{operation="` + route.operation + `",result="4xx"} 1` + "\n"
		if !strings.Contains(after, want) {
			t.Errorf("missing first rejection: %s", want)
		}
	}
	if strings.Contains(after, missing) {
		t.Fatal("request path ID leaked into the metrics")
	}
}

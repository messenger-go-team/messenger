package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/messenger-go-team/messenger/services/auth/internal/auth"
)

type blockedAvatarWrites struct {
	started chan<- struct{}
	release <-chan struct{}
}

func (repo blockedAvatarWrites) ReplaceAvatar(ctx context.Context, _ string, _ auth.Avatar) (string, error) {
	repo.started <- struct{}{}
	select {
	case <-repo.release:
		return "00000000-0000-4000-8000-000000000001", nil
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

func (repo blockedAvatarWrites) DeleteAvatar(context.Context, string) error {
	return errors.New("delete is unused in upload slot tests")
}

func TestAvatarUploadSlots(t *testing.T) {
	const capacity = 4
	started := make(chan struct{}, capacity+1)
	release := make(chan struct{})
	var ready atomic.Bool
	ready.Store(true)
	handler := newServiceHandler(&ready, newLogger(io.Discard, "auth", slog.LevelInfo),
		newAvatarHandler(blockedAvatarWrites{started: started, release: release}))
	t.Cleanup(func() {
		if release != nil {
			close(release)
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	content := avatarRaster(t, auth.AvatarPNG, 1, 1)
	upload := func() *httptest.ResponseRecorder {
		request := httptest.NewRequestWithContext(ctx, http.MethodPut, "/me/avatar", bytes.NewReader(content))
		request.Header.Set("Content-Type", auth.AvatarPNG)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		return response
	}

	results := make(chan int, capacity)
	for range capacity {
		go func() { results <- upload().Code }()
	}
	for range capacity {
		select {
		case <-started:
		case <-ctx.Done():
			t.Fatal("uploads did not reach the repository")
		}
	}
	busy := upload()
	if busy.Code != http.StatusServiceUnavailable {
		t.Fatalf("status without free upload slots = %d, want 503", busy.Code)
	}
	requireAvatarError(t, busy.Header(), busy.Body.Bytes(), "avatar_upload_busy")
	close(release)
	release = nil
	for range capacity {
		if status := <-results; status != http.StatusOK {
			t.Fatalf("status after releasing the repository = %d, want 200", status)
		}
	}
	if status := upload().Code; status != http.StatusOK {
		t.Fatalf("status after all slots returned = %d, want 200", status)
	}
}

type blockedAvatarReads struct {
	started chan<- struct{}
	release <-chan struct{}
}

func (repo blockedAvatarReads) ReadAvatar(ctx context.Context, _, _ string) (auth.Avatar, string, error) {
	repo.started <- struct{}{}
	select {
	case <-repo.release:
		return auth.Avatar{ContentType: auth.AvatarPNG, Content: []byte("fixture")}, "version", nil
	case <-ctx.Done():
		return auth.Avatar{}, "", ctx.Err()
	}
}

func TestAvatarReadSlots(t *testing.T) {
	const capacity = 8
	const owner = "10000000-0000-4000-8000-000000000001"
	started := make(chan struct{}, capacity+1)
	release := make(chan struct{})
	var ready atomic.Bool
	ready.Store(true)
	handler := newServiceHandler(&ready, newLogger(io.Discard, "auth", slog.LevelInfo),
		newAvatarReadHandler(blockedAvatarReads{started: started, release: release}))
	defer func() {
		if release != nil {
			close(release)
		}
	}()
	read := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/users/"+owner+"/avatar", nil)
		req.SetPathValue("user_id", owner)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, req)
		return response
	}

	results := make(chan int, capacity)
	for range capacity {
		go func() { results <- read().Code }()
	}
	for range capacity {
		select {
		case <-started:
		case <-time.After(2 * time.Second):
			t.Fatal("reads did not reach the repository")
		}
	}
	waitStarted := time.Now()
	busy := read()
	if busy.Code != http.StatusServiceUnavailable || time.Since(waitStarted) < 200*time.Millisecond {
		t.Fatalf("read returned %d after %s, want 503 after waiting for a slot", busy.Code, time.Since(waitStarted))
	}
	requireAvatarError(t, busy.Header(), busy.Body.Bytes(), "avatar_read_busy")
	if got := busy.Header().Get("Retry-After"); got != "1" {
		t.Fatalf("Retry-After = %q, want 1", got)
	}

	live := httptest.NewRecorder()
	handler.ServeHTTP(live, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if live.Code != http.StatusOK {
		t.Fatalf("status of readiness with all read slots occupied = %d, want 200", live.Code)
	}

	close(release)
	release = nil
	for range capacity {
		if status := <-results; status != http.StatusOK {
			t.Fatalf("status after releasing the repository = %d, want 200", status)
		}
	}
	if status := read().Code; status != http.StatusOK {
		t.Fatalf("status after all slots returned = %d, want 200", status)
	}
}

func TestAvatarReadExpiredDeadline(t *testing.T) {
	const owner = "10000000-0000-4000-8000-000000000001"
	ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel()
	req := httptest.NewRequestWithContext(ctx, http.MethodGet, "/users/"+owner+"/avatar", nil)
	req.SetPathValue("user_id", owner)
	response := httptest.NewRecorder()
	var ready atomic.Bool
	ready.Store(true)
	handler := newServiceHandler(&ready, newLogger(io.Discard, "auth", slog.LevelInfo), newAvatarReadHandler(nil))
	handler.ServeHTTP(response, req)
	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("status after expired deadline = %d, want 503", response.Code)
	}
	requireAvatarError(t, response.Header(), response.Body.Bytes(), "avatar_read_busy")
	if got := response.Header().Get("Retry-After"); got != "1" {
		t.Fatalf("Retry-After = %q, want 1", got)
	}
}

func TestAvatarReadDeadlineDuringRepositoryCall(t *testing.T) {
	const owner = "10000000-0000-4000-8000-000000000001"
	started := make(chan struct{}, 1)
	handler := newAvatarReadHandler(blockedAvatarReads{started: started})
	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/users/"+owner+"/avatar", nil)
	req.SetPathValue("user_id", owner)
	response := httptest.NewRecorder()
	response.Header().Set("X-Request-ID", "fixture")
	handler.ServeHTTP(response, req)
	select {
	case <-started:
	default:
		t.Fatal("request did not reach avatar repository")
	}
	if response.Code != http.StatusServiceUnavailable || response.Header().Get("Retry-After") != "1" {
		t.Fatalf("status=%d Retry-After=%q, want 503 and 1", response.Code, response.Header().Get("Retry-After"))
	}
	requireAvatarError(t, response.Header(), response.Body.Bytes(), "avatar_read_busy")
}

func requireAvatarError(t *testing.T, headers http.Header, response []byte, code string) {
	t.Helper()
	if got := headers.Get("Content-Type"); got != "application/json" {
		t.Fatalf("avatar error media type = %q, want application/json", got)
	}
	var fields map[string]string
	if err := json.Unmarshal(response, &fields); err != nil {
		t.Fatalf("invalid avatar JSON error: %v", err)
	}
	requestID := headers.Get("X-Request-ID")
	if len(fields) != 3 || fields["code"] != code || strings.TrimSpace(fields["message"]) == "" ||
		requestID == "" || fields["request_id"] != requestID {
		t.Fatalf("invalid avatar error envelope for %q: %v", code, fields)
	}
}

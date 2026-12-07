package main

import (
	"bytes"
	"context"
	"encoding/json"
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

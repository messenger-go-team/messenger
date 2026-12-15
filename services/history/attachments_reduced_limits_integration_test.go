package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"testing"
	"time"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type reducedAttachmentFixture struct {
	db                         *sql.DB
	chat, path, tokenA, tokenB string
	dir                        string
	quota                      int64
	limits                     attachmentLimits
	rpc                        *historyGRPC
}

func newReducedAttachmentFixture(t *testing.T, quota, maxFileBytes, maxMessageBytes int64) *reducedAttachmentFixture {
	t.Helper()
	db := historyDatabase(t)
	chat := messageChat(t, db, 0, userA, userB)
	limits, err := loadAttachmentLimits(func(key, def string) string {
		switch key {
		case "HISTORY_ATTACHMENTS_MAX_FILE_BYTES":
			return strconv.FormatInt(maxFileBytes, 10)
		case "HISTORY_ATTACHMENTS_MAX_MESSAGE_BYTES":
			return strconv.FormatInt(maxMessageBytes, 10)
		default:
			return def
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	repo := &postgres.Repository{
		DB: db, MaxFilesPerMessage: limits.MaxFilesPerMessage, MaxMessageAttachmentBytes: limits.MaxMessageBytes,
	}
	return &reducedAttachmentFixture{
		db: db, chat: chat, path: "/chats/" + chat + "/attachments",
		tokenA: historyJWT(t, userA), tokenB: historyJWT(t, userB),
		dir: t.TempDir(), quota: quota, limits: limits, rpc: &historyGRPC{repo: repo, messages: messages.New(repo)},
	}
}

func (f *reducedAttachmentFixture) server(t *testing.T, freeFloor int64) *httptest.Server {
	t.Helper()
	verifier, err := jwtauth.New(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	store, closeStore := newAttachmentStore(config{
		AttachmentDir: f.dir, AttachmentQuota: f.quota, AttachmentMinFree: freeFloor,
	}, attachmentTestConfig(t, f.db))
	t.Cleanup(closeStore)
	routes := newHistoryHTTPRoutes()
	attachmentRoutes(routes.handle, store, f.limits, verifier)
	return attachmentTestHTTPServer(t, routes, 0)
}

func (f *reducedAttachmentFixture) get(t *testing.T, server *httptest.Server, path string) (int, []byte) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+f.tokenB)
	resp, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, body
}

func (f *reducedAttachmentFixture) post(t *testing.T, server *httptest.Server, token, name string, payload []byte) (int, []byte) {
	t.Helper()
	body, media := attachmentTestBody(t, name, payload, false)
	return postAttachmentTestHTTP(t, server, f.path, token, media, body, int64(body.Len()))
}

func requireReducedUpload(t *testing.T, code int, body []byte, size int) string {
	t.Helper()
	var response attachmentUploadResponse
	if code != http.StatusCreated || json.Unmarshal(body, &response) != nil ||
		response.Attachment.ID == "" || response.Attachment.Size != int64(size) {
		t.Fatalf("upload: got HTTP %d %s, want HTTP 201 and %d bytes", code, body, size)
	}
	return response.Attachment.ID
}

func (f *reducedAttachmentFixture) save(t *testing.T, ids ...string) (*historyv1.SaveMessageWithAttachmentsResponse, error) {
	t.Helper()
	return f.rpc.SaveMessageWithAttachments(t.Context(), &historyv1.SaveMessageWithAttachmentsRequest{
		Message: &historyv1.SaveMessageRequest{
			ChatId: f.chat, SenderId: userA, ClientMsgId: messageKey(t), AttachmentIds: ids,
		},
	})
}

func TestAttachmentsReducedMessageLimitIntegration(t *testing.T) {
	const ceiling = 12 << 10
	f := newReducedAttachmentFixture(t, 96<<10, 8<<10, ceiling)
	srv := f.server(t, 0)
	code, body := f.get(t, srv, "/attachments/limits")
	var advertised attachmentLimits
	if code != http.StatusOK || json.Unmarshal(body, &advertised) != nil ||
		advertised.MaxMessageBytes != ceiling || advertised.MaxFileBytes != 8<<10 || advertised.MaxFilesPerMessage != 3 {
		t.Fatalf("reduced message limit not advertised: %d %s", code, body)
	}
	upload := func(name string, size int) string {
		t.Helper()
		code, body := f.post(t, srv, f.tokenA, name, bytes.Repeat([]byte{'a'}, size))
		return requireReducedUpload(t, code, body, size)
	}
	first := upload("first.txt", 5<<10)
	exact := upload("exact.txt", 7<<10)
	over := upload("over.txt", 7<<10+1)
	// Every file and the count fit. Only the combined bytes exceed the limit.
	if out, err := f.save(t, first, over); out != nil || status.Code(err) != codes.InvalidArgument {
		t.Fatalf("sum 12 KiB + 1 byte: got %v, %v; want InvalidArgument", out, err)
	}
	assertMessageCounts(t, f.db, f.chat, 0, 0)
	assertAttachmentUnlinked(t, f.db, first)
	assertAttachmentUnlinked(t, f.db, over)
	out, err := f.save(t, exact, first)
	files := out.GetSaved().GetAttachments()
	if err != nil || len(files) != 2 || files[0].GetId() != exact || files[1].GetId() != first {
		t.Fatalf("sum 12 KiB: got %v, %v; want ordered success", out, err)
	}
	assertMessageCounts(t, f.db, f.chat, 1, 1)
	assertAttachmentUnlinked(t, f.db, over)
}

func TestAttachmentsReducedStorageQuotaIntegration(t *testing.T) {
	f := newReducedAttachmentFixture(t, 32<<10, 24<<10, 72<<10)
	srv := f.server(t, 0)
	oldBytes := []byte("already delivered")
	code, body := f.post(t, srv, f.tokenA, "delivered.txt", oldBytes)
	old := requireReducedUpload(t, code, body, len(oldBytes))
	if out, err := f.save(t, old); err != nil || len(out.GetSaved().GetAttachments()) != 1 {
		t.Fatalf("could not link the baseline attachment: %v, %v", out, err)
	}

	t.Run("concurrent reservation is enforced and released on cancel", func(t *testing.T) {
		data := bytes.Repeat([]byte{'a'}, 20<<10)
		r, w := io.Pipe()
		defer func() { _ = w.Close() }()
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		multipartBody, media := attachmentTestBody(t, "held.txt", data, false)
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+f.path, r)
		if err != nil {
			t.Fatal(err)
		}
		req.ContentLength = int64(multipartBody.Len())
		req.Header.Set("Content-Type", media)
		req.Header.Set("Authorization", "Bearer "+f.tokenA)
		done := make(chan error, 1)
		go func() {
			resp, err := srv.Client().Do(req)
			if resp != nil {
				_ = resp.Body.Close()
			}
			done <- err
		}()
		// Send enough to pass type detection, then hold the body open until the
		// active reservation is observed and the second client gets its answer.
		sent := make(chan error, 1)
		go func() {
			_, err := w.Write(multipartBody.Bytes()[:8<<10])
			sent <- err
		}()
		select {
		case err := <-sent:
			if err != nil {
				t.Fatal(err)
			}
		case <-ctx.Done():
			t.Fatal("multipart prefix was not sent")
		}
		f.waitForReserve(t, req.ContentLength)
		code, body := f.post(t, srv, f.tokenB, "contender.txt", data)
		requireReducedStorageExhausted(t, code, body)
		f.waitForReserve(t, req.ContentLength)
		cancel()
		_ = w.Close()
		if err := <-done; !errors.Is(err, context.Canceled) {
			t.Fatalf("held client should have been canceled, got %v", err)
		}
		f.waitForReserve(t, 0)
		if files, err := os.ReadDir(f.dir); err != nil || len(files) != 1 {
			t.Fatalf("failed uploads left files: count=%d, error=%v", len(files), err)
		}
		code, body = f.post(t, srv, f.tokenB, "contender.txt", data)
		requireReducedUpload(t, code, body, len(data))
	})

	t.Run("free-space floor stops new uploads but leaves downloads available", func(t *testing.T) {
		// The same small upload fits the remaining logical quota. Raise only
		// the floor in this fixture to leave zero usable filesystem headroom,
		// without filling the disk or changing another running service.
		blocked := f.server(t, math.MaxInt64)
		probe := []byte("small")
		code, body := f.post(t, blocked, f.tokenA, "probe.txt", probe)
		requireReducedStorageExhausted(t, code, body)
		f.waitForReserve(t, 0)
		code, body = f.get(t, blocked, f.path+"/"+old)
		if code != http.StatusOK || !bytes.Equal(body, oldBytes) {
			t.Fatalf("previously sent file: got %d %q, want 200 with original bytes", code, body)
		}
		code, body = f.post(t, srv, f.tokenA, "probe.txt", probe)
		requireReducedUpload(t, code, body, len(probe))
	})
}

func requireReducedStorageExhausted(t *testing.T, code int, body []byte) {
	t.Helper()
	var result struct{ Code string }
	if code != http.StatusInsufficientStorage || json.Unmarshal(body, &result) != nil || result.Code != "attachment_storage_exhausted" {
		t.Fatalf("upload: got %d %s, want 507 attachment_storage_exhausted", code, body)
	}
}

func (f *reducedAttachmentFixture) waitForReserve(t *testing.T, want int64) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		var got int64
		if err := f.db.QueryRowContext(ctx, "SELECT coalesce(sum(reserved_bytes),0) FROM history.attachments").Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got == want {
			return
		}
		select {
		case <-ctx.Done():
			t.Fatalf("reserved bytes = %d, want %d", got, want)
		case <-tick.C:
		}
	}
}

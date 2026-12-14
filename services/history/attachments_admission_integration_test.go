package main

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/attachments"
	"github.com/messenger-go-team/messenger/services/history/internal/chats"
)

func attachmentAdmissionTestStore(t *testing.T) (*attachments.Store, *sql.DB, string) {
	t.Helper()
	db := historyDatabase(t)
	applyHistoryMigration(t, db, "000005_attachments")
	chat := messageChat(t, db, 0, userA, userB)
	store, closeStore := newAttachmentStore(config{
		AttachmentDir:   t.TempDir(),
		AttachmentQuota: 1 << 20,
	}, attachmentTestConfig(t, db))
	t.Cleanup(closeStore)
	return store, db, chat
}

func TestAttachmentWriterBusyReturnsRetryAfter(t *testing.T) {
	store, _, chat := attachmentAdmissionTestStore(t)
	store.UploadDB.SetMaxOpenConns(1)
	slot, err := store.AcquireUploadWriter(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = slot.Close() }()

	verifier, err := jwtauth.New(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	limits, err := loadAttachmentLimits(func(_, def string) string { return def })
	if err != nil {
		t.Fatal(err)
	}
	routes := newHistoryHTTPRoutes()
	attachmentRoutes(routes.handle, store, limits, verifier)
	server := attachmentTestHTTPServer(t, routes, 0)
	address := server.Listener.Addr().String()
	path := "/chats/" + chat + "/attachments"
	token := historyJWT(t, userA)
	payload, contentType := attachmentTestBody(t, "sample.txt", []byte(strings.Repeat("x", 8192)), false)

	// Supply the preview, but not the complete file. A refused request can
	// get an answer without the real HTTP/1 server waiting to drain the rest.
	conn, err := net.DialTimeout("tcp", address, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	if err = conn.SetDeadline(time.Now().Add(4 * time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, err = fmt.Fprintf(conn, "POST %s HTTP/1.1\r\nHost: %s\r\nAuthorization: Bearer %s\r\nContent-Type: %s\r\nContent-Length: %d\r\n\r\n", path, address, token, contentType, payload.Len()); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Write(payload.Bytes()[:1024]); err != nil {
		t.Fatal(err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(resp.Body)
	var result map[string]string
	if err != nil || json.Unmarshal(body, &result) != nil || resp.StatusCode != 503 || result["code"] != "attachment_upload_busy" || resp.Header.Get("Retry-After") != "1" {
		t.Fatalf("busy upload must get a retryable response without sending the remaining body: status=%d body=%s retry=%q error=%v", resp.StatusCode, body, resp.Header.Get("Retry-After"), err)
	}

	if err := slot.Close(); err != nil {
		t.Fatal(err)
	}
	status, response := postAttachmentTestHTTP(t, server, path, token, contentType, payload, int64(payload.Len()))
	if status != http.StatusCreated {
		t.Fatalf("upload after slot release = %d, want 201 (body %s)", status, response)
	}
}

type attachmentReadSignal struct {
	io.ReadCloser
	firstRead chan struct{}
}

func (r *attachmentReadSignal) Read(buf []byte) (int, error) {
	if r.firstRead != nil {
		close(r.firstRead)
		r.firstRead = nil
	}
	return r.ReadCloser.Read(buf)
}

func TestAttachmentReservationRechecksMembershipAndUnlocksBeforeStreaming(t *testing.T) {
	store, db, chat := attachmentAdmissionTestStore(t)
	slot, err := store.AcquireUploadWriter(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = slot.Close() }()
	removeMember := func(ctx context.Context) error {
		_, err := db.ExecContext(ctx, "DELETE FROM history.chat_members WHERE chat_id=$1 AND user_id=$2", chat, userA)
		return err
	}
	if err := store.CheckUpload(t.Context(), chat, userA); err != nil {
		t.Fatal(err)
	}
	if err := removeMember(t.Context()); err != nil {
		t.Fatal(err)
	}
	const content = "sample data"
	if _, err := slot.Upload(t.Context(), chat, userA, "sample.txt", "text/plain", int64(len(content)), io.NopCloser(strings.NewReader(content))); !errors.Is(err, chats.ErrForbidden) {
		t.Fatalf("reservation with no current membership: got %v, want forbidden", err)
	}
	var count int
	if err := db.QueryRowContext(t.Context(), "SELECT count(*) FROM history.attachments").Scan(&count); err != nil || count != 0 {
		t.Fatalf("denied reservation persisted records: count=%d error=%v", count, err)
	}
	if files, err := os.ReadDir(store.Dir); err != nil || len(files) != 0 {
		t.Fatalf("denied reservation persisted files: files=%v error=%v", files, err)
	}

	if _, err := db.ExecContext(t.Context(), "INSERT INTO history.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')", chat, userA); err != nil {
		t.Fatal(err)
	}
	reader, writer := io.Pipe()
	defer func() { _ = writer.Close() }()
	streamStarted := make(chan struct{})
	done := make(chan error, 1)
	streamCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	go func() {
		_, err := slot.Upload(streamCtx, chat, userA, "sample.txt", "text/plain", int64(len(content)), &attachmentReadSignal{reader, streamStarted})
		done <- err
	}()
	select {
	case <-streamStarted:
	case err := <-done:
		t.Fatalf("authorized reservation did not start streaming: %v", err)
	case <-streamCtx.Done():
		t.Fatal("authorized reservation did not start streaming in time")
	}
	updateCtx, stop := context.WithTimeout(t.Context(), time.Second)
	err = removeMember(updateCtx)
	stop()
	if err != nil {
		t.Fatalf("membership removal must not wait for an admitted stream: %v", err)
	}
	if _, err := io.WriteString(writer, content); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("already admitted upload must complete: %v", err)
		}
	case <-streamCtx.Done():
		t.Fatal("already admitted upload did not finish in time")
	}
}

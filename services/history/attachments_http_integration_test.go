package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/attachments"
)

const attachmentChat = "5b43ef2f-76f4-4d15-a5eb-2b46facc0784"
const attachmentOtherChat = "dbee1d3f-4d59-465c-997c-09891f6b6f22"
const attachmentGroupChat = "344d5499-302c-4efa-b80c-501cdd5deae5"

func attachmentTestBody(t *testing.T, name string, payload []byte, extra bool) (*bytes.Buffer, string) {
	t.Helper()
	var body bytes.Buffer
	m := multipart.NewWriter(&body)
	file, err := m.CreateFormFile("file", name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := file.Write(payload); err != nil {
		t.Fatal(err)
	}
	if extra {
		if err := m.WriteField("extra", "not allowed"); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.Close(); err != nil {
		t.Fatal(err)
	}
	return &body, m.FormDataContentType()
}

func requireAttachmentError(t *testing.T, resp *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	var decoded struct {
		Code string `json:"code"`
	}
	if resp.Code != status || json.Unmarshal(resp.Body.Bytes(), &decoded) != nil || decoded.Code != code ||
		resp.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("want %d/%s no-store, got %d from %s (headers: %v)", status, code, resp.Code, resp.Body, resp.Header())
	}
}

func TestAttachmentsHTTPIntegration(t *testing.T) {
	db := historyDatabase(t)
	sql, err := os.ReadFile("migrations/000005_attachments.up.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(t.Context(), string(sql)); err != nil {
		t.Fatal(err)
	}
	for _, entry := range []struct {
		id, kind, user string
	}{
		{attachmentChat, "personal", userA},
		{attachmentOtherChat, "personal", userC},
		{attachmentGroupChat, "group", userA},
	} {
		if _, err := db.ExecContext(t.Context(), "INSERT INTO history.chats(id,type) VALUES($1,$2)", entry.id, entry.kind); err != nil {
			t.Fatal(err)
		}
		if _, err := db.ExecContext(t.Context(), "INSERT INTO history.chat_members(chat_id,user_id,role) VALUES($1,$2,'member'),($1,$3,'member')", entry.id, entry.user, userB); err != nil {
			t.Fatal(err)
		}
	}
	verifier, err := jwtauth.New(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	limits, err := loadAttachmentLimits(func(_, def string) string { return def })
	if err != nil {
		t.Fatal(err)
	}
	store := &attachments.Store{DB: db, Dir: t.TempDir(), Quota: 4 * limits.MaxFileBytes}
	handler := func(limits attachmentLimits) http.Handler {
		routes := newHistoryHTTPRoutes()
		attachmentRoutes(routes.handle, store, limits, verifier)
		return routes.mux
	}
	h := handler(limits)
	tokenA, tokenB, tokenC := historyJWT(t, userA), historyJWT(t, userB), historyJWT(t, userC)
	uploadPath := "/chats/" + attachmentChat + "/attachments"
	request := func(h http.Handler, method, url, token string, body io.Reader, media string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequestWithContext(t.Context(), method, url, body)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if media != "" {
			req.Header.Set("Content-Type", media)
			req.ContentLength = -1 // A chunked request has no file size hint.
		}
		resp := httptest.NewRecorder()
		h.ServeHTTP(resp, req)
		return resp
	}
	upload := func(h http.Handler, url, token, name string, payload []byte, extra bool) *httptest.ResponseRecorder {
		t.Helper()
		body, contentType := attachmentTestBody(t, name, payload, extra)
		return request(h, "POST", url, token, body, contentType)
	}
	decodeUpload := func(resp *httptest.ResponseRecorder, size int64) attachmentUploadResponse {
		t.Helper()
		var result attachmentUploadResponse
		if resp.Code != 201 || resp.Header().Get("Cache-Control") != "no-store" ||
			json.Unmarshal(resp.Body.Bytes(), &result) != nil || result.Attachment.ID == "" ||
			result.Attachment.Size != size || result.ExpiresAt.Before(time.Now().Add(23*time.Hour)) {
			t.Fatalf("invalid upload response: %d %s", resp.Code, resp.Body)
		}
		return result
	}
	countFiles := func() int {
		t.Helper()
		files, err := os.ReadDir(store.Dir)
		if err != nil {
			t.Fatal(err)
		}
		return len(files)
	}
	before := countFiles()
	requireAttachmentError(t, request(h, "GET", "/attachments/limits?token="+tokenA, "", nil, ""), 401, "unauthorized")
	resp := request(h, "GET", "/attachments/limits", tokenA, nil, "")
	var got attachmentLimits
	if resp.Code != 200 || json.Unmarshal(resp.Body.Bytes(), &got) != nil || !got.UploadsEnabled ||
		got.MaxFileBytes != 10485760 || got.MaxFilesPerMessage != 3 || got.MaxMessageBytes != 31457280 ||
		len(got.AllowedMediaTypes) != 5 || resp.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("incorrect limits: %d %s", resp.Code, resp.Body)
	}
	requireAttachmentError(t, request(h, "POST", uploadPath, "", nil, ""), 401, "unauthorized")
	requireAttachmentError(t, request(h, "POST", uploadPath, tokenC, nil, ""), 403, "chat_membership_required")
	requireAttachmentError(t, request(h, "POST", "/chats/"+missing+"/attachments", tokenA, nil, ""), 404, "not_found")
	requireAttachmentError(t, request(h, "POST", "/chats/"+attachmentGroupChat+"/attachments", tokenA, nil, ""), 422, "invalid_attachment_upload")
	requireAttachmentError(t, request(h, "POST", "/chats/bad/attachments", tokenA, nil, ""), 422, "invalid_attachment_upload")
	requireAttachmentError(t, upload(h, uploadPath, tokenA, "empty.txt", nil, false), 422, "invalid_attachment_upload")
	requireAttachmentError(t, upload(h, uploadPath, tokenA, "bad/name.txt", []byte("hello"), false), 422, "invalid_attachment_upload")
	requireAttachmentError(t, upload(h, uploadPath, tokenA, "two.txt", []byte("hello"), true), 422, "invalid_attachment_upload")
	requireAttachmentError(t, upload(h, uploadPath, tokenA, "wrong.pdf", []byte("hello"), false), 415, "unsupported_attachment_type")
	requireAttachmentError(t, upload(h, uploadPath, tokenA, "nul.txt", append(bytes.Repeat([]byte{'a'}, 1024), 0), false), 415, "unsupported_attachment_type")
	requireAttachmentError(t, upload(h, uploadPath, tokenA, "bad-utf8.txt", append(bytes.Repeat([]byte{'a'}, 1024), 0xc2), false), 415, "unsupported_attachment_type")
	if countFiles() != before {
		t.Fatal("invalid uploads left files")
	}

	exact := bytes.Repeat([]byte{'x'}, int(limits.MaxFileBytes)+1)
	decodeUpload(upload(h, uploadPath, tokenA, "exact.txt", exact[:len(exact)-1], false), limits.MaxFileBytes)
	requireAttachmentError(t, upload(h, uploadPath, tokenA, "over.txt", exact, false), 413, "attachment_too_large")
	if countFiles() != before+1 {
		t.Fatal("over-limit upload left files")
	}
	payload := []byte("привет с вложением")
	displayName := "отчёт 1.TXT"
	uploaded := decodeUpload(upload(h, uploadPath, tokenA, displayName, payload, false), int64(len(payload)))
	if uploaded.Attachment.FileName != displayName || uploaded.Attachment.MediaType != "text/plain" {
		t.Fatalf("unexpected metadata: %+v", uploaded.Attachment)
	}
	downloadPath := uploadPath + "/" + uploaded.Attachment.ID
	requireAttachmentError(t, request(h, "GET", downloadPath, "", nil, ""), 401, "unauthorized")
	requireAttachmentError(t, request(h, "GET", uploadPath+"/bad", tokenA, nil, ""), 422, "invalid_attachment_path")
	requireAttachmentError(t, request(h, "GET", downloadPath, tokenA, nil, ""), 404, "attachment_not_found")
	requireAttachmentError(t, request(h, "GET", downloadPath, tokenB, nil, ""), 404, "attachment_not_found")

	// #250 owns message attachment integration. Seed a persisted message and
	// attach through the #248 primitive to exercise the published HTTP GET.
	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	var message string
	if err := tx.QueryRowContext(t.Context(), `
		INSERT INTO history.messages(chat_id,seq,sender_id,client_msg_id,body)
		VALUES($1,1,$2,gen_random_uuid(),'fixture') RETURNING id`, attachmentChat, userA).Scan(&message); err != nil {
		t.Fatal(err)
	}
	ok, err := attachments.Attach(t.Context(), tx, uploaded.Attachment.ID, message, attachmentChat, userA, 0)
	if !ok || err != nil {
		t.Fatalf("attach fixture: %t %v", ok, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	resp = request(h, "GET", downloadPath, tokenB, nil, "")
	disposition := resp.Header().Get("Content-Disposition")
	media, params, mimeErr := mime.ParseMediaType(disposition)
	if resp.Code != 200 || !bytes.Equal(resp.Body.Bytes(), payload) ||
		resp.Header().Get("Content-Type") != "application/octet-stream" || resp.Header().Get("X-Content-Type-Options") != "nosniff" ||
		resp.Header().Get("Cache-Control") != "no-store" || resp.Header().Get("Content-Length") != strconv.Itoa(len(payload)) ||
		mimeErr != nil || media != "attachment" || params["filename"] != displayName || !strings.Contains(disposition, "filename=file.txt; filename*=UTF-8''") {
		t.Fatalf("unexpected download: %d %q %v / %.200s", resp.Code, resp.Body, resp.Header(), mimeErr)
	}
	requireAttachmentError(t, request(h, "GET", downloadPath, tokenC, nil, ""), 404, "attachment_not_found")
	badChat := "/chats/" + attachmentOtherChat + "/attachments/" + uploaded.Attachment.ID
	requireAttachmentError(t, request(h, "GET", badChat, tokenB, nil, ""), 404, "attachment_not_found")

	disabled := limits
	disabled.UploadsEnabled = false
	requireAttachmentError(t, request(handler(disabled), "POST", uploadPath, tokenA, nil, ""), 503, "attachment_uploads_disabled")
	if resp := request(handler(disabled), "GET", downloadPath, tokenB, nil, ""); resp.Code != 200 {
		t.Fatalf("disabling upload also disabled download: %d", resp.Code)
	}
	if _, err := db.ExecContext(t.Context(), "DELETE FROM history.chat_members WHERE chat_id=$1 AND user_id=$2", attachmentChat, userB); err != nil {
		t.Fatal(err)
	}
	requireAttachmentError(t, request(h, "GET", downloadPath, tokenB, nil, ""), 404, "attachment_not_found")

	expectedFiles := countFiles()
	quotaStore := &attachments.Store{DB: db, Dir: store.Dir, Quota: limits.MaxFileBytes + int64(len(payload))}
	quotaRoutes := newHistoryHTTPRoutes()
	attachmentRoutes(quotaRoutes.handle, quotaStore, limits, verifier)
	requireAttachmentError(t, upload(quotaRoutes.mux, uploadPath, tokenA, "quota.txt", []byte("no"), false), 507, "attachment_storage_exhausted")
	assertAttachmentHTTPInterrupted(t, h, uploadPath, tokenA, func() bool {
		var n int
		err := db.QueryRowContext(t.Context(), "SELECT count(*) FROM history.attachments WHERE state='uploading'").Scan(&n)
		if err != nil {
			t.Fatal(err)
		}
		return n != 0
	})
	if countFiles() != expectedFiles {
		t.Fatal("rejected or interrupted upload left files")
	}
}

func assertAttachmentHTTPInterrupted(t *testing.T, h http.Handler, url, token string, uploading func() bool) {
	t.Helper()
	server := httptest.NewServer(h)
	defer server.Close()
	reader, writer := io.Pipe()
	defer func() { _ = writer.Close() }()
	part := multipart.NewWriter(writer)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, server.URL+url, reader)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", part.FormDataContentType())
	req.Header.Set("Authorization", "Bearer "+token)
	written := make(chan error, 1)
	go func() {
		file, err := part.CreateFormFile("file", "interrupted.txt")
		if err == nil {
			_, err = file.Write(bytes.Repeat([]byte{'a'}, 16<<10))
		}
		written <- err
	}()
	done := make(chan error, 1)
	go func() {
		resp, err := server.Client().Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		done <- err
	}()
	select {
	case err := <-written:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("client did not start writing")
	}
	for !uploading() && ctx.Err() == nil {
		time.Sleep(10 * time.Millisecond)
	}
	if ctx.Err() != nil {
		t.Fatal("upload did not reserve space before cancellation")
	}
	cancel()
	_ = writer.Close()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled request returned: %v", err)
	}
	release := time.Now().Add(5 * time.Second)
	for uploading() && time.Now().Before(release) {
		time.Sleep(10 * time.Millisecond)
	}
	if uploading() {
		t.Fatal("cancelled request left an active reservation")
	}
}

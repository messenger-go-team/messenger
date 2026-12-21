package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/attachments"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
)

func attachmentTestConfig(t *testing.T, db *sql.DB) *pgx.ConnConfig {
	t.Helper()
	cfg, err := pgx.ParseConfig(os.Getenv("HISTORY_TEST_DATABASE_URL"))
	if err != nil {
		t.Fatal("invalid HISTORY_TEST_DATABASE_URL")
	}
	if err = db.QueryRowContext(t.Context(), "SELECT current_database()").Scan(&cfg.Database); err != nil {
		t.Fatal(err)
	}
	return cfg
}

func TestHistoryAttachmentReadinessRuntimeRole(t *testing.T) {
	adminDSN := os.Getenv("HISTORY_TEST_DATABASE_URL")
	role := "history_attachment_test_" + strings.ToLower(rand.Text()[:16])
	roleCreated := false
	// Register first so the fixture drops its database and all its grants
	// before we drop the runtime role. The creator need not inherit that role.
	t.Cleanup(func() {
		if !roleCreated {
			return
		}
		cfg, err := pgx.ParseConfig(adminDSN)
		if err != nil {
			t.Error("invalid HISTORY_TEST_DATABASE_URL during role cleanup")
			return
		}
		admin := stdlib.OpenDB(*cfg)
		defer func() { _ = admin.Close() }()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := admin.ExecContext(ctx, "DROP ROLE "+role); err != nil {
			t.Error(err)
		}
	})
	owner := historyDatabaseBeforeAttachments(t)
	applyHistoryMigration(t, owner, "000002_later_entries")
	applyHistoryMigration(t, owner, "000003_public_receipts")
	var canCreateRole bool
	if err := owner.QueryRowContext(t.Context(), "SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname=current_user").Scan(&canCreateRole); err != nil {
		t.Fatal(err)
	}
	if !canCreateRole {
		t.Skip("runtime grant regression requires CREATEROLE on isolated PostgreSQL")
	}
	password := rand.Text()
	exec := func(statement string) {
		t.Helper()
		if _, err := owner.ExecContext(t.Context(), statement); err != nil {
			t.Fatal(err)
		}
	}
	exec("CREATE ROLE " + role + " LOGIN PASSWORD '" + password + "'")
	roleCreated = true
	exec("GRANT USAGE ON SCHEMA history TO " + role)
	exec("GRANT SELECT, INSERT ON history.chats, history.chat_members, history.personal_chat_pairs, history.messages, history.later_entries TO " + role)
	exec("GRANT UPDATE(last_seq) ON history.chats TO " + role)
	exec("GRANT UPDATE(last_read_seq,last_delivered_seq,public_last_read_seq,public_last_delivered_seq) ON history.chat_members TO " + role)
	exec("GRANT UPDATE(id) ON history.messages TO " + role)
	exec("GRANT UPDATE(due_at,state,updated_at) ON history.later_entries TO " + role)

	cfg := attachmentTestConfig(t, owner)
	cfg.User, cfg.Password = role, password
	runtime := stdlib.OpenDB(*cfg)
	t.Cleanup(func() { _ = runtime.Close() })
	dir := t.TempDir()
	store, closeStore := newAttachmentStore(config{AttachmentDir: dir, AttachmentQuota: 1 << 20}, cfg)
	t.Cleanup(closeStore)
	repo := &postgres.Repository{DB: runtime}
	saved := &postgres.LaterRepository{DB: runtime}
	grpcCheck := historyReadiness(repo, saved, nil)
	if err := grpcCheck(t.Context()); err == nil {
		t.Fatal("gRPC readiness must require the attachments schema")
	}

	var ready atomic.Bool
	ready.Store(true)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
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
	handler := newServiceHandlerWithReadiness(&ready, logger, routes, historyReadiness(repo, saved, store))
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	check := func(want int, why string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/readyz", nil)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != want {
			t.Fatalf("%s: readyz = %d, want %d", why, resp.StatusCode, want)
		}
	}

	check(http.StatusServiceUnavailable, "v5 missing")
	applyHistoryMigration(t, owner, "000005_attachments")
	check(http.StatusServiceUnavailable, "attachments schema installed but grants missing")
	exec("GRANT SELECT ON history.attachments TO " + role)
	exec("GRANT UPDATE(message_id,position) ON history.attachments TO " + role)
	check(http.StatusServiceUnavailable, "upload and cleanup grants missing")
	exec("GRANT DELETE ON history.attachments TO " + role)
	exec("GRANT INSERT(chat_id,uploader_id,filename,content_type,size_bytes,reserved_bytes,state) ON history.attachments TO " + role)
	exec("GRANT UPDATE(state,size_bytes,reserved_bytes,expires_at) ON history.attachments TO " + role)
	if err := grpcCheck(t.Context()); err == nil {
		t.Fatal("gRPC readiness must reject v5 even with attachment grants")
	}
	check(http.StatusServiceUnavailable, "v5 cannot save attachment-only messages")
	applyHistoryMigration(t, owner, "000006_attachment_messages")
	if err := grpcCheck(t.Context()); err == nil {
		t.Fatal("gRPC readiness must reject v6 without thumbnail schema")
	}
	check(http.StatusServiceUnavailable, "v8 thumbnail schema missing")
	applyHistoryMigration(t, owner, "000008_attachment_thumbnails")
	applyHistoryMigration(t, owner, "000009_group_membership")
	check(http.StatusServiceUnavailable, "v9 does not have reply column")
	applyHistoryMigration(t, owner, "000010_message_replies")

	// Both health protocols must reject a missing v11 table or either missing grant.
	rpc := &historyHealth{ready: &ready, check: grpcCheck}
	checkInvites := func(wantReady bool, reason string) {
		t.Helper()
		wantHTTP, wantRPC := http.StatusServiceUnavailable, healthpb.HealthCheckResponse_NOT_SERVING
		if wantReady {
			wantHTTP, wantRPC = http.StatusOK, healthpb.HealthCheckResponse_SERVING
		}
		check(wantHTTP, reason)
		response, err := rpc.Check(t.Context(), &healthpb.HealthCheckRequest{})
		if err != nil || response.GetStatus() != wantRPC {
			t.Fatalf("%s: gRPC health = %v, %v; want %s", reason, response, err, wantRPC)
		}
	}

	checkInvites(false, "v11 invitation table missing")
	applyHistoryMigration(t, owner, "000011_group_invite_commands")
	checkInvites(false, "invitation table has no grants")
	exec("GRANT SELECT ON history.group_invite_commands TO " + role)
	checkInvites(false, "invitation INSERT grant missing")
	exec("GRANT INSERT ON history.group_invite_commands TO " + role)
	checkInvites(true, "both invitation grants available")
	exec("REVOKE SELECT ON history.group_invite_commands FROM " + role)
	checkInvites(false, "invitation SELECT grant missing")
	exec("GRANT SELECT ON history.group_invite_commands TO " + role)
	checkInvites(true, "invitation SELECT grant restored")
	exec("REVOKE UPDATE(reserved_bytes) ON history.attachments FROM " + role)
	check(http.StatusServiceUnavailable, "required column grant missing")
	exec("GRANT UPDATE(reserved_bytes) ON history.attachments TO " + role)
	check(http.StatusOK, "required column grant restored")

	if os.Geteuid() != 0 {
		if err := os.Chmod(dir, 0500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(dir, 0700) })
		check(http.StatusServiceUnavailable, "attachment directory not writable")
		if err := os.Chmod(dir, 0700); err != nil {
			t.Fatal(err)
		}
		check(http.StatusOK, "directory access restored")
	}
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 0 {
		t.Fatalf("readiness changed the directory: files=%v error=%v", files, err)
	}
	var records int
	if err := owner.QueryRowContext(t.Context(), "SELECT count(*) FROM history.attachments").Scan(&records); err != nil || records != 0 {
		t.Fatalf("readiness changed attachment metadata: rows=%d error=%v", records, err)
	}
	// The production runtime grants must also allow the reservation's SELECT
	// row locks, not just the non-mutating readiness checks.
	chat := messageChat(t, owner, 0, userA, userB)
	body, media := attachmentTestBody(t, "role-check.txt", []byte("sample content"), false)
	status, response := postAttachmentTestHTTP(t, server, "/chats/"+chat+"/attachments", historyJWT(t, userA), media, body, int64(body.Len()))
	if status != http.StatusCreated {
		t.Fatalf("upload under runtime grants = %d, want 201 (body %s)", status, response)
	}
}

func TestAttachmentDownloadKeepsMetadataCapacity(t *testing.T) {
	db := laterDatabase(t)
	chat, message := laterMessage(t, db)
	store, closeStore := newAttachmentStore(config{AttachmentDir: t.TempDir(), AttachmentQuota: 1 << 20}, attachmentTestConfig(t, db))
	t.Cleanup(closeStore)

	upload := func(filename, payload string) attachments.Metadata {
		t.Helper()
		m, err := store.Upload(t.Context(), chat, userA, filename, "text/plain", int64(len(payload)), io.NopCloser(strings.NewReader(payload)))
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	const payload = "example attachment"
	saved := upload("example.txt", payload)
	expired := upload("expired.txt", "unused")
	if _, err := db.ExecContext(t.Context(), "UPDATE history.attachments SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", expired.ID); err != nil {
		t.Fatal(err)
	}
	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	if ok, err := attachments.Attach(t.Context(), tx, saved.ID, message, chat, userA, 0); err != nil || !ok {
		t.Fatalf("attach test object=%v error=%v", ok, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}

	// Model active streaming sessions by reserving only the production upload
	// pool slots; nothing needs to be sent over the upload route.
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for range store.UploadDB.Stats().MaxOpenConnections {
		conn, err := store.UploadDB.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = conn.Close() }()
	}
	if err := store.CheckUpload(ctx, chat, userB); err != nil {
		t.Fatalf("upload admission must remain available: %v", err)
	}
	if removed, _, err := store.CleanupBatch(ctx); !removed || err != nil {
		t.Fatalf("expired attachment cleanup must remain available: removed=%v error=%v", removed, err)
	}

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
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/chats/"+chat+"/attachments/"+saved.ID, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+historyJWT(t, userB))
	resp, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || string(body) != payload || err != nil {
		t.Fatalf("download must remain available: status=%d body=%q error=%v", resp.StatusCode, body, err)
	}
}

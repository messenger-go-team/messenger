package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
)

type historyTestLogWriter func([]byte) (int, error)

func (w historyTestLogWriter) Write(p []byte) (int, error) { return w(p) }

func TestHistoryAttachmentHealthScope(t *testing.T) {
	db := historyDatabaseBeforeAttachments(t)
	applyHistoryMigration(t, db, "000002_later_entries")
	applyHistoryMigration(t, db, "000003_public_receipts")
	applyHistoryMigration(t, db, "000004_presence_delivery")
	testDB := attachmentTestConfig(t, db).Database
	dsn := os.Getenv("HISTORY_TEST_DATABASE_URL")
	if strings.HasPrefix(dsn, "postgres://") || strings.HasPrefix(dsn, "postgresql://") {
		u, err := url.Parse(dsn)
		if err != nil {
			t.Fatal("invalid HISTORY_TEST_DATABASE_URL")
		}
		q := u.Query()
		q.Del("database")
		q.Set("dbname", testDB)
		u.RawQuery = q.Encode()
		dsn = u.String()
	} else {
		dsn += " dbname=" + testDB
	}

	dir := filepath.Join(t.TempDir(), "attachments")
	opts := map[string]string{
		"HISTORY_DATABASE_URL":    dsn,
		"HISTORY_ATTACHMENTS_DIR": dir,
		"JWT_SECRET":              testSecret,
		"AUTH_INTERNAL_TOKEN":     serviceSecret,
		"HTTP_ADDR":               "127.0.0.1:0",
		"GRPC_ADDR":               "127.0.0.1:0",
		"SHUTDOWN_TIMEOUT":        "3s",
	}
	cfg, err := loadConfig(func(k string) (string, bool) { v, ok := opts[k]; return v, ok })
	if err != nil {
		t.Fatal(err)
	}
	type listeners struct{ http, grpc string }
	started := make(chan listeners, 1)
	writer := historyTestLogWriter(func(line []byte) (int, error) {
		var event map[string]any
		if json.Unmarshal(line, &event) == nil && event["msg"] == "servers listening" {
			web, _ := event["http_addr"].(string)
			rpc, _ := event["grpc_addr"].(string)
			started <- listeners{http: web, grpc: rpc}
		}
		return len(line), nil
	})
	logger := slog.New(slog.NewJSONHandler(writer, nil))
	ctx, stop := context.WithCancel(t.Context())
	finished := make(chan struct{})
	var runErr error
	go func() {
		defer close(finished)
		runErr = run(ctx, cfg, logger)
	}()
	t.Cleanup(func() {
		stop()
		select {
		case <-finished:
			if runErr != nil {
				t.Errorf("History server: %v", runErr)
			}
		case <-time.After(5 * time.Second):
			t.Error("History server did not stop")
		}
	})
	var addr listeners
	select {
	case addr = <-started:
	case <-finished:
		t.Fatalf("History server did not start: %v", runErr)
	case <-time.After(10 * time.Second):
		t.Fatal("History listeners did not start")
	}

	grpcConn, err := grpc.NewClient(addr.grpc, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = grpcConn.Close() })
	rpc := healthpb.NewHealthClient(grpcConn)
	client := &http.Client{Timeout: 5 * time.Second}
	t.Cleanup(client.CloseIdleConnections)
	check := func(wantHTTP int, wantRPC healthpb.HealthCheckResponse_ServingStatus, reason string) {
		t.Helper()
		resp, err := client.Get("http://" + addr.http + "/readyz")
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != wantHTTP {
			t.Fatalf("%s: /readyz = %d, want %d", reason, resp.StatusCode, wantHTTP)
		}
		checkCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		probe := &healthpb.HealthCheckRequest{Service: historyv1.HistoryService_ServiceDesc.ServiceName}
		got, err := rpc.Check(checkCtx, probe)
		if err != nil || got.GetStatus() != wantRPC {
			t.Fatalf("%s: HistoryService gRPC health = %v, %v; want %s", reason, got, err, wantRPC)
		}
	}
	check(http.StatusServiceUnavailable, healthpb.HealthCheckResponse_NOT_SERVING, "attachments schema missing")
	applyHistoryMigration(t, db, "000005_attachments")
	applyHistoryMigration(t, db, "000006_attachment_messages")
	applyHistoryMigration(t, db, "000008_attachment_thumbnails")
	applyHistoryMigration(t, db, "000009_group_membership")
	applyHistoryMigration(t, db, "000010_message_replies")
	check(http.StatusServiceUnavailable, healthpb.HealthCheckResponse_NOT_SERVING, "invitation schema missing")
	applyHistoryMigration(t, db, "000011_group_invite_commands")
	check(http.StatusServiceUnavailable, healthpb.HealthCheckResponse_NOT_SERVING, "group closure schema missing")
	applyHistoryMigration(t, db, "000012_group_owner_exit")
	applyHistoryMigration(t, db, "000013_message_events")
	applyHistoryMigration(t, db, "000014_message_frame_guards")
	check(http.StatusServiceUnavailable, healthpb.HealthCheckResponse_NOT_SERVING, "edit schema missing")
	applyHistoryMigration(t, db, "000015_personal_message_edit")
	check(http.StatusServiceUnavailable, healthpb.HealthCheckResponse_SERVING, "group link schema missing only from HTTP")
	applyHistoryMigration(t, db, groupLinksMigration)
	check(http.StatusOK, healthpb.HealthCheckResponse_SERVING, "current schema and directory available")

	// Replace the configured directory with a regular file, even though its
	// permissions are otherwise writable. The HTTP probe must detect this.
	heldDir := dir + ".previous"
	if err := os.Rename(dir, heldDir); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dir, nil, 0600); err != nil {
		t.Fatal(err)
	}
	check(http.StatusServiceUnavailable, healthpb.HealthCheckResponse_SERVING, "configured attachment path is no longer a directory")
	if err := os.Remove(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(heldDir, dir); err != nil {
		t.Fatal(err)
	}
	check(http.StatusOK, healthpb.HealthCheckResponse_SERVING, "directory restored")
}

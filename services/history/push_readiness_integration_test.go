package main

import (
	"crypto/rand"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
)

func TestWebPushReadinessTracksRoleAndSchema(t *testing.T) {
	db := laterDatabase(t)
	applyHistoryMigration(t, db, "000003_public_receipts")
	var canCreateRole bool
	if err := db.QueryRowContext(t.Context(), "SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname=current_user").Scan(&canCreateRole); err != nil {
		t.Fatal(err)
	}
	if !canCreateRole {
		t.Skip("runtime grant regression requires CREATEROLE on isolated PostgreSQL")
	}
	ctx := t.Context()
	exec := func(statement string) {
		t.Helper()
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	// SET ROLE is scoped to the isolated, single-connection test DB pool.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	role := "history_push_test_" + strings.ToLower(rand.Text()[:16])
	exec("CREATE ROLE " + role + " NOLOGIN")
	t.Cleanup(func() {
		for _, sql := range []string{"RESET ROLE", "DROP OWNED BY " + role, "DROP ROLE " + role} {
			if _, err := db.Exec(sql); err != nil {
				t.Error("clean up isolated role:", err)
			}
		}
	})
	exec("GRANT " + role + " TO CURRENT_USER")
	exec("GRANT USAGE ON SCHEMA history TO " + role)
	exec("GRANT SELECT ON history.group_member_state,history.group_membership_periods TO " + role)
	exec("GRANT EXECUTE ON FUNCTION history.start_group_membership(uuid,uuid,text),history.end_group_membership(uuid,uuid,uuid) TO " + role)
	exec("GRANT SELECT, INSERT ON history.group_invite_commands TO " + role)
	exec("GRANT SELECT ON history.message_events TO " + role)
	exec("GRANT SELECT, INSERT ON history.chats,history.chat_members,history.personal_chat_pairs,history.messages,history.later_entries TO " + role)
	exec("GRANT UPDATE(last_seq) ON history.chats TO " + role)
	exec("GRANT UPDATE(last_read_seq,last_delivered_seq,public_last_read_seq,public_last_delivered_seq) ON history.chat_members TO " + role)
	exec("GRANT UPDATE(id) ON history.messages TO " + role)
	exec("GRANT UPDATE(due_at,state,updated_at) ON history.later_entries TO " + role)
	exec("GRANT SELECT, UPDATE(message_id,position) ON history.attachments TO " + role)
	chat := messageChat(t, db, 0, userA, userB)
	asRole := func(f func()) {
		t.Helper()
		exec("SET ROLE " + role)
		defer exec("RESET ROLE")
		f()
	}

	var ready atomic.Bool
	ready.Store(true)
	off := &postgres.Repository{DB: db}
	on := &postgres.Repository{DB: db, WebPush: true}
	makeCheck := func(repo *postgres.Repository) func(bool) {
		check := historyReadiness(repo, &postgres.LaterRepository{DB: db}, nil)
		handler := newServiceHandlerWithReadiness(&ready, newLogger(io.Discard, "history", slog.LevelInfo), newHistoryHTTPRoutes(), check)
		rpc := &historyHealth{ready: &ready, check: check}
		return func(wantReady bool) {
			t.Helper()
			readyStatus, serving := http.StatusServiceUnavailable, healthpb.HealthCheckResponse_NOT_SERVING
			if wantReady {
				readyStatus, serving = http.StatusOK, healthpb.HealthCheckResponse_SERVING
			}
			for path, want := range map[string]int{"/healthz": http.StatusOK, "/readyz": readyStatus} {
				response := httptest.NewRecorder()
				handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))
				if response.Code != want {
					t.Fatalf("push=%t %s=%d, want %d", repo.WebPush, path, response.Code, want)
				}
			}
			response, err := rpc.Check(ctx, &healthpb.HealthCheckRequest{})
			if err != nil || response.GetStatus() != serving {
				t.Fatalf("push=%t gRPC health=%v, error=%v, want %v", repo.WebPush, response, err, serving)
			}
		}
	}
	checkOff, checkOn := makeCheck(off), makeCheck(on)
	save := func(repo *postgres.Repository, clientID string) (string, error) {
		t.Helper()
		saved, err := repo.Save(ctx, messages.Input{ChatID: chat, SenderID: userA, ClientID: clientID, Body: "test"})
		return saved.ID, err
	}
	asRole(func() {
		checkOff(true)
		checkOn(false)
		if _, err := save(off, userA); err != nil {
			t.Fatal("disabled feature gated v6 saves", err)
		}
	})
	applyHistoryMigration(t, db, "000007_web_push")
	asRole(func() {
		checkOff(true)
		checkOn(false)
	})
	exec("GRANT SELECT,INSERT,UPDATE,DELETE ON history.push_subscriptions,history.push_outbox TO " + role)
	exec("INSERT INTO history.push_subscriptions(user_id,session_id,endpoint,auth_secret,p256dh) VALUES ('" + userB + "','" + userB + "','https://fcm.googleapis.com/fcm/send/readiness','stub','stub')")
	var pushedID string
	asRole(func() {
		checkOn(true)
		var err error
		pushedID, err = save(on, userB)
		if err != nil {
			t.Fatal("push readiness approved a role that cannot enqueue", err)
		}
	})
	var rows int
	if err := db.QueryRowContext(ctx, "SELECT count(*) FROM history.push_outbox WHERE message_id=$1", pushedID).Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("expected a queued event, found %d: %v", rows, err)
	}

	exec("REVOKE INSERT ON history.push_outbox FROM " + role)
	asRole(func() {
		checkOn(false)
		checkOff(true)
		if _, err := save(on, userC); err == nil {
			t.Fatal("missing outbox grant did not fail the enabled save")
		}
		if _, err := save(off, userC); err != nil {
			t.Fatal("disabled save depended on queue grant", err)
		}
	})
	exec("GRANT INSERT ON history.push_outbox TO " + role)
	exec("ALTER TABLE history.push_subscriptions RENAME COLUMN auth_secret TO unavailable_auth_secret")
	asRole(func() { checkOn(false) })
	exec("ALTER TABLE history.push_subscriptions RENAME COLUMN unavailable_auth_secret TO auth_secret")
	asRole(func() { checkOn(true) })
}

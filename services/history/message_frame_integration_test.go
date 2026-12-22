//go:build linux

package main

import (
	"bytes"
	"context"
	"database/sql"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/internal/frameguard"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

func TestMessageFrameAuthorityPostgresAndGRPC(t *testing.T) {
	db := historyDatabase(t)
	applyHistoryMigration(t, db, "000014_message_frame_guards")
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	run := func(q string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	store := newFrameRoleFixture(t, db)
	if err := store.Ready(ctx); err != postgres.ErrFrameUnavailable {
		t.Fatalf("disabled gate readiness: %v", err)
	}
	run("UPDATE history.message_frame_gate SET enabled=true")
	if err := store.Ready(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Admission.ExecContext(ctx, "DELETE FROM history.message_frame_lanes"); err == nil {
		t.Fatal("runtime can directly change open grants")
	}
	repo := &postgres.Repository{DB: db}
	chat := messageChat(t, db, 0, userA, userB)
	save := func(body string) messages.Saved {
		t.Helper()
		m, err := repo.Save(ctx, messages.Input{ChatID: chat, SenderID: userA, ClientID: messageKey(t), Body: body})
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	first, next := save("before edit"), save("private test")
	rootDir, installation, id := t.TempDir(), messageKey(t), messageKey(t)
	if err := os.WriteFile(filepath.Join(rootDir, frameguard.AnchorName), []byte(installation+"\n"), 0400); err != nil {
		t.Fatal(err)
	}
	root, err := frameguard.Open(rootDir, installation)
	if err == frameguard.ErrUnsupported {
		t.Skip("guarded integration requires a local ext4/XFS temporary directory")
	}
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = root.Close() }()
	owner, err := root.Create(id)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if owner != nil {
			_ = owner.Close()
		}
	}()
	server, addr := grpc.NewServer(), frameTCP(t)
	t.Cleanup(server.Stop)
	token, cap := strings.Repeat("12", 32), strings.Repeat("23", 32)
	service := &messageEventsGRPC{root: root, store: store, token: token}
	historyv1.RegisterMessageEventServiceServer(server, service)
	var ready atomic.Bool
	ready.Store(true)
	healthpb.RegisterHealthServer(server, &historyHealth{ready: &ready, check: service.ready})
	web := httptest.NewServer(newServiceHandlerWithReadiness(&ready, newLogger(io.Discard, "history", 0), newHistoryHTTPRoutes(), service.ready))
	t.Cleanup(web.Close)

	go func() { _ = server.Serve(addr) }()
	cc, err := grpc.NewClient(addr.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cc.Close() })
	rpc := historyv1.NewMessageEventServiceClient(cc)
	health := healthpb.NewHealthClient(cc)
	checkReady := func(wantHTTP int, wantGRPC healthpb.HealthCheckResponse_ServingStatus) {
		t.Helper()
		res, e := web.Client().Get(web.URL + "/readyz")
		if e != nil {
			t.Fatal(e)
		}
		_ = res.Body.Close()
		if res.StatusCode != wantHTTP {
			t.Fatalf("HTTP ready=%d want %d", res.StatusCode, wantHTTP)
		}
		got, e := health.Check(ctx, &healthpb.HealthCheckRequest{Service: historyv1.HistoryService_ServiceDesc.ServiceName})
		if e != nil || got.GetStatus() != wantGRPC {
			t.Fatalf("gRPC ready=%s want %s: %v", got.GetStatus(), wantGRPC, e)
		}
	}
	checkReady(http.StatusOK, healthpb.HealthCheckResponse_SERVING)
	for _, ddl := range [][2]string{
		{"ALTER TABLE history.message_frame_lanes RENAME TO displaced_lanes", "ALTER TABLE history.displaced_lanes RENAME TO message_frame_lanes"},
		{"DROP INDEX history.message_frame_open_idx", "CREATE INDEX message_frame_open_idx ON history.message_frame_lanes(chat_id,message_id,viewer_id) WHERE chat_id IS NOT NULL"},
		{"ALTER TABLE history.message_mutation_events DISABLE TRIGGER message_frame_mutation_guard", "ALTER TABLE history.message_mutation_events ENABLE TRIGGER message_frame_mutation_guard"},
		{"DROP TRIGGER message_frame_period_guard ON history.group_membership_periods", "CREATE TRIGGER message_frame_period_guard BEFORE DELETE OR UPDATE OF chat_id,user_id,membership_id,joined_after_seq,left_through_seq ON history.group_membership_periods FOR EACH ROW EXECUTE FUNCTION history.guard_message_frame_change()"},
	} {
		run(ddl[0])
		checkReady(http.StatusServiceUnavailable, healthpb.HealthCheckResponse_NOT_SERVING)
		run(ddl[1])
		checkReady(http.StatusOK, healthpb.HealthCheckResponse_SERVING)
	}

	serviceCtx := metadata.NewOutgoingContext(ctx, metadata.Pairs(frameguard.ServiceHeader, token))
	ownerCtx := metadata.AppendToOutgoingContext(serviceCtx, frameguard.OwnerHeader, cap)
	wrongCtx := metadata.AppendToOutgoingContext(serviceCtx, frameguard.OwnerHeader, strings.Repeat("34", 32))
	expect := func(err error, code codes.Code) {
		t.Helper()
		if status.Code(err) != code {
			t.Fatalf("Got %v, want %s", err, code)
		}
	}
	stamp := root.Identity()
	registration := &historyv1.RegisterFrameOwnerRequest{OwnerId: id, InstallationId: stamp.Installation, BootId: stamp.Boot, RootDevice: stamp.Device, RootInode: stamp.Inode, OwnerDevice: owner.Device, OwnerInode: owner.Inode}
	var runtimeRole string
	if e := store.Admission.QueryRowContext(ctx, "SELECT current_user").Scan(&runtimeRole); e != nil {
		t.Fatal(e)
	}
	if !strings.HasPrefix(runtimeRole, "frame_test_") {
		t.Fatal("unexpected fixture runtime role")
	}
	// The catalog probe verifies actual EXECUTE without giving the runtime
	// direct rights to the durable lease tables.
	run("REVOKE EXECUTE ON FUNCTION history.message_frame_pending(uuid,uuid) FROM " + runtimeRole)
	checkReady(http.StatusServiceUnavailable, healthpb.HealthCheckResponse_NOT_SERVING)
	run("GRANT EXECUTE ON FUNCTION history.message_frame_pending(uuid,uuid) TO " + runtimeRole)
	checkReady(http.StatusOK, healthpb.HealthCheckResponse_SERVING)

	checkRegistration := func(c context.Context, req *historyv1.RegisterFrameOwnerRequest, code codes.Code, notAttempted bool) {
		t.Helper()
		var trailers metadata.MD
		_, e := rpc.RegisterFrameOwner(c, req, grpc.Trailer(&trailers))
		expect(e, code)
		marks := trailers.Get(frameguard.RegistrationOutcomeTrailer)
		if notAttempted && (len(marks) != 1 || marks[0] != frameguard.RegistrationNotAttempted) ||
			!notAttempted && len(marks) != 0 {
			t.Fatalf("unexpected proof of no registration for %s: %v", code, marks)
		}
	}
	checkRegistration(ctx, registration, codes.Unauthenticated, true)
	checkRegistration(metadata.AppendToOutgoingContext(ownerCtx, frameguard.ServiceHeader, token), registration, codes.Unauthenticated, true)
	checkRegistration(serviceCtx, registration, codes.PermissionDenied, true)
	noWitness := &historyv1.RegisterFrameOwnerRequest{OwnerId: messageKey(t), InstallationId: stamp.Installation, BootId: stamp.Boot, RootDevice: stamp.Device, RootInode: stamp.Inode, OwnerDevice: owner.Device, OwnerInode: owner.Inode}
	checkRegistration(ownerCtx, noWitness, codes.FailedPrecondition, true)
	run("REVOKE EXECUTE ON FUNCTION history.message_frame_enabled() FROM " + runtimeRole)
	checkRegistration(ownerCtx, registration, codes.Unavailable, true)
	run("GRANT EXECUTE ON FUNCTION history.message_frame_enabled() TO " + runtimeRole)
	checkRegistration(ownerCtx, registration, codes.OK, false)
	checkOwner := func(c context.Context, code codes.Code) {
		t.Helper()
		_, e := rpc.CheckFrameOwner(c, &historyv1.CheckFrameOwnerRequest{
			OwnerId: id, OwnerDevice: owner.Device, OwnerInode: owner.Inode,
		})
		expect(e, code)
	}
	checkOwner(ownerCtx, codes.OK)
	checkOwner(wrongCtx, codes.Unavailable)
	checkOwner(serviceCtx, codes.PermissionDenied)
	checkOwner(ctx, codes.Unauthenticated)

	checkRegistration(wrongCtx, registration, codes.Unavailable, false)
	_, err = rpc.MutateMessage(serviceCtx, &historyv1.MutateMessageRequest{})
	expect(err, codes.Unimplemented)

	acquire := func(c context.Context, slot int32, generation, seq int64, view string, code codes.Code) *historyv1.GetMessageEventResponse {
		t.Helper()
		got, err := rpc.AcquireMessageFrame(c, &historyv1.AcquireMessageFrameRequest{Lane: &historyv1.FrameLane{OwnerId: id, Slot: slot, Generation: generation}, Reference: &historyv1.GetMessageEventRequest{ChatId: chat, RequesterId: view, Seq: seq}})
		expect(err, code)
		return got.GetProjection()
	}
	closeLane := func(c context.Context, slot int32, generation int64, code codes.Code) {
		t.Helper()
		_, err := rpc.CloseMessageFrame(c, &historyv1.CloseMessageFrameRequest{Lane: &historyv1.FrameLane{OwnerId: id, Slot: slot, Generation: generation}})
		expect(err, code)
	}
	// The same already connected gRPC client had a working admission.
	// Abnormal DDL must refuse the next one independently of HTTP/Health.
	acquire(ownerCtx, 6, 1, first.Seq, userB, codes.OK)
	closeLane(ownerCtx, 6, 1, codes.OK)
	run("ALTER TABLE history.message_mutation_events DISABLE TRIGGER message_frame_mutation_guard")
	checkOwner(ownerCtx, codes.Unavailable)
	acquire(ownerCtx, 6, 2, first.Seq, userB, codes.Unavailable)
	run("ALTER TABLE history.message_mutation_events ENABLE TRIGGER message_frame_mutation_guard")
	run("DROP TRIGGER message_frame_legacy_member_guard ON history.chat_members")
	acquire(ownerCtx, 6, 2, first.Seq, userB, codes.Unavailable)
	run("CREATE TRIGGER message_frame_legacy_member_guard BEFORE DELETE OR UPDATE OF chat_id,user_id ON history.chat_members FOR EACH ROW EXECUTE FUNCTION history.guard_message_frame_change()")
	checkOwner(ownerCtx, codes.OK)
	acquire(ownerCtx, 6, 2, first.Seq, userB, codes.OK)
	closeLane(ownerCtx, 6, 2, codes.OK)

	// A caller already inside the short admission transaction owns table
	// locks which conflict with trigger-changing DDL, even as the role
	// lacks direct UPDATE rights on the guard tables.
	schemaTx, err := store.Admission.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = schemaTx.Rollback() }()
	var held bool
	if e := schemaTx.QueryRowContext(ctx, "SELECT history.lock_message_frame_schema()").Scan(&held); e != nil || !held {
		t.Fatal(held, e)
	}
	ddl, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ddl.Rollback() }()
	if _, e := ddl.ExecContext(ctx, "SET LOCAL lock_timeout='50ms'"); e != nil {
		t.Fatal(e)
	}
	_, err = ddl.ExecContext(ctx, "ALTER TABLE history.chat_members DISABLE TRIGGER message_frame_legacy_member_guard")
	checkMessageEventError(t, err, "55P03")
	if err := ddl.Rollback(); err != nil {
		t.Fatal(err)
	}
	if err := schemaTx.Rollback(); err != nil {
		t.Fatal(err)
	}

	command := func(q interface {
		QueryRowContext(context.Context, string, ...any) *sql.Row
	}, msg messages.Saved, actor, kind, key string) (int64, error) {
		t.Helper()
		var seq int64
		var dup bool
		err := q.QueryRowContext(ctx, recordMessageMutationSQL, chat, msg.ID, actor, key, kind, bytes.Repeat([]byte{41}, 32)).Scan(&seq, &dup)
		if err == nil && dup {
			t.Fatal("unexpected duplicate")
		}
		return seq, err
	}
	closeLane(ownerCtx, 2, 1, codes.OK) // Close reaches primary before a lost/delayed Acquire.
	acquire(ownerCtx, 2, 1, first.Seq, userB, codes.Unavailable)
	acquire(ownerCtx, 2, 3, first.Seq, userB, codes.Unavailable)
	acquire(ownerCtx, 2, 2, first.Seq, userC, codes.NotFound)
	acquire(wrongCtx, 2, 2, first.Seq, userB, codes.Unavailable)
	out := acquire(ownerCtx, 1, 1, first.Seq, userB, codes.OK)
	if out.GetCreated().GetBody() != "before edit" || out.GetEvent().GetMessageId() != first.ID {
		t.Fatal(out)
	}
	closeLane(wrongCtx, 1, 1, codes.Unavailable)
	_, err = command(db, first, userA, "message.edited", messageKey(t))
	checkMessageEventError(t, err, "55P03")
	_, err = db.ExecContext(ctx, "DELETE FROM history.chat_members WHERE chat_id=$1 AND user_id=$2", chat, userB)
	checkMessageEventError(t, err, "55P03")

	// Queue priority behind a real shared PostgreSQL lock. An additional
	// concurrent shared try must not overtake that queued exclusive request.
	shared, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = shared.Rollback() }()
	if _, err := shared.ExecContext(ctx, `SELECT pg_advisory_xact_lock_shared(139,hashtext(($1::uuid)::text))`, chat); err != nil {
		t.Fatal(err)
	}
	queued := make(chan error, 1)
	queuePriority := postgres.NewFramePriority(db)
	go func() {
		queued <- queuePriority.Run(ctx, chat, func(context.Context, *sql.Conn) error { return nil })
	}()
	waitForFrameLock(t, db, chat, false)
	acquire(ownerCtx, 3, 1, next.Seq, userA, codes.Unavailable)
	if err := shared.Commit(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-queued:
		// The outstanding durable grant is still open, so the callback must
		// not become allowed even after the physical shared lock is gone.
		if err == nil {
			t.Fatal("priority wait ignored durable grant")
		}
	case <-time.After(time.Second):
		t.Fatal("priority waiter did not abandon its bounded budget")
	}
	// Hold a real writer scheduling lock while a durable lane remains open.
	prio := postgres.NewFramePriority(db)
	waiter := make(chan error, 1)
	editSeq := make(chan int64, 1)
	key := messageKey(t)
	go func() {
		waiter <- prio.Run(ctx, chat, func(c context.Context, conn *sql.Conn) error {
			tx, e := conn.BeginTx(c, nil)
			if e != nil {
				return e
			}
			defer func() { _ = tx.Rollback() }()
			var n int64
			var dup bool
			if e = tx.QueryRowContext(c, recordMessageMutationSQL, chat, first.ID, userA, key, "message.edited", bytes.Repeat([]byte{41}, 32)).Scan(&n, &dup); e != nil {
				return e
			}
			if _, e = tx.ExecContext(c, "UPDATE history.messages SET body='replacement' WHERE chat_id=$1 AND id=$2", chat, first.ID); e != nil {
				return e
			}
			if e = tx.Commit(); e == nil {
				editSeq <- n
			}
			return e
		})
	}()
	waitForFrameLock(t, db, chat, true)
	acquire(ownerCtx, 3, 1, next.Seq, userA, codes.Unavailable) // no admissions starving the writer
	closeLane(ownerCtx, 1, 1, codes.OK)                         // even while the waiting session occupies the admission pool
	if err := <-waiter; err != nil {
		t.Fatal(err)
	}
	seq := <-editSeq
	acquire(ownerCtx, 3, 1, first.Seq, userB, codes.NotFound) // commit first, previous body never handed off
	out = acquire(ownerCtx, 3, 1, seq, userB, codes.OK)
	if out.GetCreated() != nil || out.GetEvent().GetKind() != historyv1.MessageEventKind_MESSAGE_EVENT_KIND_EDITED {
		t.Fatal(out)
	}
	closeLane(ownerCtx, 3, 1, codes.OK)
	hidden, err := command(db, next, userA, "message.hidden", messageKey(t))
	if err != nil {
		t.Fatal(err)
	}
	acquire(ownerCtx, 2, 2, hidden, userB, codes.NotFound)
	acquire(ownerCtx, 2, 2, next.Seq, userA, codes.NotFound)
	out = acquire(ownerCtx, 2, 2, hidden, userA, codes.OK)
	if out.GetCreated() != nil {
		t.Fatal(out)
	}
	closeLane(ownerCtx, 2, 1, codes.OK) // stale close cannot clear generation 2
	_, err = command(db, next, userA, "message.deleted", messageKey(t))
	checkMessageEventError(t, err, "55P03")
	if err := owner.Close(); err != nil {
		t.Fatal(err)
	}
	owner = nil
	proof, err := root.Probe(id, stamp, registration.GetOwnerDevice(), registration.GetOwnerInode())
	if err != nil || proof == nil {
		t.Fatal(proof, err)
	}
	if err := store.Retire(ctx, postgres.FrameOwner{ID: id, Identity: stamp, OwnerDevice: registration.GetOwnerDevice(), OwnerInode: registration.GetOwnerInode()}); err != nil {
		t.Fatal(err)
	}
	if err := proof.Close(); err != nil {
		t.Fatal(err)
	}
	acquire(ownerCtx, 4, 1, next.Seq, userB, codes.Unavailable)
	closeLane(ownerCtx, 2, 2, codes.Unavailable)
	if _, err := command(db, next, userA, "message.deleted", messageKey(t)); err != nil {
		t.Fatal(err)
	}
	acquire(ownerCtx, 5, 1, next.Seq, userB, codes.Unavailable)
	_, err = rpc.GetMessageEvent(serviceCtx, &historyv1.GetMessageEventRequest{ChatId: chat, Seq: next.Seq, RequesterId: userB})
	expect(err, codes.NotFound)
}

func frameTCP(t *testing.T) net.Listener {
	t.Helper()
	l, e := net.Listen("tcp", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { _ = l.Close() })
	return l
}

func waitForFrameLock(t *testing.T, db *sql.DB, chat string, granted bool) {
	t.Helper()
	deadline := time.Now().Add(150 * time.Millisecond)
	for time.Now().Before(deadline) {
		var found bool
		if err := db.QueryRowContext(t.Context(), `SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory'
   AND classid=139 AND objsubid=2 AND objid::bigint=(hashtext(($1::uuid)::text)::bigint & 4294967295)
   AND mode='ExclusiveLock' AND granted=$2)`, chat, granted).Scan(&found); err != nil {
			t.Fatal(err)
		}
		if found {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("did not observe writer lock, granted=%v", granted)
}

func newFrameRoleFixture(t *testing.T, db *sql.DB) postgres.FrameStore {
	t.Helper()
	ctx := t.Context()
	run := func(query string) {
		t.Helper()
		if _, err := db.ExecContext(ctx, query); err != nil {
			t.Fatal(err)
		}
	}
	t.Helper()
	var name string
	if err := db.QueryRowContext(ctx, "SELECT current_database()").Scan(&name); err != nil {
		t.Fatal(err)
	}
	role := "frame_test_" + strings.ReplaceAll(messageKey(t), "-", "")
	run("CREATE ROLE " + role + " LOGIN PASSWORD 'isolated-test-only'")
	t.Cleanup(func() {
		if _, err := db.ExecContext(context.Background(), "DROP OWNED BY "+role+"; DROP ROLE "+role); err != nil {
			t.Error(err)
		}
	})
	run("GRANT USAGE ON SCHEMA history TO " + role)
	run("GRANT SELECT ON history.message_events, history.messages, history.chats, history.chat_members, history.group_member_state, history.group_membership_periods, history.attachments TO " + role)
	run("GRANT EXECUTE ON FUNCTION history.message_frame_enabled(), history.register_message_frame_owner(uuid,uuid,uuid,bigint,bigint,bigint,bigint,bytea), history.open_message_frame(uuid,bytea,smallint,bigint,uuid,uuid,uuid), history.close_message_frame(uuid,bytea,smallint,bigint), history.active_message_frame_owners(uuid), history.retire_message_frame_owner(uuid,uuid,uuid,bigint,bigint,bigint,bigint), history.message_frame_pending(uuid,uuid), history.lock_message_frame_schema(), history.message_frame_owner_ready(uuid,uuid,uuid,bigint,bigint,bigint,bigint,bytea) TO " + role)
	raw := os.Getenv("HISTORY_TEST_DATABASE_URL")
	return testFrameRolePools(t, raw, name, role)
}

func testFrameRolePools(t *testing.T, raw, name, role string) postgres.FrameStore {
	t.Helper()
	cfg, err := pgx.ParseConfig(raw)
	if err != nil {
		t.Fatal("invalid fixture database URL")
	}
	cfg.Database, cfg.User, cfg.Password = name, role, "isolated-test-only"
	admission, terminal := stdlib.OpenDB(*cfg), stdlib.OpenDB(*cfg)
	admission.SetMaxOpenConns(2)
	terminal.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = admission.Close(); _ = terminal.Close() })
	return postgres.FrameStore{Admission: admission, Terminal: terminal}
}

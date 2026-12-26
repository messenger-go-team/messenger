//go:build linux

package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/jackc/pgx/v5/pgconn"
	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/internal/frameguard"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	"github.com/redis/go-redis/v9"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/status"
)

// Only the future delete writer (#311) is modeled. Edits go through the
// production History handler and restricted role, as do projections and grants.
type frameMutationFixture struct {
	*messageEventsGRPC
	priority *postgres.FramePriority
}

func (f frameMutationFixture) MutateMessage(ctx context.Context, r *historyv1.MutateMessageRequest) (*historyv1.MutateMessageResponse, error) {
	if err := f.authenticate(ctx); err != nil {
		return nil, err
	}
	if _, isDelete := r.GetAction().(*historyv1.MutateMessageRequest_DeleteForAll); !isDelete {
		return f.messageEventsGRPC.MutateMessage(ctx, r)
	}
	const kind, result = "message.deleted", historyv1.MessageEventKind_MESSAGE_EVENT_KIND_DELETED
	var seq, position int64
	var duplicate bool
	fp := sha256.Sum256([]byte(kind + "\x00" + r.GetMessageId() + "\x00" + r.GetEditBody()))
	err := f.priority.Run(ctx, r.GetChatId(), func(c context.Context, conn *sql.Conn) error {
		tx, e := conn.BeginTx(c, nil)
		if e != nil {
			return e
		}
		defer func() { _ = tx.Rollback() }()
		if e = tx.QueryRowContext(c, recordMessageMutationSQL, r.GetChatId(), r.GetMessageId(), r.GetActorId(), r.GetCommandId(), kind, fp[:]).Scan(&seq, &duplicate); e != nil {
			return e
		}
		if e = tx.QueryRowContext(c, "SELECT seq FROM history.messages WHERE chat_id=$1 AND id=$2", r.GetChatId(), r.GetMessageId()).Scan(&position); e != nil {
			return e
		}
		return tx.Commit()
	})
	if err != nil {
		var pg *pgconn.PgError
		if errors.As(err, &pg) && pg.Code == "42501" {
			return nil, status.Error(codes.PermissionDenied, "fixture owner required")
		}
		if errors.As(err, &pg) && pg.Code == "P0266" {
			return nil, status.Error(codes.AlreadyExists, "fixture key reused")
		}
		return nil, status.Error(codes.Unavailable, "fixture commit not confirmed")
	}
	return &historyv1.MutateMessageResponse{Event: &historyv1.MessageEvent{ChatId: r.GetChatId(), MessageId: r.GetMessageId(), MessageSeq: position, Seq: seq, Kind: result}, Duplicate: duplicate}, nil
}

// Presence is outside this regression. Mount the real membership handler
// without starting its independent presence scheduler/ACL.
type frameMembershipRPCFixture struct {
	historyv1.UnimplementedHistoryServiceServer
	history *historyGRPC
}

func (f frameMembershipRPCFixture) GetChatMembers(ctx context.Context, r *historyv1.GetChatMembersRequest) (*historyv1.GetChatMembersResponse, error) {
	return f.history.GetChatMembers(ctx, r)
}

func (f frameMembershipRPCFixture) AdvanceReceipt(ctx context.Context, r *historyv1.AdvanceReceiptRequest) (*historyv1.AdvanceReceiptResponse, error) {
	return f.history.AdvanceReceipt(ctx, r)
}

type publicFrame308 struct {
	Type    string
	ID      string
	Payload map[string]any
}

func TestMessageFramePublicMutationsThroughTwoChatReplicas(t *testing.T) {
	raw := os.Getenv("CHAT_TEST_REDIS_URL")
	if raw == "" {
		t.Skip("requires isolated CHAT_TEST_REDIS_URL")
	}
	options, err := redis.ParseURL(raw)
	if err != nil {
		t.Fatal("invalid fixture Redis URL")
	}
	kv := redis.NewClient(options)
	t.Cleanup(func() { _ = kv.Close() })
	db := historyDatabase(t)
	applyHistoryMigration(t, db, "000002_later_entries")
	applyHistoryMigration(t, db, "000003_public_receipts")
	applyHistoryMigration(t, db, "000014_message_frame_guards")
	applyHistoryMigration(t, db, "000015_personal_message_edit")
	applyHistoryMigration(t, db, groupLinksMigration)
	store, editRepo := editRuntimeFixture(t, db)
	groupExec(t, db, "UPDATE history.message_edit_gate SET enabled=true")
	// Match the guarded History listener's production pool size. Prewarm the
	// four slots because this test triggers all four sockets in one instant.
	store.Admission.SetMaxOpenConns(4)
	store.Admission.SetMaxIdleConns(4)
	store.Terminal.SetMaxOpenConns(2)
	warm := make([]*sql.Conn, 0, 4)
	for range 4 {
		c, err := store.Admission.Conn(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		warm = append(warm, c)
	}
	for _, c := range warm {
		_ = c.Close()
	}

	dir, install, token, prefix := filepath.Join(t.TempDir(), "witness"), messageKey(t), strings.Repeat("07", 32), "chat308-public-"+messageKey(t)
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(t.TempDir(), "chat-a-parent")
	if err := os.Symlink(filepath.Dir(dir), alias); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, frameguard.AnchorName), []byte(install+"\n"), 0400); err != nil {
		t.Fatal(err)
	}
	root, err := frameguard.Open(dir, install)
	if err == frameguard.ErrUnsupported {
		t.Skip("requires local ext4/XFS")
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = root.Close() })
	chat := messageChat(t, db, 0, userA, userB)
	repo := &postgres.Repository{DB: db}
	save := func(body string) messages.Saved {
		t.Helper()
		m, err := repo.Save(t.Context(), messages.Input{ChatID: chat, SenderID: userA, ClientID: messageKey(t), Body: body})
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	target, barrier := save("original"), save("other")
	svc := &messageEventsGRPC{root: root, store: store, token: token, edits: editRepo}
	l := frameTCP(t)
	grpcAddr := l.Addr().String()
	var ready atomic.Bool
	ready.Store(true)
	membership := frameMembershipRPCFixture{history: &historyGRPC{repo: editRepo, receipts: editRepo}}
	var loseRegistration, replaceRegistrationResponse atomic.Bool
	committedRegistration := make(chan *historyv1.RegisterFrameOwnerRequest, 1)
	startHistory := func(listener net.Listener, guarded bool, onReady func(context.Context) error) *grpc.Server {
		t.Helper()
		server := grpc.NewServer(grpc.UnaryInterceptor(func(ctx context.Context, r any, i *grpc.UnaryServerInfo, handler grpc.UnaryHandler) (any, error) {
			out, e := handler(ctx, r)
			if e == nil && i.FullMethod == historyv1.MessageEventService_RegisterFrameOwner_FullMethodName {
				if loseRegistration.Swap(false) {
					// The handler committed in PostgreSQL. Lose the response.
					committedRegistration <- r.(*historyv1.RegisterFrameOwnerRequest)
					<-ctx.Done()
					return nil, status.FromContextError(ctx.Err()).Err()
				}
				if replaceRegistrationResponse.Swap(false) {
					// An unrelated RPC failure status is not a no-write
					// receipt: the exact owner has already committed.
					committedRegistration <- r.(*historyv1.RegisterFrameOwnerRequest)
					return nil, status.Error(codes.Unauthenticated, "injected status after commit")
				}
			}
			return out, e
		}))
		t.Cleanup(server.Stop)
		healthpb.RegisterHealthServer(server, &historyHealth{ready: &ready, check: onReady, guarded: guarded})
		historyv1.RegisterHistoryServiceServer(server, membership)
		if guarded {
			historyv1.RegisterMessageEventServiceServer(server, frameMutationFixture{messageEventsGRPC: svc, priority: postgres.NewFramePriority(db)})
		}
		go func() { _ = server.Serve(listener) }()
		return server
	}
	guarded := startHistory(l, true, svc.ready)

	bin := filepath.Join(t.TempDir(), "chat-fixture")
	build := exec.CommandContext(t.Context(), "go", "build", "-o", bin, "./services/chat")
	build.Dir = "../.."
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build Chat fixture: %v: %s", err, out)
	}
	const origin = "http://localhost:5173"
	chatConfig := func(witnessPath string) map[string]string {
		return map[string]string{
			"HTTP_ADDR": "127.0.0.1:0", "HISTORY_GRPC_ADDR": grpcAddr, "JWT_SECRET": testSecret,
			"WS_ALLOWED_ORIGINS": origin, "CHAT_BROKER": "redis", "REDIS_URL": raw, "REDIS_CHANNEL_PREFIX": prefix,
			"MESSAGE_FRAME_ROOT": witnessPath, "MESSAGE_FRAME_INSTALLATION_ID": install, "MESSAGE_FRAME_TOKEN": token,
		}
	}
	expectStartupFailure := func(cfg map[string]string, want string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 6*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, bin)
		cmd.Env = guardedFixtureEnv(cfg)
		if out, err := cmd.CombinedOutput(); err == nil || ctx.Err() != nil ||
			!strings.Contains(string(out), want) || strings.Contains(string(out), "server listening") {
			t.Fatalf("expected unready startup with %q: %v: %s", want, err, out)
		}
	}
	assertNoRegistration := func(witnessPath string) {
		t.Helper()
		var count int
		err := db.QueryRowContext(t.Context(), "SELECT count(*) FROM history.message_frame_owners").Scan(&count)
		if err != nil || count != 0 {
			t.Fatalf("definitively rejected startup registered an owner: %d, %v", count, err)
		}
		files, err := os.ReadDir(witnessPath)
		if err != nil || len(files) != 1 || files[0].Name() != frameguard.AnchorName {
			t.Fatalf("definitively rejected startup left orphan witness files: %v, %v", files, err)
		}
	}
	expectStartupFailure(chatConfig(dir), "guarded frame owner registration not attempted")
	assertNoRegistration(dir) // definitively disabled database gate
	if _, err := db.ExecContext(t.Context(), "UPDATE history.message_frame_gate SET enabled=true"); err != nil {
		t.Fatal(err)
	}
	badToken := chatConfig(dir)
	badToken["MESSAGE_FRAME_TOKEN"] = strings.Repeat("08", 32)
	for range 5 {
		expectStartupFailure(badToken, "guarded frame owner registration")
	}
	assertNoRegistration(dir)

	otherDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(otherDir, frameguard.AnchorName), []byte(install+"\n"), 0400); err != nil {
		t.Fatal(err)
	}
	expectStartupFailure(chatConfig(otherDir), "guarded frame owner registration not attempted")
	assertNoRegistration(otherDir) // same installation UUID, different directory inode
	assertNoRegistration(dir)

	start := func(witnessPath string) string {
		t.Helper()
		return startGuardedChatFixture(t, bin, chatConfig(witnessPath))
	}
	addrA, addrB := start(filepath.Join(alias, filepath.Base(dir))), start(dir)
	proxy := func(addr string) *httptest.Server {
		t.Helper()
		target, err := url.Parse("http://" + addr)
		if err != nil {
			t.Fatal(err)
		}
		server := httptest.NewTLSServer(httputil.NewSingleHostReverseProxy(target))
		t.Cleanup(server.Close)
		return server
	}
	tlsIngress := map[string]*httptest.Server{addrA: proxy(addrA), addrB: proxy(addrB)}
	dial := func(addr, user string) *websocket.Conn {
		t.Helper()
		edge := tlsIngress[addr]
		h := http.Header{"Origin": []string{origin}}
		d := websocket.Dialer{HandshakeTimeout: 3 * time.Second, Subprotocols: []string{"messenger.v1", "bearer." + historyJWT(t, user)},
			TLSClientConfig: edge.Client().Transport.(*http.Transport).TLSClientConfig.Clone()}
		c, r, e := d.DialContext(t.Context(), "wss"+strings.TrimPrefix(edge.URL, "https")+"/ws", h)
		if e != nil {
			if r != nil {
				_ = r.Body.Close()
			}
			t.Fatal(e)
		}
		if r.StatusCode != http.StatusSwitchingProtocols || c.Subprotocol() != "messenger.v1" {
			t.Fatal(r.StatusCode, c.Subprotocol())
		}
		t.Cleanup(func() { _ = c.Close() })
		return c
	}
	originTab, authorCross, recipientLocal, recipientCross, outsider := dial(addrA, userA), dial(addrB, userA), dial(addrA, userB), dial(addrB, userB), dial(addrB, userC)
	channel := func(user string) string { return prefix + ":user:" + user }
	watch := kv.Subscribe(t.Context(), channel(userA), channel(userB), channel(userC))
	defer func() { _ = watch.Close() }()
	for range 3 {
		if _, err := watch.Receive(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	subCtx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	for {
		subs, e := kv.PubSubNumSub(subCtx, channel(userA), channel(userB), channel(userC)).Result()
		if e != nil {
			t.Fatal(e)
		}
		if subs[channel(userA)] == 3 && subs[channel(userB)] == 3 && subs[channel(userC)] == 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	write := func(c *websocket.Conn, action, command, messageID, body string) string {
		t.Helper()
		id := messageKey(t)
		fields := map[string]any{"chat_id": chat, "command_id": command, "message_id": messageID}
		if action == "edit" {
			fields["body"] = body
		}
		if e := c.WriteJSON(map[string]any{"type": "message." + action, "id": id, "ts": time.Now().UTC(), "payload": fields}); e != nil {
			t.Fatal(e)
		}
		return id
	}
	read := func(c *websocket.Conn) publicFrame308 {
		t.Helper()
		if e := c.SetReadDeadline(time.Now().Add(3 * time.Second)); e != nil {
			t.Fatal(e)
		}
		var out publicFrame308
		if e := c.ReadJSON(&out); e != nil {
			t.Fatalf("expected delivery from Chat: %v", e)
		}
		return out
	}
	denied := write(recipientCross, "edit", messageKey(t), target.ID, "foreign edit")
	if f := read(recipientCross); f.Type != "error" || f.ID != denied || f.Payload["code"] != "forbidden" {
		t.Fatal(f)
	}
	denied = write(outsider, "delete", messageKey(t), target.ID, "")
	if f := read(outsider); f.Type != "error" || f.ID != denied || f.Payload["code"] != "forbidden" {
		t.Fatal(f)
	}
	check := func(f publicFrame308, kind string, seq int64, m messages.Saved, ackID, key string) {
		t.Helper()
		if f.Payload["chat_id"] != chat || f.Payload["message_id"] != m.ID || f.Payload["seq"] != float64(seq) || f.Payload["message_seq"] != float64(m.Seq) {
			t.Fatal(f)
		}
		if ackID == "" {
			if f.Type != kind || len(f.Payload) != 4 {
				t.Fatal(f)
			}
		} else if f.Type != "message.mutation_ack" || f.ID != ackID || f.Payload["command_id"] != key || f.Payload["type"] != kind || len(f.Payload) != 6 {
			t.Fatal(f)
		}
	}
	references := func(seq int64) {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		defer cancel()
		seen := map[string]bool{}
		for range 2 {
			item, e := watch.ReceiveMessage(ctx)
			if e != nil {
				t.Fatalf("expected public Redis publication: %v", e)
			}
			var evt publicFrame308
			e = json.Unmarshal([]byte(item.Payload), &evt)
			if e != nil || evt.Type != "internal.message_event.v1" || len(evt.Payload) != 2 || evt.Payload["chat_id"] != chat || evt.Payload["seq"] != float64(seq) ||
				(item.Channel != channel(userA) && item.Channel != channel(userB)) || seen[item.Channel] {
				t.Fatal("unexpected, repeated or leaked Redis publication", item.Channel, item.Payload, e)
			}
			seen[item.Channel] = true
		}
	}
	deliver := func(action, kind, key string, seq int64, m messages.Saved, body string) {
		t.Helper()
		id := write(originTab, action, key, m.ID, body)
		references(seq)
		first := read(originTab)
		if first.Type == "error" {
			t.Fatalf("first %s result rejected: %+v", action, first)
		}
		second := read(originTab)
		if second.Type == "message.mutation_ack" {
			first, second = second, first
		}
		check(first, kind, seq, m, id, key)
		check(second, kind, seq, m, "", "")
		for _, c := range []*websocket.Conn{authorCross, recipientLocal, recipientCross} {
			check(read(c), kind, seq, m, "", "")
		}
		// Isolate each measured publication wave. Database-close retries and
		// admission/writer contention have a separate real PostgreSQL test.
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		defer cancel()
		for {
			var outstanding bool
			if err := db.QueryRowContext(ctx, "SELECT history.message_frame_pending($1,NULL)", chat).Scan(&outstanding); err != nil {
				t.Fatal(err)
			}
			if !outstanding {
				break
			}
			time.Sleep(time.Millisecond)
		}
	}
	editKey, deleteKey := messageKey(t), messageKey(t)
	deliver("edit", "message.edited", editKey, 3, target, "replacement")
	groupExec(t, db, "UPDATE history.message_edit_gate SET enabled=false")
	writeReceipt := func(c *websocket.Conn, kind string, seq any) string {
		t.Helper()
		id := messageKey(t)
		if err := c.WriteJSON(map[string]any{"type": kind, "id": id, "ts": time.Now().UTC(),
			"payload": map[string]any{"chat_id": chat, "seq": seq}}); err != nil {
			t.Fatal(err)
		}
		return id
	}
	for _, kind := range []string{"message.delivered", "message.read"} {
		id := writeReceipt(recipientCross, kind, 3)
		if f := read(recipientCross); f.Type != "error" || f.ID != id ||
			f.Payload["code"] != "invalid_seq" || f.Payload["retryable"] != false {
			t.Fatalf("mutation number accepted as receipt position: %+v", f)
		}
	}
	for _, pos := range []any{3, -1, json.Number("9223372036854775808")} {
		id := writeReceipt(outsider, "message.read", pos)
		if f := read(outsider); f.Type != "error" || f.ID != id ||
			f.Payload["code"] != "forbidden" || f.Payload["retryable"] != false {
			t.Fatalf("receipt position classified before membership: %+v", f)
		}
	}
	checkPrivateReceipt(t, db, chat, userB, 0, 0)
	var publicRead, publicDelivered int64
	if err := db.QueryRowContext(t.Context(), `SELECT public_last_read_seq,public_last_delivered_seq
 FROM history.chat_members WHERE chat_id=$1 AND user_id=$2`, chat, userB).Scan(&publicRead, &publicDelivered); err != nil ||
		publicRead != 0 || publicDelivered != 0 {
		t.Fatal(publicRead, publicDelivered, err)
	}
	writeReceipt(recipientCross, "message.delivered", target.Seq)
	// This successful fan-out fences any earlier publication: both Redis
	// channels and all four sockets must see this receipt first.
	validReceipt := func(f publicFrame308) bool {
		return f.Type == "message.delivered" && f.Payload["chat_id"] == chat &&
			f.Payload["seq"] == float64(target.Seq) && f.Payload["user_id"] == userB
	}
	receiptCtx, stopReceipts := context.WithTimeout(t.Context(), 3*time.Second)
	defer stopReceipts()
	receiptChannels := map[string]bool{}
	for range 2 {
		m, err := watch.ReceiveMessage(receiptCtx)
		if err != nil {
			t.Fatal(err)
		}
		var f publicFrame308
		if err := json.Unmarshal([]byte(m.Payload), &f); err != nil || !validReceipt(f) ||
			(m.Channel != channel(userA) && m.Channel != channel(userB)) || receiptChannels[m.Channel] {
			t.Fatalf("unexpected receipt publication: %s %s: %v", m.Channel, m.Payload, err)
		}
		receiptChannels[m.Channel] = true
	}
	for _, c := range []*websocket.Conn{originTab, authorCross, recipientLocal, recipientCross} {
		if f := read(c); !validReceipt(f) {
			t.Fatalf("incorrect receipt after rejecting mutation position: %+v", f)
		}
	}
	retry := write(originTab, "edit", editKey, target.ID, "replacement")
	check(read(originTab), "message.edited", 3, target, retry, editKey)
	retry = write(originTab, "edit", editKey, target.ID, "different")
	if f := read(originTab); f.Type != "error" || f.ID != retry || f.Payload["code"] != "idempotency_conflict" {
		t.Fatal(f)
	}
	retry = write(originTab, "edit", messageKey(t), target.ID, "write closed")
	if f := read(originTab); f.Type != "error" || f.ID != retry || f.Payload["code"] != "unsupported_type" {
		t.Fatal(f)
	}
	groupExec(t, db, "UPDATE history.message_edit_gate SET enabled=true")
	// The next command runs after the edit retry on the same socket. It
	// fences both recipient Redis channels, so a replay cannot hide as noise.
	deliver("delete", "message.deleted", deleteKey, 4, target, "")
	retry = write(originTab, "delete", deleteKey, target.ID, "")
	check(read(originTab), "message.deleted", 4, target, retry, deleteKey)
	deliver("edit", "message.edited", messageKey(t), 5, barrier, "fence")
	// Lose only Chat A's configured path. History and Chat B still see the
	// same real directory/inodes, and Redis and ordinary History stay up.
	waitReady := func(addr string, want int, predicate func() bool) {
		t.Helper()
		probe := http.Client{Timeout: time.Second}
		var last int
		for until := time.Now().Add(8 * time.Second); time.Now().Before(until); time.Sleep(60 * time.Millisecond) {
			r, e := probe.Get("http://" + addr + "/readyz")
			if e == nil {
				last = r.StatusCode
				_ = r.Body.Close()
			}
			if last == want && (predicate == nil || predicate()) {
				return
			}
		}
		t.Fatalf("Chat %s readiness last=%d want=%d", addr, last, want)
	}
	expectUnavailableWS := func(addr string) {
		t.Helper()
		d := websocket.Dialer{HandshakeTimeout: 3 * time.Second, Subprotocols: []string{"messenger.v1", "bearer." + historyJWT(t, userA)}}
		c, r, e := d.DialContext(t.Context(), "ws://"+addr+"/ws", http.Header{"Origin": []string{origin}})
		if c != nil {
			_ = c.Close()
		}
		if r != nil && r.Body != nil {
			_ = r.Body.Close()
		}
		if e == nil || r == nil || r.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("guarded WS should refuse HTTP 101: match=%v error=%v", r != nil && r.StatusCode == http.StatusServiceUnavailable, e)
		}
	}
	lost := alias + "-lost"
	if err := os.Rename(alias, lost); err != nil {
		t.Fatal(err)
	}
	waitReady(addrA, http.StatusServiceUnavailable, nil)
	waitReady(addrB, http.StatusOK, nil)
	expectUnavailableWS(addrA)
	if err := os.Rename(lost, alias); err != nil {
		t.Fatal(err)
	}
	waitReady(addrA, http.StatusOK, nil)
	restored := dial(addrA, userA)
	_ = restored.Close()

	// Switch the actual gRPC socket to a legacy process without the guard
	// service. Wait until it has successfully answered generic Chat health:
	// a disconnected peer alone would not prove the protocol mismatch.
	guarded.Stop()
	rebind := func() net.Listener {
		t.Helper()
		l, err := net.Listen("tcp", grpcAddr)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = l.Close() })
		return l
	}
	var legacyChecks atomic.Int64
	legacy := startHistory(rebind(), false, func(context.Context) error { legacyChecks.Add(1); return nil })
	legacyHealth, err := grpc.NewClient(grpcAddr, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = legacyHealth.Close() })
	probeCtx, cancelProbe := context.WithTimeout(t.Context(), 3*time.Second)
	legacyResult, err := healthpb.NewHealthClient(legacyHealth).Check(probeCtx, &healthpb.HealthCheckRequest{
		Service: historyv1.HistoryService_ServiceDesc.ServiceName,
	}, grpc.WaitForReady(true))
	cancelProbe()
	if err != nil || legacyResult.GetStatus() != healthpb.HealthCheckResponse_SERVING || legacyChecks.Load() == 0 {
		t.Fatalf("legacy History did not answer a successful health probe: %v, %v", legacyResult, err)
	}
	waitReady(addrA, http.StatusServiceUnavailable, nil)
	expectUnavailableWS(addrA)
	legacy.Stop()
	startHistory(rebind(), true, svc.ready)
	waitReady(addrA, http.StatusOK, nil)
	restored = dial(addrA, userA)
	_ = restored.Close()

	// A third Chat process loses the reply after real SQL commit. It must
	// exit unready and leave the identical inode for the History reaper.
	verifyCommittedWitness := func() {
		t.Helper()
		select {
		case registration := <-committedRegistration:
			var persisted bool
			err := db.QueryRowContext(t.Context(), `SELECT NOT retired AND owner_device=$2 AND owner_inode=$3
				FROM history.message_frame_owners WHERE owner_id=$1`, registration.GetOwnerId(), registration.GetOwnerDevice(), registration.GetOwnerInode()).Scan(&persisted)
			if err != nil || !persisted {
				t.Fatal("the losing registration must have committed", persisted, err)
			}
			proof, err := root.Probe(registration.GetOwnerId(), root.Identity(), registration.GetOwnerDevice(), registration.GetOwnerInode())
			if proof == nil || err != nil {
				t.Fatalf("unknown result removed the exact committed witness: %v, %v", proof, err)
			}
			_ = proof.Close()
		default:
			t.Fatal("response was not lost or replaced after a recorded commit")
		}
	}
	loseRegistration.Store(true)
	expectStartupFailure(chatConfig(dir), "guarded frame owner registration")
	verifyCommittedWitness()
	replaceRegistrationResponse.Store(true)
	expectStartupFailure(chatConfig(dir), "guarded frame owner registration")
	verifyCommittedWitness()

	var edits, deletes int
	if err := db.QueryRowContext(t.Context(), `SELECT count(*) FILTER(WHERE kind='message.edited'),count(*) FILTER(WHERE kind='message.deleted') FROM history.message_events WHERE chat_id=$1 AND message_id=$2`, chat, target.ID).Scan(&edits, &deletes); err != nil || edits != 1 || deletes != 1 {
		t.Fatal("duplicate/denied requests changed persisted history", edits, deletes, err)
	}
}

func startGuardedChatFixture(t *testing.T, bin string, overrides map[string]string) string {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	cmd := exec.CommandContext(ctx, bin)
	cmd.Env = guardedFixtureEnv(overrides)
	stdout, e := cmd.StdoutPipe()
	if e != nil {
		cancel()
		t.Fatal(e)
	}
	cmd.Stderr = io.Discard
	if e := cmd.Start(); e != nil {
		cancel()
		t.Fatal(e)
	}
	t.Cleanup(func() { cancel(); _ = cmd.Wait() })
	listening := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		found := false
		for sc.Scan() {
			if found {
				continue
			}
			var line struct{ Msg, Addr string }
			if json.Unmarshal(sc.Bytes(), &line) == nil && line.Msg == "server listening" {
				listening <- line.Addr
				found = true
			}
		}
		if !found {
			listening <- ""
		}
	}()
	var addr string
	select {
	case addr = <-listening:
		if addr == "" {
			t.Fatal("guarded Chat exited before listen")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("guarded Chat did not listen")
	}
	probe := &http.Client{Timeout: time.Second}
	url := (&url.URL{Scheme: "http", Host: addr, Path: "/readyz"}).String()
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		rsp, err := probe.Get(url)
		if err == nil {
			_ = rsp.Body.Close()
			if rsp.StatusCode == http.StatusOK {
				return addr
			}
		}
	}
	t.Fatalf("guarded Chat at %s did not become ready", addr)
	return ""
}

func guardedFixtureEnv(overrides map[string]string) []string {
	env := append([]string(nil), os.Environ()...)
	for k, v := range overrides {
		env = append(env, k+"="+v)
	}
	return env
}

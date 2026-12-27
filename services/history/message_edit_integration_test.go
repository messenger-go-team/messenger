//go:build linux

package main

import (
	"context"
	"database/sql"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5/stdlib"
	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/internal/frameguard"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
)

func editRuntimeFixture(t *testing.T, db *sql.DB) (postgres.FrameStore, *postgres.Repository) {
	t.Helper()
	store := newFrameRoleFixture(t, db)
	var role string
	if err := store.Admission.QueryRowContext(t.Context(), "SELECT quote_ident(current_user)").Scan(&role); err != nil {
		t.Fatal(err)
	}
	for _, query := range []string{
		"GRANT INSERT ON history.messages TO " + role,
		"GRANT UPDATE(last_seq) ON history.chats TO " + role,
		"GRANT UPDATE(last_read_seq,last_delivered_seq,public_last_read_seq,public_last_delivered_seq) ON history.chat_members TO " + role,
		"GRANT UPDATE(id) ON history.messages TO " + role,
		"GRANT UPDATE(message_id,position) ON history.attachments TO " + role,
		"GRANT SELECT, INSERT, UPDATE ON history.later_entries TO " + role,
		"GRANT EXECUTE ON FUNCTION history.message_edit_enabled(),history.message_edit_frame_pending(uuid,uuid),history.check_original_personal_send(uuid,uuid,uuid,text,uuid,uuid[]),history.edit_personal_message(uuid,uuid,uuid,uuid,text,boolean) TO " + role,
	} {
		groupExec(t, db, query)
	}
	cfg := attachmentTestConfig(t, db)
	cfg.User, cfg.Password = role, "isolated-test-only"
	// A deployment can configure asynchronous writes as its role default.
	// An acknowledged edit still has to request a synchronous commit.
	cfg.RuntimeParams["synchronous_commit"] = "off"
	priorityDB := stdlib.OpenDB(*cfg)
	priorityDB.SetMaxOpenConns(2)
	t.Cleanup(func() { _ = priorityDB.Close() })
	return store, &postgres.Repository{DB: store.Admission, FramePriority: postgres.NewFramePriority(priorityDB), CheckEditedSendReplay: true}
}

func TestPersonalMessageEditRealGRPCAndHTTP(t *testing.T) {
	db := historyDatabase(t)
	applyHistoryMigration(t, db, "000002_later_entries")
	applyHistoryMigration(t, db, "000003_public_receipts")
	applyHistoryMigration(t, db, "000007_web_push")
	applyHistoryMigration(t, db, "000014_message_frame_guards")
	chat := messageChat(t, db, 50, userA, userB)
	legacy := &postgres.Repository{DB: db}
	save := func(repo *postgres.Repository, in messages.Input) messages.Saved {
		t.Helper()
		got, err := repo.Save(t.Context(), in)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	base := save(legacy, messages.Input{ChatID: chat, ClientID: messageKey(t), SenderID: userA, Body: "first"})
	ids := []string{messageKey(t), messageKey(t)}
	for _, file := range ids {
		groupExec(t, db, `INSERT INTO history.attachments
 (id,chat_id,uploader_id,filename,content_type,size_bytes,reserved_bytes,state,expires_at)
 VALUES($1,$2,$3,'sample.txt','text/plain',1,0,'ready',clock_timestamp()+interval '1 hour')`, file, chat, userA)
	}
	original := messages.Input{ChatID: chat, SenderID: userA, ClientID: messageKey(t), Body: "original-caption",
		ReplyToMessageID: base.ID, AttachmentIDs: ids}
	target := save(legacy, original)
	groupExec(t, db, "UPDATE history.messages SET created_at='2001-01-01' WHERE id=$1", target.ID)
	target = save(legacy, original)
	quote := save(legacy, messages.Input{ChatID: chat, SenderID: userB, ClientID: messageKey(t), Body: "last message", ReplyToMessageID: target.ID})
	otherChat := messageChat(t, db, 0, userA, userC)
	other := save(legacy, messages.Input{ChatID: otherChat, SenderID: userA, ClientID: messageKey(t), Body: "other"})
	group, err := legacy.CreateGroup(t.Context(), userA, "closed", "fixture")
	if err != nil {
		t.Fatal(err)
	}
	groupMessage := messageKey(t)
	groupExec(t, db, "UPDATE history.chats SET last_seq=1 WHERE id=$1", group.ID)
	groupExec(t, db, `INSERT INTO history.messages(id,chat_id,sender_id,client_msg_id,seq,body)
 VALUES($1,$2,$3,gen_random_uuid(),1,'group text')`, groupMessage, group.ID, userA)
	applyHistoryMigration(t, db, "000015_personal_message_edit")
	applyHistoryMigration(t, db, groupLinksMigration)
	store, repo := editRuntimeFixture(t, db)
	if err := repo.MessageEditsReady(t.Context()); err != nil {
		t.Fatal(err)
	}
	for _, denied := range []string{
		"SELECT * FROM history.message_original_send_fingerprints",
		"UPDATE history.message_edit_gate SET enabled=true",
		"UPDATE history.messages SET body='bypass'",
		"INSERT INTO history.message_mutation_events(chat_id) VALUES (gen_random_uuid())",
	} {
		_, err := repo.DB.ExecContext(t.Context(), denied)
		checkMessageEventError(t, err, "42501")
	}
	groupExec(t, db, "UPDATE history.message_frame_gate SET enabled=true")
	dir, install := t.TempDir(), messageKey(t)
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
	token := strings.Repeat("12", 32)
	var loseResponse atomic.Bool
	server := grpc.NewServer(grpc.UnaryInterceptor(func(ctx context.Context, req any, info *grpc.UnaryServerInfo, next grpc.UnaryHandler) (any, error) {
		out, err := next(ctx, req)
		if err == nil && info.FullMethod == historyv1.MessageEventService_MutateMessage_FullMethodName && loseResponse.Swap(false) {
			return nil, status.Error(codes.DeadlineExceeded, "simulated loss after actual commit")
		}
		return out, err
	}))
	t.Cleanup(server.Stop)
	listener := frameTCP(t)
	historyv1.RegisterMessageEventServiceServer(server, &messageEventsGRPC{root: root, store: store, token: token, edits: repo})
	historyv1.RegisterHistoryServiceServer(server, &historyGRPC{repo: repo, messages: messages.New(repo)})
	go func() { _ = server.Serve(listener) }()
	cc, err := grpc.NewClient(listener.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cc.Close() })
	rpc, sendRPC := historyv1.NewMessageEventServiceClient(cc), historyv1.NewHistoryServiceClient(cc)
	serviceCtx := metadata.NewOutgoingContext(t.Context(), metadata.Pairs(frameguard.ServiceHeader, token))
	key := messageKey(t)
	req := func(room, message, actor, command, body string) *historyv1.MutateMessageRequest {
		return &historyv1.MutateMessageRequest{ChatId: room, MessageId: message, ActorId: actor, CommandId: command,
			Action: &historyv1.MutateMessageRequest_EditBody{EditBody: body}}
	}
	mutate := func(in *historyv1.MutateMessageRequest, want codes.Code) *historyv1.MutateMessageResponse {
		t.Helper()
		out, err := rpc.MutateMessage(serviceCtx, in)
		if status.Code(err) != want || (want != codes.OK && out != nil) {
			t.Fatalf("mutation code %v, want %s", err, want)
		}
		return out
	}
	checkDB := func(number, edits, originals int64) {
		t.Helper()
		var seq, n, originalCount int64
		err := db.QueryRowContext(t.Context(), `SELECT last_seq,
 (SELECT count(*) FROM history.message_mutation_events WHERE chat_id=$1 AND kind='message.edited'),
 (SELECT count(*) FROM history.message_original_send_fingerprints f JOIN history.messages m ON f.message_id=m.id WHERE m.chat_id=$1)
 FROM history.chats WHERE id=$1`, chat).Scan(&seq, &n, &originalCount)
		if err != nil || seq != number || n != edits || originalCount != originals {
			t.Fatal(seq, n, originalCount, err)
		}
	}
	edit := req(chat, target.ID, userA, key, "  revised-caption 🙂  ")
	if _, err := rpc.MutateMessage(t.Context(), edit); status.Code(err) != codes.Unauthenticated {
		t.Fatal(err)
	}
	mutate(edit, codes.Unimplemented)
	checkDB(53, 0, 0)
	groupExec(t, db, "UPDATE history.message_edit_gate SET enabled=true")
	mutate(req(chat, target.ID, userB, messageKey(t), "foreign"), codes.PermissionDenied)
	mutate(req(chat, target.ID, userC, messageKey(t), "out of chat"), codes.PermissionDenied)
	mutate(req(chat, other.ID, userA, messageKey(t), "wrong chat"), codes.PermissionDenied)
	mutate(req(chat, missing, userA, messageKey(t), "missing"), codes.PermissionDenied)
	mutate(req(group.ID, groupMessage, userA, messageKey(t), "group"), codes.PermissionDenied)
	mutate(req(chat, target.ID, userA, strings.Replace(missing, "-4111-", "-5111-", 1), "bad key"), codes.InvalidArgument)
	mutate(req(chat, base.ID, userA, messageKey(t), ""), codes.InvalidArgument)
	for _, invalid := range []string{"\u2000\u0085", "\x00", strings.Repeat("🙂", 4097)} {
		mutate(req(chat, target.ID, userA, messageKey(t), invalid), codes.InvalidArgument)
	}
	mutate(&historyv1.MutateMessageRequest{ChatId: chat, MessageId: target.ID, ActorId: userA, CommandId: key,
		Action: &historyv1.MutateMessageRequest_DeleteForAll{DeleteForAll: &emptypb.Empty{}}}, codes.Unimplemented)
	checkDB(53, 0, 0)

	// A real admitted old frame holds the write before commit. No timeout
	// can infer delivery or release its durable admission.
	ownerID := messageKey(t)
	owner, err := root.Create(ownerID)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = owner.Close() })
	ownerCtx := metadata.AppendToOutgoingContext(serviceCtx, frameguard.OwnerHeader, strings.Repeat("07", 32))
	stamp := root.Identity()
	_, err = rpc.RegisterFrameOwner(ownerCtx, &historyv1.RegisterFrameOwnerRequest{
		OwnerId: ownerID, InstallationId: stamp.Installation, BootId: stamp.Boot, RootDevice: stamp.Device,
		RootInode: stamp.Inode, OwnerDevice: owner.Device, OwnerInode: owner.Inode,
	})
	if err != nil {
		t.Fatal(err)
	}
	lane := &historyv1.FrameLane{OwnerId: ownerID, Slot: 1, Generation: 1}
	grant, err := rpc.AcquireMessageFrame(ownerCtx, &historyv1.AcquireMessageFrameRequest{Lane: lane,
		Reference: &historyv1.GetMessageEventRequest{ChatId: chat, Seq: target.Seq, RequesterId: userB}})
	if err != nil || grant.GetProjection().GetCreated().GetBody() != original.Body {
		t.Fatal(grant, err)
	}
	mutate(edit, codes.Unavailable)
	checkDB(53, 0, 0)
	if _, err := rpc.CloseMessageFrame(ownerCtx, &historyv1.CloseMessageFrameRequest{Lane: lane}); err != nil {
		t.Fatal(err)
	}

	groupExec(t, db, `CREATE TABLE public.test309_wal(where_at pg_lsn, commit_mode text);
 CREATE FUNCTION public.test309_stamp_wal() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp AS $$
 BEGIN
    INSERT INTO public.test309_wal SELECT pg_current_wal_insert_lsn(),current_setting('synchronous_commit');
    RETURN NEW;
 END $$;
 CREATE TRIGGER test309_wal AFTER UPDATE OF body ON history.messages
 FOR EACH ROW EXECUTE FUNCTION public.test309_stamp_wal()`)
	loseResponse.Store(true)
	mutate(edit, codes.DeadlineExceeded)
	// Check before any owner transaction can flush the edit's WAL incidentally.
	var commitMode string
	var flushed bool
	if err := db.QueryRowContext(t.Context(), `SELECT commit_mode,where_at <= pg_current_wal_flush_lsn()
 FROM public.test309_wal`).Scan(&commitMode, &flushed); err != nil || commitMode != "on" || !flushed {
		t.Fatal("committed edit must flush WAL even with synchronous_commit=off role default", commitMode, flushed, err)
	}
	groupExec(t, db, "DROP TRIGGER test309_wal ON history.messages")
	groupExec(t, db, "UPDATE history.message_edit_gate SET enabled=false")
	first := mutate(edit, codes.OK)
	if !first.GetDuplicate() || first.GetEvent().GetSeq() != 54 || first.GetEvent().GetMessageSeq() != 52 ||
		first.GetEvent().GetMessageId() != target.ID || first.GetEvent().GetKind() != historyv1.MessageEventKind_MESSAGE_EVENT_KIND_EDITED {
		t.Fatal(first)
	}
	checkDB(54, 1, 1)
	mutate(req(chat, target.ID, userA, key, "different text"), codes.AlreadyExists)
	mutate(req(chat, base.ID, userA, key, edit.GetEditBody()), codes.AlreadyExists)
	mutate(req(chat, target.ID, userA, messageKey(t), "gate closed"), codes.Unimplemented)
	checkDB(54, 1, 1)
	groupExec(t, db, "UPDATE history.message_edit_gate SET enabled=true")

	f := newGroupsFixture(t, db, repo.DB)
	path := "/chats/" + chat
	get := func(route string) []byte {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, f.web.URL+route, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+historyJWT(t, userB))
		resp, err := f.web.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		body, err := io.ReadAll(resp.Body)
		if err != nil || resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Cache-Control"), "no-store") {
			t.Fatal(resp.StatusCode, string(body), err)
		}
		return body
	}
	found := decodeEventRead[reading.SearchPage](t, get(path+"/messages/search?q=revised-caption"))
	stale := decodeEventRead[reading.SearchPage](t, get(path+"/messages/search?q=original-caption"))
	if len(found.Messages) != 1 || found.Messages[0].ID != target.ID || found.Messages[0].Body != edit.GetEditBody() ||
		found.Messages[0].Seq != 52 || len(stale.Messages) != 0 {
		t.Fatal(found, stale)
	}
	snapshot := decodeEventRead[reading.Snapshot](t, get(path+"/message-snapshot"))
	if snapshot.SnapshotSeq != 54 || snapshot.LastMessageSeq != 53 || len(snapshot.Items) != 3 ||
		snapshot.Items[1].EditedAt == nil || snapshot.Items[1].VersionSeq != 54 || snapshot.Items[1].Message.Seq != 52 {
		t.Fatal(snapshot)
	}
	p := decodeEventRead[reading.EventPage](t, get(path+"/message-events?after_seq=53"))
	if len(p.Events) != 1 || p.Events[0].Seq != 54 || p.Events[0].State.Message.Body != edit.GetEditBody() ||
		p.Events[0].State.EditedAt == nil || !p.Events[0].State.EditedAt.Equal(*snapshot.Items[1].EditedAt) {
		t.Fatal(p)
	}
	for _, route := range []string{path + "/messages", contextPath(chat, quote.ID) + "?include_reply_quote=true"} {
		raw := string(get(route))
		if !strings.Contains(raw, "revised-caption") || strings.Contains(raw, "original-caption") {
			t.Fatal(route, raw)
		}
	}
	if _, err := rpc.AcquireMessageFrame(ownerCtx, &historyv1.AcquireMessageFrameRequest{
		Lane:      &historyv1.FrameLane{OwnerId: ownerID, Slot: 1, Generation: 2},
		Reference: &historyv1.GetMessageEventRequest{ChatId: chat, Seq: target.Seq, RequesterId: userB},
	}); status.Code(err) != codes.NotFound {
		t.Fatal("late creation admitted old caption", err)
	}
	var cursors, pushes int
	if err := db.QueryRowContext(t.Context(), `SELECT
 (SELECT count(*) FROM history.chat_members WHERE chat_id=$1 AND
  (last_read_seq<>0 OR last_delivered_seq<>0 OR public_last_read_seq<>0 OR public_last_delivered_seq<>0)),
 (SELECT count(*) FROM history.push_outbox)`, chat).Scan(&cursors, &pushes); err != nil || cursors != 0 || pushes != 0 {
		t.Fatal(cursors, pushes, err)
	}

	// A second independent edit changes the current body, but the first
	// receipt and the ordered original send fingerprint never change.
	empty := req(chat, target.ID, userA, messageKey(t), "")
	if out := mutate(empty, codes.OK); out.GetDuplicate() || out.GetEvent().GetSeq() != 55 {
		t.Fatal(out)
	}
	if out := mutate(edit, codes.OK); !out.GetDuplicate() || out.GetEvent().GetSeq() != 54 {
		t.Fatal(out)
	}
	if replay := save(repo, original); !replay.Duplicate || !reflect.DeepEqual(replay, target) {
		t.Fatal(replay, target)
	}
	for _, changed := range []messages.Input{
		{ChatID: chat, SenderID: userA, ClientID: original.ClientID, Body: "", ReplyToMessageID: base.ID, AttachmentIDs: ids},
		{ChatID: chat, SenderID: userA, ClientID: original.ClientID, Body: original.Body, ReplyToMessageID: quote.ID, AttachmentIDs: ids},
		{ChatID: chat, SenderID: userA, ClientID: original.ClientID, Body: original.Body, ReplyToMessageID: base.ID, AttachmentIDs: []string{ids[1], ids[0]}},
	} {
		if _, err := repo.Save(t.Context(), changed); err != messages.ErrConflict {
			t.Fatal("accepted different original send", err)
		}
	}
	// The production send handler dispatches replies (including attachments)
	// under the same runtime role after the legacy creation has been edited.
	replyReceipt, err := sendRPC.SaveReply(t.Context(), &historyv1.SaveReplyRequest{
		Message: &historyv1.SaveMessageRequest{
			ChatId: chat, SenderId: userA, ClientMsgId: original.ClientID, Body: original.Body, AttachmentIds: ids,
		},
		ReplyToMessageId: base.ID,
	})
	if err != nil || !replyReceipt.GetSaved().GetDuplicate() || replyReceipt.GetSaved().GetMessageId() != target.ID || len(replyReceipt.GetSaved().GetAttachments()) != 2 {
		t.Fatal(replyReceipt, err)
	}

	// Inject a failure after fingerprint and journal writes, before commit.
	groupExec(t, db, `CREATE FUNCTION history.test309_fail_edit() RETURNS trigger LANGUAGE plpgsql
 AS $$ BEGIN RAISE EXCEPTION 'injected rollback'; END $$;
 CREATE TRIGGER test309_fail AFTER UPDATE OF body ON history.messages FOR EACH ROW EXECUTE FUNCTION history.test309_fail_edit()`)
	lastEdit := req(chat, quote.ID, userB, messageKey(t), "new preview")
	mutate(lastEdit, codes.Unavailable)
	checkDB(55, 2, 1)
	groupExec(t, db, "DROP TRIGGER test309_fail ON history.messages")
	// Concurrent retry of a real key is exactly one committed update.
	type outcome struct {
		out *historyv1.MutateMessageResponse
		err error
	}
	// Exercise group link and personal edit operations at once on the same
	// upgraded database. They may share the same service replicas/users, but
	// must not serialize or misclassify the other chat's event positions.
	linkA, linkB := newGroupLinkReplica(t, db), newGroupLinkReplica(t, db)
	openGroup := linkA.create(t, userA, `{"type":"open","title":"Concurrent with personal edit"}`)
	linkPath, joinPath := "/groups/"+openGroup.ID+"/link", "/groups/"+openGroup.ID+"/join"
	initialToken, initialRevision := currentGroupLink(t, linkA.action(t, "POST", linkPath, userA, `{"expected_revision":null}`, "", 200, ""))
	joinKey := messageKey(t)
	joinReq := linkB.request(t, "POST", joinPath, userB, "", joinKey, initialToken)
	rotateReq := linkA.request(t, "POST", linkPath, userA, revisionBody(initialRevision), "")
	start := make(chan struct{})
	joins, rotations := make(chan groupLinkReply, 1), make(chan groupLinkReply, 1)
	go func() { <-start; joins <- linkB.send(joinReq) }()
	go func() { <-start; rotations <- linkA.send(rotateReq) }()
	calls := make(chan outcome, 2)
	for range 2 {
		go func() {
			<-start
			out, err := rpc.MutateMessage(serviceCtx, lastEdit)
			calls <- outcome{out, err}
		}()
	}
	close(start)
	a, b := <-calls, <-calls
	joined, rotated := <-joins, <-rotations
	currentToken, _ := currentGroupLink(t, checkGroupLinkResponse(t, rotated, 200, ""))
	if currentToken == initialToken {
		t.Fatal("rotation did not invalidate the original token")
	}
	linkB.action(t, "POST", joinPath, userB, "", joinKey, 404, "group_not_found", initialToken)
	switch joined.status {
	case 201:
		period := checkGroupJoin(t, checkGroupLinkResponse(t, joined, 201, ""), openGroup, "")
		checkGroupJoin(t, linkB.action(t, "POST", joinPath, userB, "", joinKey, 200, "", currentToken), openGroup, period)
	default:
		checkGroupLinkResponse(t, joined, 404, "group_not_found")
		period := checkGroupJoin(t, linkB.action(t, "POST", joinPath, userB, "", joinKey, 201, "", currentToken), openGroup, "")
		checkGroupJoin(t, linkB.action(t, "POST", joinPath, userB, "", joinKey, 200, "", currentToken), openGroup, period)
	}
	if a.err != nil || b.err != nil || a.out.GetDuplicate() == b.out.GetDuplicate() ||
		a.out.GetEvent().GetSeq() != 56 || b.out.GetEvent().GetSeq() != 56 {
		t.Fatal(a, b)
	}
	checkDB(56, 3, 2)
	if raw := string(get("/chats")); !strings.Contains(raw, "new preview") || strings.Contains(raw, "last message") {
		t.Fatal(raw)
	}

	// #310 fixtures only: private visibility differs for peer and actor.
	if seq := eventMutation(t, db, chat, target.ID, userB, "message.hidden", ""); seq != 57 {
		t.Fatal(seq)
	}
	if out := mutate(req(chat, target.ID, userA, messageKey(t), "visible to author"), codes.OK); out.GetEvent().GetSeq() != 58 {
		t.Fatal(out)
	}
	for requester, want := range map[string]codes.Code{userA: codes.OK, userB: codes.NotFound} {
		got, err := rpc.GetMessageEvent(serviceCtx, &historyv1.GetMessageEventRequest{ChatId: chat, Seq: 58, RequesterId: requester})
		if status.Code(err) != want || got.GetCreated() != nil {
			t.Fatal(requester, got, err)
		}
	}
	if seq := eventMutation(t, db, chat, quote.ID, userB, "message.hidden", ""); seq != 59 {
		t.Fatal(seq)
	}
	mutate(req(chat, quote.ID, userB, messageKey(t), "hidden from myself"), codes.PermissionDenied)
	if got := mutate(lastEdit, codes.OK); !got.GetDuplicate() || got.GetEvent().GetSeq() != 56 {
		t.Fatal(got)
	}
	// A later #311 journal fixture can retain the original row for cleanup.
	if seq := eventMutation(t, db, chat, target.ID, userA, "message.deleted", ""); seq != 60 {
		t.Fatal(seq)
	}
	mutate(req(chat, target.ID, userA, messageKey(t), "must not resurrect"), codes.PermissionDenied)
	if got := mutate(edit, codes.OK); !got.GetDuplicate() || got.GetEvent().GetSeq() != 54 {
		t.Fatal(got)
	}
	if replay := save(repo, original); !replay.Duplicate || replay.ID != target.ID || len(replay.Attachments) != 0 {
		t.Fatal(replay)
	}
	groupExec(t, db, "UPDATE history.message_edit_gate SET enabled=false")
	groupExec(t, db, "DELETE FROM history.chat_members WHERE chat_id=$1 AND user_id=$2", chat, userA)
	mutate(edit, codes.PermissionDenied)
	if _, err := repo.Save(t.Context(), original); err != messages.ErrNotMember {
		t.Fatal(err)
	}
	checkDB(60, 4, 2)
	groupExec(t, db, "UPDATE history.message_edit_gate SET enabled=true")
	// A reply frame contains its own body and has_reply, but not the source
	// text. Its live grant must not block editing either its source or an
	// unrelated same-chat message. The reply itself still cannot be edited.
	reply := save(repo, messages.Input{ChatID: otherChat, SenderID: userA, ClientID: messageKey(t),
		Body: "reply body", ReplyToMessageID: other.ID})
	unrelated := save(repo, messages.Input{ChatID: otherChat, SenderID: userA, ClientID: messageKey(t), Body: "independent"})
	replyLane := &historyv1.FrameLane{OwnerId: ownerID, Slot: 2, Generation: 1}
	admittedReply, err := rpc.AcquireMessageFrame(ownerCtx, &historyv1.AcquireMessageFrameRequest{
		Lane: replyLane, Reference: &historyv1.GetMessageEventRequest{ChatId: otherChat, Seq: reply.Seq, RequesterId: userC},
	})
	if err != nil || admittedReply.GetProjection().GetCreated().GetBody() != "reply body" ||
		!admittedReply.GetProjection().GetCreated().GetHasReply() {
		t.Fatal(admittedReply, err)
	}
	if got := mutate(req(otherChat, unrelated.ID, userA, messageKey(t), "unrelated edit"), codes.OK); got.GetEvent().GetSeq() != 4 {
		t.Fatal(got)
	}
	if got := mutate(req(otherChat, other.ID, userA, messageKey(t), "updated quote"), codes.OK); got.GetEvent().GetSeq() != 5 {
		t.Fatal(got)
	}
	quoteContext, err := repo.MessageContext(t.Context(), otherChat, userC, reply.ID, 1, true)
	if err != nil || quoteContext.ReplyQuote == nil || quoteContext.ReplyQuote.ReplyOriginal == nil ||
		quoteContext.ReplyQuote.Excerpt != "updated quote" {
		t.Fatal(quoteContext, err)
	}
	// Invalid commands must not be masked as transient by an open frame.
	mutate(req(otherChat, reply.ID, userC, messageKey(t), "foreign author"), codes.PermissionDenied)
	mutate(req(otherChat, reply.ID, userA, messageKey(t), ""), codes.InvalidArgument)
	attemptReplyEdit := req(otherChat, reply.ID, userA, messageKey(t), "edited reply")
	mutate(attemptReplyEdit, codes.Unavailable)
	var replyPending bool
	if err := repo.DB.QueryRowContext(t.Context(), "SELECT history.message_edit_frame_pending($1,$2)", otherChat, reply.ID).
		Scan(&replyPending); err != nil || !replyPending {
		t.Fatal("neither unrelated edit nor timeout may withdraw the existing reply admission", replyPending, err)
	}
	if _, err := rpc.CloseMessageFrame(ownerCtx, &historyv1.CloseMessageFrameRequest{Lane: replyLane}); err != nil {
		t.Fatal(err)
	}
	if got := mutate(attemptReplyEdit, codes.OK); got.GetEvent().GetSeq() != 6 || got.GetDuplicate() {
		t.Fatal(got)
	}
	if _, err := rpc.AcquireMessageFrame(ownerCtx, &historyv1.AcquireMessageFrameRequest{
		Lane:      &historyv1.FrameLane{OwnerId: ownerID, Slot: 2, Generation: 2},
		Reference: &historyv1.GetMessageEventRequest{ChatId: otherChat, Seq: reply.Seq, RequesterId: userC},
	}); status.Code(err) != codes.NotFound {
		t.Fatal("edited reply's old frame was admitted", err)
	}

	// A peer may hold an admission for a message that its author already
	// hid privately. A global deletion can only coexist with an unrelated
	// admission, since v14 fences the deletion of the admitted target.
	hidden := save(repo, messages.Input{ChatID: otherChat, SenderID: userA, ClientID: messageKey(t), Body: "hidden by author"})
	deleted := save(repo, messages.Input{ChatID: otherChat, SenderID: userA, ClientID: messageKey(t), Body: "deleted for everyone"})
	eventMutation(t, db, otherChat, hidden.ID, userA, "message.hidden", "")
	lastBeforeRejected := eventMutation(t, db, otherChat, deleted.ID, userA, "message.deleted", "")
	hiddenLane := &historyv1.FrameLane{OwnerId: ownerID, Slot: 3, Generation: 1}
	peerHidden, err := rpc.AcquireMessageFrame(ownerCtx, &historyv1.AcquireMessageFrameRequest{
		Lane: hiddenLane, Reference: &historyv1.GetMessageEventRequest{ChatId: otherChat, Seq: hidden.Seq, RequesterId: userC},
	})
	if err != nil || peerHidden.GetProjection().GetCreated().GetBody() != "hidden by author" {
		t.Fatal(peerHidden, err)
	}
	for _, terminal := range []string{hidden.ID, deleted.ID} {
		mutate(req(otherChat, terminal, userA, messageKey(t), "terminal"), codes.PermissionDenied)
		// Inaccessibility also outranks the empty-text semantic rejection.
		mutate(req(otherChat, terminal, userA, messageKey(t), ""), codes.PermissionDenied)
	}
	if _, err := rpc.CloseMessageFrame(ownerCtx, &historyv1.CloseMessageFrameRequest{Lane: hiddenLane}); err != nil {
		t.Fatal(err)
	}
	maxText := strings.Repeat("🙂", 4096)
	if got := mutate(req(otherChat, other.ID, userA, messageKey(t), maxText), codes.OK); got.GetEvent().GetSeq() != lastBeforeRejected+1 {
		t.Fatal(got)
	}
	groupExec(t, db, "UPDATE history.chats SET last_seq=$2 WHERE id=$1", otherChat, messages.MaxSeq)
	mutate(req(otherChat, other.ID, userA, messageKey(t), "sequence exhausted"), codes.OutOfRange)
	var body string
	if err := db.QueryRowContext(t.Context(), "SELECT body FROM history.messages WHERE id=$1", other.ID).Scan(&body); err != nil || body != maxText {
		t.Fatal("sequence exhaustion changed the text", err)
	}
}

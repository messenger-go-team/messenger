package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/services/history/internal/attachments"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

func TestRepliesRPCAndHistoryIntegration(t *testing.T) {
	f := newReadingFixture(t)
	ctx := t.Context()
	chat := messageChat(t, f.db, 0, userA, userB)
	other := messageChat(t, f.db, 0, userA, userC)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var loseNext atomic.Bool
	var lost *historyv1.SaveMessageResponse
	observed := make(chan *historyv1.SaveMessageResponse, 1)
	rpc := grpc.NewServer(grpc.ChainUnaryInterceptor(rpcLogging(newLogger(io.Discard, "history", 0)), func(c context.Context, req any, info *grpc.UnaryServerInfo, next grpc.UnaryHandler) (any, error) {
		res, err := next(c, req)
		if err == nil && info.FullMethod == historyv1.HistoryService_SaveReply_FullMethodName && loseNext.CompareAndSwap(true, false) {
			observed <- res.(*historyv1.SaveReplyResponse).GetSaved()
			return nil, status.Error(codes.Unavailable, "test: committed response lost")
		}
		return res, err
	}))
	historyv1.RegisterHistoryServiceServer(rpc, &historyGRPC{repo: f.repo, messages: messages.New(f.repo)})
	go func() { _ = rpc.Serve(listener) }()
	t.Cleanup(rpc.Stop)
	conn, err := grpc.NewClient(listener.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	client := historyv1.NewHistoryServiceClient(conn)

	req := func(chat, user, body string) *historyv1.SaveMessageRequest {
		return &historyv1.SaveMessageRequest{ChatId: chat, SenderId: user, Body: body, ClientMsgId: messageKey(t)}
	}
	send := func(chat, user, body string) *historyv1.SaveMessageResponse {
		t.Helper()
		out, err := client.SaveMessage(ctx, req(chat, user, body))
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	reject := func(request *historyv1.SaveReplyRequest, want codes.Code) string {
		t.Helper()
		out, err := client.SaveReply(ctx, request)
		if out != nil || status.Code(err) != want {
			t.Fatalf("reply rejection: out=%v code=%s; want %s", out, status.Code(err), want)
		}
		return status.Convert(err).Message()
	}
	oldBody := "  " + strings.Repeat("🙂", 158) + "after"
	source := send(chat, userB, oldBody)
	foreign := send(other, userC, "foreign data")
	anotherSource := send(chat, userA, "different original")
	baseRequest := req(chat, userA, "new reply text")
	store := &attachments.Store{DB: f.db, Dir: t.TempDir(), Quota: 1 << 20}
	upload := uploadTestAttachment(t, store, chat, userA, "mine.txt", "own reply attachment")
	baseRequest.AttachmentIds = []string{upload}
	reply := &historyv1.SaveReplyRequest{Message: baseRequest, ReplyToMessageId: source.MessageId}

	for _, bad := range []string{"", "00000000-0000-0000-0000-000000000000", strings.ToUpper(source.MessageId), "bad"} {
		x := proto.CloneOf(reply)
		x.ReplyToMessageId = bad
		reject(x, codes.InvalidArgument)
	}
	reject(&historyv1.SaveReplyRequest{ReplyToMessageId: source.MessageId}, codes.InvalidArgument)
	reject(&historyv1.SaveReplyRequest{Message: req(chat, userA, ""), ReplyToMessageId: source.MessageId}, codes.InvalidArgument)
	t.Run("outsider cannot distinguish a held chat from an absent chat", func(t *testing.T) {
		lock, err := f.db.BeginTx(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = lock.Rollback() }()
		if _, err := lock.ExecContext(t.Context(), `SELECT id FROM history.chats WHERE id=$1 FOR UPDATE`, chat); err != nil {
			t.Fatal(err)
		}
		likeAbsent := func(chatID string) string {
			t.Helper()
			call, cancel := context.WithTimeout(t.Context(), 2*time.Second)
			defer cancel()
			request := proto.CloneOf(reply)
			request.Message.SenderId, request.Message.ChatId = userC, chatID
			out, err := client.SaveReply(call, request)
			if out != nil || status.Code(err) != codes.PermissionDenied {
				t.Fatalf("expected permission denied before releasing held chat: %v, %v", out, err)
			}
			return status.Convert(err).Message()
		}
		if busy, absent := likeAbsent(chat), likeAbsent(missing); busy != absent {
			t.Fatal("permission denial distinguishes existing and missing chats")
		}
		assertMessageCounts(t, f.db, chat, 2, 2)
		assertAttachmentUnlinked(t, f.db, upload)
	})
	t.Run("reply rechecks membership after waiting for the chat lock", func(t *testing.T) {
		call, cancel := context.WithTimeout(t.Context(), 9*time.Second)
		defer cancel()
		lock, err := f.db.BeginTx(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = lock.Rollback() }()
		if _, err := lock.ExecContext(t.Context(), `SELECT id FROM history.chats WHERE id=$1 FOR UPDATE`, chat); err != nil {
			t.Fatal(err)
		}
		type outcome struct {
			out *historyv1.SaveReplyResponse
			err error
		}
		done := make(chan outcome, 1)
		go func() {
			out, err := client.SaveReply(call, reply)
			done <- outcome{out, err}
		}()
		waitMessageQuery(t, f.db, `SELECT last_seq,type FROM history.chats`, true)
		if _, err := lock.ExecContext(t.Context(), `DELETE FROM history.chat_members WHERE chat_id=$1 AND user_id=$2`, chat, userA); err != nil {
			t.Fatal(err)
		}
		if err := lock.Commit(); err != nil {
			t.Fatal(err)
		}
		select {
		case result := <-done:
			if result.out != nil || status.Code(result.err) != codes.PermissionDenied {
				t.Fatalf("old membership snapshot permitted a reply: %v, %v", result.out, result.err)
			}
		case <-call.Done():
			t.Fatal(call.Err())
		}
		assertMessageCounts(t, f.db, chat, 2, 2)
		assertAttachmentUnlinked(t, f.db, upload)
		if _, err := f.db.ExecContext(t.Context(), `INSERT INTO history.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')`, chat, userA); err != nil {
			t.Fatal(err)
		}
	})
	noTarget := proto.CloneOf(reply)
	noTarget.ReplyToMessageId = foreign.MessageId
	hidden := reject(noTarget, codes.NotFound)
	noTarget.ReplyToMessageId = missing
	if got := reject(noTarget, codes.NotFound); got != hidden {
		t.Fatal("target cause disclosed")
	}
	badAttachment := proto.CloneOf(reply)
	badAttachment.Message.AttachmentIds = []string{upload, missing}
	reject(badAttachment, codes.FailedPrecondition)
	assertMessageCounts(t, f.db, chat, 2, 2)
	assertAttachmentUnlinked(t, f.db, upload)

	// When commit succeeds but its response is lost, the persisted key and
	// target still yield the original ACK on subsequent exact retry.
	loseNext.Store(true)
	reject(reply, codes.Unavailable)
	lost = <-observed
	if lost.Seq != 3 || lost.Duplicate || len(lost.Attachments) != 1 || lost.Attachments[0].Id != upload {
		t.Fatal(lost)
	}
	var storedTarget string
	if err := f.db.QueryRowContext(ctx, `SELECT reply_to_message_id FROM history.messages WHERE id=$1`, lost.MessageId).Scan(&storedTarget); err != nil || storedTarget != source.MessageId {
		t.Fatal(storedTarget, err)
	}
	duplicate, err := client.SaveReply(ctx, reply)
	if err != nil || !duplicate.GetSaved().GetDuplicate() {
		t.Fatal(duplicate, err)
	}
	equal := proto.CloneOf(duplicate.Saved)
	equal.Duplicate = false
	if !proto.Equal(lost, equal) {
		t.Fatalf("diverged retry: %v vs %v", lost, equal)
	}
	wrongTarget := proto.CloneOf(reply)
	wrongTarget.ReplyToMessageId = anotherSource.MessageId
	reject(wrongTarget, codes.AlreadyExists)
	wrongTarget.ReplyToMessageId = missing
	reject(wrongTarget, codes.AlreadyExists) // Conflict takes precedence over current visibility.
	if plain, err := client.SaveMessage(ctx, baseRequest); plain != nil || status.Code(err) != codes.AlreadyExists {
		t.Fatal(plain, err)
	}
	if plain, err := client.SaveMessageWithAttachments(ctx, &historyv1.SaveMessageWithAttachmentsRequest{Message: baseRequest}); plain != nil || status.Code(err) != codes.AlreadyExists {
		t.Fatal(plain, err)
	}
	oldPlainArgs := req(chat, userA, "ordinary message")
	plain, err := client.SaveMessage(ctx, oldPlainArgs)
	if err != nil || plain.Seq != 4 {
		t.Fatal(plain, err)
	}
	reject(&historyv1.SaveReplyRequest{Message: oldPlainArgs, ReplyToMessageId: source.MessageId}, codes.AlreadyExists)
	assertMessageCounts(t, f.db, chat, 4, 4)

	const option = "?limit=1&include_reply_quote=true"
	get := func(path, user string, want int) []byte {
		t.Helper()
		return f.request(t, "GET", path, user, "", want)
	}
	quote := func(wantExcerpt string, wantSource, wantAuthor string, wantFiles bool) {
		t.Helper()
		for _, viewer := range []string{userA, userB} {
			data := get(contextPath(chat, lost.MessageId)+option, viewer, 200)
			var out reading.MessageContext
			if json.Unmarshal(data, &out) != nil || out.TargetMessageID != lost.MessageId || len(out.Messages) != 1 ||
				!out.Messages[0].HasReply || out.Messages[0].Body != baseRequest.Body || out.Before != 3 || out.After != 3 ||
				out.ReplyQuote == nil || out.ReplyQuote.State != "available" || out.ReplyQuote.ReplyOriginal == nil ||
				out.ReplyQuote.MessageID != wantSource || out.ReplyQuote.SenderID != wantAuthor ||
				out.ReplyQuote.Excerpt != wantExcerpt || out.ReplyQuote.HasAttachments != wantFiles {
				t.Fatalf("bad projection: %s", data)
			}
		}
	}
	quote("  "+strings.Repeat("🙂", 158), source.MessageId, userB, false)
	data := get(contextPath(chat, lost.MessageId)+"?limit=1", userA, 200)
	if strings.Contains(string(data), source.MessageId) || strings.Contains(string(data), "reply_quote") || !strings.Contains(string(data), `"has_reply":true`) {
		t.Fatalf("legacy context leaked or lost marker: %s", data)
	}
	data = get(contextPath(chat, plain.MessageId)+"?limit=3&include_reply_quote=true", userB, 200)
	if strings.Contains(string(data), "reply_quote") || !strings.Contains(string(data), lost.MessageId) {
		t.Fatalf("hydrated neighbor: %s", data)
	}
	data = get("/chats/"+chat+"/messages?before_seq=4&limit=1", userB, 200)
	if !strings.Contains(string(data), `"has_reply":true`) || strings.Contains(string(data), source.MessageId) {
		t.Fatalf("older page leaked quote or lost marker: %s", data)
	}
	data = get(contextPath(chat, source.MessageId)+"?limit=1", userB, 200)
	if !strings.Contains(string(data), source.MessageId) || strings.Contains(string(data), "has_reply") {
		t.Fatalf("ordinary target shape changed: %s", data)
	}
	f.request(t, "POST", "/chats/"+chat+"/read", userB, `{"seq":2}`, 204)
	for _, tc := range []struct{ path, user string }{
		{contextPath(chat, lost.MessageId), userC},
		{contextPath(other, lost.MessageId), userA},
		{contextPath(chat, missing), userA},
	} {
		data = get(tc.path+option, tc.user, 404)
		if !strings.Contains(string(data), `"code":"not_found"`) || strings.Contains(string(data), source.MessageId) {
			t.Fatalf("quote 404 leaked: %s", data)
		}
	}
	for _, raw := range []string{"false", "True", "", "true&include_reply_quote=true", "true&after_seq=1"} {
		data = get(contextPath(chat, lost.MessageId)+"?include_reply_quote="+raw, userB, 422)
		if !strings.Contains(string(data), `"code":"validation_error"`) {
			t.Fatal(string(data))
		}
	}
	get(contextPath(chat, lost.MessageId)+option, "", 401)

	// Change the stored source as a fixture (edit/delete endpoints are not yet
	// implemented). Quotes are current projections; no captured body survives.
	if _, err := f.db.ExecContext(ctx, `UPDATE history.messages SET body='updated original' WHERE id=$1`, source.MessageId); err != nil {
		t.Fatal(err)
	}
	quote("updated original", source.MessageId, userB, false)
	if _, err := f.db.ExecContext(ctx, `DELETE FROM history.messages WHERE id=$1`, source.MessageId); err != nil {
		t.Fatal(err)
	}
	data = get(contextPath(chat, lost.MessageId)+option, userB, 200)
	var payload map[string]json.RawMessage
	if json.Unmarshal(data, &payload) != nil || string(payload["reply_quote"]) != `{"state":"unavailable"}` ||
		strings.Contains(string(data), source.MessageId) || strings.Contains(string(data), "updated original") {
		t.Fatalf("non-neutral absent source: %s", data)
	}
	dup, err := client.SaveReply(ctx, reply)
	if err != nil || dup.GetSaved().GetMessageId() != lost.MessageId || !dup.GetSaved().GetDuplicate() {
		t.Fatal(dup, err)
	}
	revoked := proto.CloneOf(reply)
	if _, err := f.db.ExecContext(ctx, `DELETE FROM history.chat_members WHERE chat_id=$1 AND user_id=$2`, chat, userA); err != nil {
		t.Fatal(err)
	}
	reject(revoked, codes.PermissionDenied)
	get(contextPath(chat, lost.MessageId)+option, userA, 404)
	if read, delivered := cursorState(t, f.db, chat, userB); read != 2 || delivered != 2 {
		t.Fatal(read, delivered)
	}
	assertMessageCounts(t, f.db, chat, 4, 3)
	// Only the extra projection looks up the chat type. Breaking that
	// column in this disposable database keeps old context available and
	// proves that a failed enrichment is not called absence.
	if _, err := f.db.ExecContext(ctx, `ALTER TABLE history.chats RENAME COLUMN type TO quote_probe_missing_type`); err != nil {
		t.Fatal(err)
	}
	data = get(contextPath(chat, lost.MessageId)+option, userB, 503)
	if !strings.Contains(string(data), `"code":"service_unavailable"`) || strings.Contains(string(data), "reply_quote") {
		t.Fatalf("quote lookup error was treated as absence: %s", data)
	}
	get(contextPath(chat, lost.MessageId)+"?limit=1", userB, 200)
}

func TestReplyToFileOnlyAndNestedIntegration(t *testing.T) {
	f := newReadingFixture(t)
	h := &historyGRPC{messages: messages.New(f.repo)}
	chat := messageChat(t, f.db, 0, userA, userB)
	store := &attachments.Store{DB: f.db, Dir: t.TempDir(), Quota: 1 << 20}
	id := uploadTestAttachment(t, store, chat, userA, "not-in-quote.txt", "confidential bytes")
	source, err := h.SaveMessageWithAttachments(t.Context(), &historyv1.SaveMessageWithAttachmentsRequest{Message: &historyv1.SaveMessageRequest{
		ChatId: chat, SenderId: userA, ClientMsgId: messageKey(t), AttachmentIds: []string{id}}})
	if err != nil {
		t.Fatal(err)
	}
	reply, err := h.SaveReply(t.Context(), &historyv1.SaveReplyRequest{
		Message:          &historyv1.SaveMessageRequest{ChatId: chat, SenderId: userB, ClientMsgId: messageKey(t), Body: "single level"},
		ReplyToMessageId: source.Saved.MessageId,
	})
	if err != nil {
		t.Fatal(err)
	}
	nested, err := h.SaveReply(t.Context(), &historyv1.SaveReplyRequest{
		Message:          &historyv1.SaveMessageRequest{ChatId: chat, SenderId: userA, ClientMsgId: messageKey(t), Body: "nested"},
		ReplyToMessageId: reply.Saved.MessageId,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		contextID, quoteID, quoteBody, quoteAuthor string
		hasFiles                                   bool
	}{
		{reply.Saved.MessageId, source.Saved.MessageId, "", userA, true},
		{nested.Saved.MessageId, reply.Saved.MessageId, "single level", userB, false},
	} {
		raw := f.request(t, "GET", contextPath(chat, tc.contextID)+"?limit=1&include_reply_quote=true", userA, "", 200)
		var out reading.MessageContext
		if json.Unmarshal(raw, &out) != nil || out.ReplyQuote == nil || out.ReplyQuote.State != "available" ||
			out.ReplyQuote.ReplyOriginal == nil || out.ReplyQuote.MessageID != tc.quoteID || out.ReplyQuote.Excerpt != tc.quoteBody ||
			out.ReplyQuote.SenderID != tc.quoteAuthor || out.ReplyQuote.HasAttachments != tc.hasFiles ||
			!strings.Contains(string(raw), `"excerpt":`) || !strings.Contains(string(raw), `"has_attachments":`) ||
			strings.Contains(string(raw), id) || strings.Contains(string(raw), "not-in-quote.txt") ||
			(tc.contextID == nested.Saved.MessageId && strings.Contains(string(raw), source.Saved.MessageId)) {
			t.Fatalf("source files or nested source disclosure: %s", raw)
		}
	}
}

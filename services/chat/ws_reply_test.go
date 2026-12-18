package main

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/pkg/messageattachments"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/timestamppb"
)

const replyTestOriginalID = "40000000-0000-4000-8000-0000000000ab"

type replyMessageTestServer struct {
	attachmentMessageTestServer
	reply func(context.Context, *historyv1.SaveReplyRequest) (*historyv1.SaveReplyResponse, error)
}

func (s replyMessageTestServer) SaveReply(ctx context.Context, req *historyv1.SaveReplyRequest) (*historyv1.SaveReplyResponse, error) {
	return s.reply(ctx, req)
}

func TestWSReplyCommandValidation(t *testing.T) {
	const prefix = `{"type":"message.send","id":"50000000-0000-4000-8000-000000000001","ts":"2026-11-20T09:30:00Z","payload":{"chat_id":"` +
		fanoutChat + `","client_msg_id":"` + sendTestClientID + `"`
	for _, tc := range []struct {
		name, fields, wantID, wantError string
	}{
		{name: "absent", fields: `,"body":"ordinary"`},
		{name: "valid normalized", fields: `,"body":"answer","reply_to_message_id":"` + strings.ToUpper(replyTestOriginalID) + `"`, wantID: replyTestOriginalID},
		{name: "null", fields: `,"body":"answer","reply_to_message_id":null`, wantError: "invalid_payload"},
		{name: "empty", fields: `,"body":"answer","reply_to_message_id":""`, wantError: "invalid_payload"},
		{name: "zero", fields: `,"body":"answer","reply_to_message_id":"00000000-0000-0000-0000-000000000000"`, wantError: "invalid_payload"},
		{name: "malformed UUID", fields: `,"body":"answer","reply_to_message_id":"not-a-uuid"`, wantError: "invalid_payload"},
		{name: "number", fields: `,"body":"answer","reply_to_message_id":1`, wantError: "invalid_payload"},
		{name: "duplicate", fields: `,"body":"answer","reply_to_message_id":"` + replyTestOriginalID + `","reply_to_message_id":"` + replyTestOriginalID + `"`, wantError: "invalid_payload"},
		{name: "attachment only", fields: `,"attachment_ids":["60000000-0000-4000-8000-000000000001"],"reply_to_message_id":"` + replyTestOriginalID + `"`, wantID: replyTestOriginalID},
		{name: "citation only", fields: `,"reply_to_message_id":"` + replyTestOriginalID + `"`, wantError: "invalid_payload"},
		{name: "source body not accepted", fields: `,"body":"answer","reply_to_message_id":"` + replyTestOriginalID + `","reply_quote":{"body":"source"}`, wantError: "invalid_payload"},
		{name: "has_reply is server-only", fields: `,"body":"answer","reply_to_message_id":"` + replyTestOriginalID + `","has_reply":true`, wantError: "invalid_payload"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd, code := parseWSCommand([]byte(prefix + tc.fields + "}}"))
			if code != tc.wantError || code == "" && cmd.replyToMessageID != tc.wantID || cmd.clientMsgID != sendTestClientID {
				t.Fatalf("got target=%q and code=%q (client=%q), want target=%q and code=%q", cmd.replyToMessageID, code, cmd.clientMsgID, tc.wantID, tc.wantError)
			}
		})
	}
}

func sendWSReply(t *testing.T, conn *websocket.Conn, target any, body string, files []string) string {
	t.Helper()
	id := newWSEventID()
	payload := map[string]any{"chat_id": fanoutChat, "client_msg_id": sendTestClientID, "reply_to_message_id": target, "body": body}
	if files != nil {
		payload["attachment_ids"] = files
	}
	if err := conn.WriteJSON(newWSEnvelope(wsSendType, id, payload)); err != nil {
		t.Fatal(err)
	}
	return id
}

func readWSReplyWire(t *testing.T, conn *websocket.Conn, event string, target any, ownFiles bool) string {
	t.Helper()
	var raw json.RawMessage
	id := readTestEvent(t, conn, event, &raw)
	fields, duplicate := decodeWSObject(raw)
	wantKeys := []string{"chat_id", "client_msg_id", "message_id", "seq", "created_at"}
	if event == "message.new" {
		wantKeys = append(wantKeys, "sender_id", "body", "has_reply")
		if ownFiles {
			wantKeys = append(wantKeys, "attachments")
		}
		if string(fields["has_reply"]) != "true" {
			t.Fatalf("reply event has no true has_reply marker: %s", raw)
		}
	}
	// The exact field set also asserts that the original ID, the quote and
	// any other original data never escape through the ACK or shared event.
	if duplicate || len(fields) != len(wantKeys) || strings.Contains(string(raw), replyTestOriginalID) {
		t.Fatalf("wrong reply wire payload: %s; expected exactly %v", raw, wantKeys)
	}
	for _, key := range wantKeys {
		if _, ok := fields[key]; !ok {
			t.Fatalf("missing field %q in %s", key, raw)
		}
	}
	if err := json.Unmarshal(raw, target); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestWSReplySendAndRetry(t *testing.T) {
	const replyBody = "  собственный текст ответа 👋\n"
	created := time.Date(2026, 11, 20, 9, 30, 0, 0, time.UTC)
	files := []messageattachments.Metadata{
		{ID: newWSEventID(), FileName: "first.pdf", MediaType: "application/pdf", SizeBytes: 12345},
		{ID: newWSEventID(), FileName: "second.png", MediaType: "image/png", SizeBytes: 67890, HasThumbnail: true},
	}
	fileIDs := []string{files[0].ID, files[1].ID}
	entered, release := make(chan struct{}), make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	t.Cleanup(unblock)
	var saves, fallbacks, fanouts atomic.Int32
	history := startTestHistoryRPC(t, replyMessageTestServer{
		attachmentMessageTestServer: attachmentMessageTestServer{messageTestServer{
			membershipTestServer: membershipTestServer{members: func(_ context.Context, req *historyv1.GetChatMembersRequest) (*historyv1.GetChatMembersResponse, error) {
				fanouts.Add(1)
				if req.GetChatId() != fanoutChat || req.GetRequesterId() != fanoutAlice {
					t.Errorf("unexpected fanout request: %v", req)
				}
				return &historyv1.GetChatMembersResponse{UserIds: []string{fanoutAlice, fanoutBob}}, nil
			}},
			save: func(context.Context, *historyv1.SaveMessageRequest) (*historyv1.SaveMessageResponse, error) {
				fallbacks.Add(1)
				return nil, status.Error(codes.Internal, "unexpected legacy save")
			},
		}},
		reply: func(ctx context.Context, req *historyv1.SaveReplyRequest) (*historyv1.SaveReplyResponse, error) {
			in, call := req.GetMessage(), saves.Add(1)
			if req.GetReplyToMessageId() != replyTestOriginalID || in.GetChatId() != fanoutChat || in.GetSenderId() != fanoutAlice ||
				in.GetClientMsgId() != sendTestClientID || in.GetBody() != replyBody || !slices.Equal(in.GetAttachmentIds(), fileIDs) {
				t.Errorf("unexpected SaveReply: %v", req)
			}
			if _, ok := ctx.Deadline(); !ok {
				t.Error("SaveReply missing a deadline")
			}
			if call == 1 {
				close(entered)
				select {
				case <-release:
				case <-ctx.Done():
					return nil, status.FromContextError(ctx.Err()).Err()
				}
			}
			out := &historyv1.SaveMessageResponse{MessageId: sendTestMessageID, Seq: 42, CreatedAt: timestamppb.New(created), Duplicate: call != 1}
			for _, file := range files {
				out.Attachments = append(out.Attachments, &historyv1.Attachment{Id: file.ID, FileName: file.FileName, MediaType: file.MediaType, SizeBytes: file.SizeBytes, HasThumbnail: file.HasThumbnail})
			}
			return &historyv1.SaveReplyResponse{Saved: out}, nil
		},
	})
	ws, url := startTestWSEndpoint(t, defaultWSTiming(), history)
	alice, _ := dialTestUser(t, url, fanoutAlice)
	bob, _ := dialTestUser(t, url, fanoutBob)
	waitForConnections(t, ws, 2)

	badID := sendWSReply(t, alice, nil, replyBody, fileIDs)
	readTestSendError(t, alice, badID, "invalid_payload", false)
	if saves.Load() != 0 || fallbacks.Load() != 0 {
		t.Fatal("invalid reply reached History")
	}

	id := sendWSReply(t, alice, strings.ToUpper(replyTestOriginalID), replyBody, fileIDs)
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("SaveReply was not called")
	}
	assertNoBroadcast(t, ws, fanoutAlice, alice)
	assertNoBroadcast(t, ws, fanoutBob, bob)
	unblock()

	var ack wsAckPayload
	if gotID := readWSReplyWire(t, alice, "message.ack", &ack, false); gotID != id || ack.ChatID != fanoutChat ||
		ack.ClientMsgID != sendTestClientID || ack.MessageID != sendTestMessageID || ack.Seq != 42 || !ack.CreatedAt.Equal(created) {
		t.Fatalf("incorrect reply ACK: id=%s payload=%+v", gotID, ack)
	}
	var from, to wsNewPayload
	fromID := readWSReplyWire(t, alice, "message.new", &from, true)
	toID := readWSReplyWire(t, bob, "message.new", &to, true)
	if fromID != toID || fromID == id || from.wsAckPayload != ack || to.wsAckPayload != ack ||
		from.Body != replyBody || to.Body != replyBody || from.SenderID != fanoutAlice || to.SenderID != fanoutAlice ||
		!slices.Equal(from.Attachments, files) || !slices.Equal(to.Attachments, files) {
		t.Fatalf("unexpected reply event: from=%+v to=%+v", from, to)
	}

	retryID := sendWSReply(t, alice, replyTestOriginalID, replyBody, fileIDs)
	var retry wsAckPayload
	if gotID := readWSReplyWire(t, alice, "message.ack", &retry, false); gotID != retryID || retry != ack {
		t.Fatalf("repeat ACK differs: id=%s payload=%+v", gotID, retry)
	}
	assertNoBroadcast(t, ws, fanoutAlice, alice)
	assertNoBroadcast(t, ws, fanoutBob, bob)
	if saves.Load() != 2 || fallbacks.Load() != 0 || fanouts.Load() != 1 {
		t.Fatalf("unexpected saves=%d fallback=%d fanouts=%d", saves.Load(), fallbacks.Load(), fanouts.Load())
	}
}

func TestWSReplySaveErrors(t *testing.T) {
	for _, tc := range []struct {
		grpcCode  codes.Code
		wsCode    string
		retryable bool
	}{
		{codes.InvalidArgument, "invalid_payload", false},
		{codes.NotFound, "reply_unavailable", false},
		{codes.PermissionDenied, "forbidden", false},
		{codes.AlreadyExists, "idempotency_conflict", false},
		{codes.FailedPrecondition, "attachment_unavailable", false},
		{codes.Unavailable, "temporarily_unavailable", true},
		{codes.DeadlineExceeded, "temporarily_unavailable", true},
	} {
		t.Run(tc.grpcCode.String(), func(t *testing.T) {
			var saves, fallbacks, fanouts atomic.Int32
			history := startTestHistoryRPC(t, replyMessageTestServer{
				attachmentMessageTestServer: attachmentMessageTestServer{messageTestServer{
					membershipTestServer: membershipTestServer{members: func(context.Context, *historyv1.GetChatMembersRequest) (*historyv1.GetChatMembersResponse, error) {
						fanouts.Add(1)
						return nil, status.Error(codes.Internal, "unexpected fanout")
					}},
					save: func(context.Context, *historyv1.SaveMessageRequest) (*historyv1.SaveMessageResponse, error) {
						fallbacks.Add(1)
						return nil, status.Error(codes.Internal, "unexpected legacy save")
					},
				}},
				reply: func(_ context.Context, req *historyv1.SaveReplyRequest) (*historyv1.SaveReplyResponse, error) {
					saves.Add(1)
					if req.GetReplyToMessageId() != replyTestOriginalID || req.GetMessage().GetSenderId() != fanoutAlice {
						t.Errorf("invalid reply request: %v", req)
					}
					return nil, status.Error(tc.grpcCode, "private test detail "+replyTestOriginalID)
				},
			})
			ws, url := startTestWSEndpoint(t, defaultWSTiming(), history)
			alice, _ := dialTestUser(t, url, fanoutAlice)
			id := sendWSReply(t, alice, replyTestOriginalID, "reply", nil)
			err := readTestSendError(t, alice, id, tc.wsCode, tc.retryable)
			if strings.Contains(err.Message, replyTestOriginalID) {
				t.Fatal("error disclosed original ID")
			}
			if tc.grpcCode == codes.NotFound && err.Message != "Исходное сообщение недоступно." {
				t.Fatalf("non-neutral public message: %q", err.Message)
			}
			assertNoBroadcast(t, ws, fanoutAlice, alice)
			if saves.Load() != 1 || fallbacks.Load() != 0 || fanouts.Load() != 0 {
				t.Fatalf("unexpected saves=%d fallback=%d fanouts=%d", saves.Load(), fallbacks.Load(), fanouts.Load())
			}
		})
	}
}

func TestWSReplyDoesNotWriteToLegacyHistory(t *testing.T) {
	var saves atomic.Int32
	// This server implements the two legacy save methods, not SaveReply.
	history := startTestHistoryRPC(t, attachmentMessageTestServer{messageTestServer{
		save: func(_ context.Context, req *historyv1.SaveMessageRequest) (*historyv1.SaveMessageResponse, error) {
			saves.Add(1)
			if req.GetBody() == "legacy missing chat" {
				return nil, status.Error(codes.NotFound, "private test detail")
			}
			return &historyv1.SaveMessageResponse{MessageId: sendTestMessageID, Seq: 1, CreatedAt: timestamppb.Now(), Duplicate: true}, nil
		},
	}})
	ws, url := startTestWSEndpoint(t, defaultWSTiming(), history)
	alice, _ := dialTestUser(t, url, fanoutAlice)
	for _, files := range [][]string{nil, {newWSEventID()}} {
		id := sendWSReply(t, alice, replyTestOriginalID, "reply", files)
		readTestSendError(t, alice, id, "temporarily_unavailable", true)
	}
	if saves.Load() != 0 {
		t.Fatal("reply reached a legacy save method")
	}
	assertNoBroadcast(t, ws, fanoutAlice, alice)

	id := newWSEventID()
	sendTestMessage(t, alice, id, sendTestClientID, "ordinary text")
	var ack wsAckPayload
	if got := readTestEvent(t, alice, "message.ack", &ack); got != id || ack.MessageID != sendTestMessageID {
		t.Fatalf("ordinary send to legacy History failed: id=%s ack=%+v", got, ack)
	}
	id = newWSEventID()
	sendTestMessage(t, alice, id, sendTestClientID, "legacy missing chat")
	readTestSendError(t, alice, id, "forbidden", false)
	if saves.Load() != 2 {
		t.Fatalf("wrong ordinary saves: %d", saves.Load())
	}
}

func TestRedisBrokerReplyAcrossReplicas(t *testing.T) {
	redisURL, client := redisIntegrationClient(t)
	prefix := "chat-reply-" + newWSEventID()
	history := startTestHistoryRPC(t, replyMessageTestServer{
		attachmentMessageTestServer: attachmentMessageTestServer{messageTestServer{
			membershipTestServer: membershipTestServer{members: func(context.Context, *historyv1.GetChatMembersRequest) (*historyv1.GetChatMembersResponse, error) {
				return &historyv1.GetChatMembersResponse{UserIds: []string{fanoutAlice, fanoutBob}}, nil
			}},
		}},
		reply: func(_ context.Context, req *historyv1.SaveReplyRequest) (*historyv1.SaveReplyResponse, error) {
			if req.GetReplyToMessageId() != replyTestOriginalID || req.GetMessage().GetSenderId() != fanoutAlice ||
				req.GetMessage().GetBody() != "reply" || len(req.GetMessage().GetAttachmentIds()) != 0 {
				t.Errorf("unexpected reply request: %v", req)
			}
			return &historyv1.SaveReplyResponse{Saved: &historyv1.SaveMessageResponse{
				MessageId: sendTestMessageID, Seq: 2, CreatedAt: timestamppb.Now(),
			}}, nil
		},
	})
	wsA, brokerA, urlA := startRedisTestReplica(t, redisURL, prefix, history)
	wsB, _, urlB := startRedisTestReplica(t, redisURL, prefix, history)
	alice, _ := dialTestUser(t, urlA, fanoutAlice)
	bob, _ := dialTestUser(t, urlB, fanoutBob)
	waitForConnections(t, wsA, 1)
	waitForConnections(t, wsB, 1)
	waitRedisTestSubscribers(t, client, brokerA.userChannel(fanoutBob), 1)
	id := sendWSReply(t, alice, replyTestOriginalID, "reply", nil)
	var ack wsAckPayload
	if got := readWSReplyWire(t, alice, "message.ack", &ack, false); got != id || ack.MessageID != sendTestMessageID {
		t.Fatalf("wrong ACK: id=%s payload=%+v", got, ack)
	}
	var received wsNewPayload
	readWSReplyWire(t, bob, "message.new", &received, false)
	if received.wsAckPayload != ack || received.Body != "reply" || received.SenderID != fanoutAlice || !received.HasReply {
		t.Fatalf("wrong reply on receiving replica: %+v", received)
	}
}

package main

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/pkg/messageattachments"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/timestamppb"
)

func TestWSAttachmentMessageSize(t *testing.T) {
	ids := make([]string, messageattachments.MaxCount)
	attachments := make([]*historyv1.Attachment, len(ids))
	for i := range ids {
		ids[i] = newWSEventID()
		// Conservatively combine the longest allowed MIME and the optional
		// thumbnail marker for the serialization budget.
		attachments[i] = &historyv1.Attachment{
			Id: ids[i], FileName: strings.Repeat("<", 255), MediaType: "application/pdf", SizeBytes: wsMaxMessageSeq, HasThumbnail: true,
		}
	}
	files, ok := savedWSAttachments(ids, attachments)
	if !ok {
		t.Fatal("valid attachments rejected")
	}
	at := time.Date(2026, 12, 14, 23, 59, 59, 999999999, time.UTC)
	event := wsEnvelope{
		Type: "message.new", ID: newWSEventID(), TS: at,
		Payload: wsNewPayload{
			wsAckPayload: wsAckPayload{
				ChatID: fanoutChat, ClientMsgID: sendTestClientID, MessageID: sendTestMessageID, Seq: wsMaxMessageSeq, CreatedAt: at,
			},
			SenderID: fanoutAlice, Body: strings.Repeat("<", 4096), Attachments: files,
		},
	}
	raw, err := json.Marshal(event)
	if err != nil || len(raw) > wsMaxMessageBytes || strings.Contains(string(raw), "has_reply") {
		t.Fatalf("maximum-sized ordinary message.new: %d bytes, error %v", len(raw), err)
	}
	payload := event.Payload.(wsNewPayload)
	payload.HasReply = true
	event.Payload = payload
	reply, err := json.Marshal(event)
	if err != nil || len(reply) > wsMaxMessageBytes || len(reply) != len(raw)+17 {
		t.Fatalf("maximum-sized reply message.new: %d bytes (ordinary %d), error %v", len(reply), len(raw), err)
	}
}

type attachmentMessageTestServer struct {
	messageTestServer
}

func (s attachmentMessageTestServer) SaveMessageWithAttachments(ctx context.Context, req *historyv1.SaveMessageWithAttachmentsRequest) (*historyv1.SaveMessageWithAttachmentsResponse, error) {
	out, err := s.save(ctx, req.GetMessage())
	if err != nil {
		return nil, err
	}
	return &historyv1.SaveMessageWithAttachmentsResponse{Saved: out}, nil
}

func TestWSAttachmentMessage(t *testing.T) {
	files := []messageattachments.Metadata{
		{ID: newWSEventID(), FileName: "первый.pdf", MediaType: "application/pdf", SizeBytes: 12345},
		{ID: newWSEventID(), FileName: "второй.png", MediaType: "image/png", SizeBytes: 98765, HasThumbnail: true},
	}
	ids := []string{files[0].ID, files[1].ID}
	var saves atomic.Int32
	history := startTestHistoryRPC(t, attachmentMessageTestServer{messageTestServer{
		membershipTestServer: membershipTestServer{members: func(context.Context, *historyv1.GetChatMembersRequest) (*historyv1.GetChatMembersResponse, error) {
			return &historyv1.GetChatMembersResponse{UserIds: []string{fanoutAlice, fanoutBob}}, nil
		}},
		save: func(_ context.Context, req *historyv1.SaveMessageRequest) (*historyv1.SaveMessageResponse, error) {
			count := saves.Add(1)
			if req.GetChatId() != fanoutChat || req.GetSenderId() != fanoutAlice || req.GetClientMsgId() != sendTestClientID ||
				!slices.Equal(req.GetAttachmentIds(), ids) || req.GetBody() != "" {
				t.Errorf("unexpected SaveMessage call: %v", req)
			}
			if count == 3 {
				return nil, status.Error(codes.FailedPrecondition, "private test detail")
			}
			out := &historyv1.SaveMessageResponse{
				MessageId: sendTestMessageID, Seq: 42, CreatedAt: timestamppb.New(time.Unix(1, 0)), Duplicate: count == 2,
			}
			for _, file := range files {
				out.Attachments = append(out.Attachments, &historyv1.Attachment{Id: file.ID, FileName: file.FileName, MediaType: file.MediaType, SizeBytes: file.SizeBytes, HasThumbnail: file.HasThumbnail})
			}
			return out, nil
		},
	}})
	ws, url := startTestWSEndpoint(t, defaultWSTiming(), history)
	alice, _ := dialTestUser(t, url, fanoutAlice)
	bob, _ := dialTestUser(t, url, fanoutBob)
	waitForConnections(t, ws, 2)
	send := func(attachments any) string {
		t.Helper()
		id := newWSEventID()
		event := newWSEnvelope(wsSendType, id, map[string]any{
			"chat_id": fanoutChat, "client_msg_id": sendTestClientID, "attachment_ids": attachments,
		})
		if err := alice.WriteJSON(event); err != nil {
			t.Fatal(err)
		}
		return id
	}
	for _, invalid := range []any{nil, "bad", []string{}, []any{nil}, []string{ids[0], strings.ToUpper(ids[0])}} {
		readTestSendError(t, alice, send(invalid), "invalid_payload", false)
	}
	if saves.Load() != 0 {
		t.Fatal("invalid attachments reached History")
	}
	firstID := send(ids)
	var ack wsAckPayload
	if id := readTestEvent(t, alice, "message.ack", &ack); id != firstID || ack.MessageID != sendTestMessageID {
		t.Fatal("unexpected ack", id, ack)
	}
	var from, to wsNewPayload
	readTestEvent(t, alice, "message.new", &from)
	readTestEvent(t, bob, "message.new", &to)
	if from.wsAckPayload != ack || to.wsAckPayload != ack || from.Body != "" || to.Body != "" ||
		!slices.Equal(from.Attachments, files) || !slices.Equal(to.Attachments, files) {
		t.Fatal("wrong message.new metadata", from, to)
	}
	retryID := send(ids)
	var retry wsAckPayload
	if id := readTestEvent(t, alice, "message.ack", &retry); id != retryID || retry != ack {
		t.Fatal("unexpected duplicate ack", id, retry)
	}
	assertNoBroadcast(t, ws, fanoutAlice, alice)
	assertNoBroadcast(t, ws, fanoutBob, bob)
	readTestSendError(t, alice, send(ids), "attachment_unavailable", false)
}

func TestWSAttachmentMessageDoesNotWriteToLegacyHistory(t *testing.T) {
	var saves atomic.Int32
	history := startTestHistoryRPC(t, messageTestServer{
		save: func(_ context.Context, _ *historyv1.SaveMessageRequest) (*historyv1.SaveMessageResponse, error) {
			// Old History would unconditionally treat a caption as plain text.
			saves.Add(1)
			return &historyv1.SaveMessageResponse{MessageId: sendTestMessageID, Seq: 1, CreatedAt: timestamppb.Now(), Duplicate: true}, nil
		},
	})
	_, url := startTestWSEndpoint(t, defaultWSTiming(), history)
	alice, _ := dialTestUser(t, url, fanoutAlice)
	for _, body := range []string{"caption", ""} {
		id := newWSEventID()
		if err := alice.WriteJSON(newWSEnvelope(wsSendType, id, map[string]any{
			"chat_id": fanoutChat, "client_msg_id": sendTestClientID, "body": body, "attachment_ids": []string{newWSEventID()},
		})); err != nil {
			t.Fatal(err)
		}
		readTestSendError(t, alice, id, "temporarily_unavailable", true)
	}
	if saves.Load() != 0 {
		t.Fatal("attachment send reached the legacy SaveMessage method")
	}
	id := newWSEventID()
	sendTestMessage(t, alice, id, sendTestClientID, "ordinary text")
	var ack wsAckPayload
	if got := readTestEvent(t, alice, "message.ack", &ack); got != id || ack.MessageID != sendTestMessageID || saves.Load() != 1 {
		t.Fatalf("ordinary text did not reach legacy History: ack=%+v, saves=%d", ack, saves.Load())
	}
}

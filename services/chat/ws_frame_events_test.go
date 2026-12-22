package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/pkg/messageattachments"
	"google.golang.org/protobuf/types/known/timestamppb"
)

func TestStrictWSMutationShape(t *testing.T) {
	id := newWSEventID()
	pre := fmt.Sprintf(`{"chat_id":%q,"message_id":%q,"command_id":%q`, fanoutChat, id, id)
	for _, tc := range []struct {
		kind, rest, want string
	}{
		{wsMutationEdit, `,"body":"leading \ud83d\udcce trailing "}`, ""},
		{wsMutationEdit, `,"body":""}`, ""},
		{wsMutationEdit, `,"body":"bad \ud800"}`, "invalid_payload"},
		{wsMutationEdit, `,"body":"bad \udc00"}`, "invalid_payload"},
		{wsMutationEdit, `,"body":null}`, "invalid_payload"},
		{wsMutationEdit, `,"body":"   "}`, "invalid_payload"},
		{wsMutationEdit, `,"body":"one","body":"two"}`, "invalid_payload"},
		{wsMutationDelete, `,"body":""}`, "invalid_payload"},
		{wsMutationDelete, `}`, ""},
		{wsMutationHide, `,"viewer_id":"another"}`, "invalid_payload"},
		{wsMutationHide, `}`, ""},
	} {
		raw := []byte(fmt.Sprintf(`{"type":%q,"id":%q,"ts":"2026-12-22T13:45:00Z","payload":%s}`, tc.kind, id, pre+tc.rest))
		if cmd, got := parseWSCommandMode(raw, true); got != tc.want || (got == "" && (cmd.kind != tc.kind || cmd.commandID != id || cmd.messageID != id || cmd.chatID != fanoutChat)) {
			t.Fatalf("%s %q: %+v %q expected %q", tc.kind, tc.rest, cmd, got, tc.want)
		}
		if tc.want == "" {
			if _, got := parseWSCommand(raw); got != "unsupported_type" {
				t.Fatal("disabled version changed", tc.kind, got)
			}
		}
	}
}

func TestGuardedMessageProjectedByteBudget(t *testing.T) {
	obj := &historyv1.GetMessageEventResponse{
		Event:   &historyv1.MessageEvent{ChatId: fanoutChat, MessageId: newWSEventID(), Seq: wsMaxMessageSeq, MessageSeq: wsMaxMessageSeq, Kind: historyv1.MessageEventKind_MESSAGE_EVENT_KIND_NEW},
		Created: &historyv1.NewMessageProjection{SenderId: fanoutAlice, ClientMsgId: newWSEventID(), Body: strings.Repeat("<", 4096), CreatedAt: timestamppb.New(time.Date(9999, 12, 31, 23, 59, 59, 999999999, time.UTC)), HasReply: true},
	}
	for i := 0; i < messageattachments.MaxCount; i++ {
		obj.Created.Attachments = append(obj.Created.Attachments, &historyv1.Attachment{Id: newWSEventID(), FileName: strings.Repeat("&", 255), MediaType: "application/pdf", SizeBytes: wsMaxMessageSeq, HasThumbnail: true})
	}
	ref := frameReference{fanoutChat, wsMaxMessageSeq}
	b, ok := frameEventJSON(obj, ref)
	if !ok || len(b) > wsMaxMessageBytes {
		t.Fatal("actual runtime envelope no longer fits", len(b))
	}
	var out struct{ Payload wsNewPayload }
	if err := json.Unmarshal(b, &out); err != nil || out.Payload.Body != obj.Created.Body || len(out.Payload.Attachments) != messageattachments.MaxCount || !out.Payload.HasReply {
		t.Fatal("data lost while serializing guarded frame", err)
	}
	obj.Event.Kind = historyv1.MessageEventKind_MESSAGE_EVENT_KIND_EDITED
	obj.Event.MessageSeq--
	if _, ok := frameEventJSON(obj, ref); ok {
		t.Fatal("historical projection leaked a body through mutation")
	}
	obj.Created = nil
	if _, ok := frameEventJSON(obj, ref); !ok {
		t.Fatal("valid mutation reference discarded")
	}
	obj.Event.ChatId = newWSEventID()
	if _, ok := frameEventJSON(obj, ref); ok {
		t.Fatal("accepted a different chat")
	}
}

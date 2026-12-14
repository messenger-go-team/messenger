package main

import (
	"database/sql"
	"encoding/json"
	"io"
	"slices"
	"strings"
	"testing"
	"time"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/pkg/messageattachments"
	"github.com/messenger-go-team/messenger/services/history/internal/attachments"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

func uploadTestAttachment(t *testing.T, store *attachments.Store, chat, user, filename, content string) string {
	t.Helper()
	meta, err := store.Upload(t.Context(), chat, user, filename, "text/plain", int64(len(content)), io.NopCloser(strings.NewReader(content)))
	if err != nil {
		t.Fatal(err)
	}
	return meta.ID
}

func TestAttachmentMessagesIntegration(t *testing.T) {
	f := newReadingFixture(t)
	chat := messageChat(t, f.db, 0, userA, userB)
	otherChat := messageChat(t, f.db, 0, userA, userC)
	store := &attachments.Store{DB: f.db, Dir: t.TempDir(), Quota: 64 << 20}
	const fileSize = 10 << 20
	content := strings.Repeat("x", fileSize)
	file1 := uploadTestAttachment(t, store, chat, userA, "третий.txt", content)
	file2 := uploadTestAttachment(t, store, chat, userA, "первый.txt", content)
	file3 := uploadTestAttachment(t, store, chat, userA, "второй.txt", content)
	names := []string{"первый.txt", "второй.txt", "третий.txt"}
	order := []string{file2, file3, file1}
	foreign := uploadTestAttachment(t, store, chat, userB, "foreign.txt", "x")
	other := uploadTestAttachment(t, store, otherChat, userA, "another-chat.txt", "x")
	expired := uploadTestAttachment(t, store, chat, userA, "expired.txt", "x")
	captionFile := uploadTestAttachment(t, store, chat, userA, "caption.txt", "x")
	invalidType := uploadTestAttachment(t, store, chat, userA, "invalid.txt", "x")
	if _, err := f.db.Exec(`UPDATE history.attachments SET content_type=$2 WHERE id=$1`, invalidType, strings.Repeat("x", 65536)); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec(`UPDATE history.attachments SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`, expired); err != nil {
		t.Fatal(err)
	}
	var incomplete string
	if err := f.db.QueryRow(`INSERT INTO history.attachments(chat_id,uploader_id,filename,content_type,size_bytes,reserved_bytes,state)
 VALUES($1,$2,'incomplete.txt','text/plain',0,1,'uploading') RETURNING id`, chat, userA).Scan(&incomplete); err != nil {
		t.Fatal(err)
	}
	rpc := &historyGRPC{repo: f.repo, messages: messages.New(f.repo)}
	send := func(body string, ids ...string) *historyv1.SaveMessageRequest {
		return &historyv1.SaveMessageRequest{ChatId: chat, SenderId: userA, ClientMsgId: messageKey(t), Body: body, AttachmentIds: ids}
	}
	call := func(t *testing.T, req *historyv1.SaveMessageRequest, want codes.Code) *historyv1.SaveMessageResponse {
		t.Helper()
		var out *historyv1.SaveMessageResponse
		var err error
		if len(req.GetAttachmentIds()) == 0 {
			out, err = rpc.SaveMessage(t.Context(), req)
		} else {
			var result *historyv1.SaveMessageWithAttachmentsResponse
			result, err = rpc.SaveMessageWithAttachments(t.Context(), &historyv1.SaveMessageWithAttachmentsRequest{Message: req})
			out = result.GetSaved()
		}
		if status.Code(err) != want || (out != nil) != (want == codes.OK) {
			t.Fatalf("SaveMessage returned %v, %v; want %v", out, err, want)
		}
		return out
	}
	for _, tc := range []struct {
		name string
		ids  []string
		code codes.Code
	}{
		{"foreign uploader", []string{file1, foreign}, codes.FailedPrecondition},
		{"foreign chat", []string{file1, other}, codes.FailedPrecondition},
		{"expired", []string{file1, expired}, codes.FailedPrecondition},
		{"uploading", []string{file1, incomplete}, codes.FailedPrecondition},
		{"invalid media type", []string{file1, invalidType}, codes.FailedPrecondition},
		{"missing", []string{file1, messageKey(t)}, codes.FailedPrecondition},
		{"duplicate ID", []string{file1, file1}, codes.InvalidArgument},
		{"too many", []string{file1, file2, file3, captionFile}, codes.InvalidArgument},
	} {
		t.Run(tc.name, func(t *testing.T) {
			call(t, send("", tc.ids...), tc.code)
			assertMessageCounts(t, f.db, chat, 0, 0)
			assertAttachmentUnlinked(t, f.db, file1)
		})
	}
	f.repo.MaxMessageAttachmentBytes = 30<<20 - 1
	call(t, send("", order...), codes.InvalidArgument)
	assertMessageCounts(t, f.db, chat, 0, 0)
	assertAttachmentUnlinked(t, f.db, file1)
	f.repo.MaxMessageAttachmentBytes = 30 << 20

	textRequest := send("обычный текст")
	if _, err := rpc.SaveMessageWithAttachments(t.Context(), &historyv1.SaveMessageWithAttachmentsRequest{Message: textRequest}); status.Code(err) != codes.InvalidArgument {
		t.Fatalf("attachment RPC accepted a message without attachments: %v", err)
	}
	assertMessageCounts(t, f.db, chat, 0, 0)
	text := call(t, textRequest, codes.OK)
	if len(text.Attachments) != 0 || text.Seq != 1 {
		t.Fatal(text)
	}
	req := send("", order...)
	first := call(t, req, codes.OK)
	if first.Duplicate || first.Seq != 2 || len(first.Attachments) != len(order) {
		t.Fatal(first)
	}
	want := make([]messageattachments.Metadata, len(order))
	for i, attachment := range first.Attachments {
		if attachment.Id != order[i] || attachment.FileName != names[i] || attachment.MediaType != "text/plain" || attachment.SizeBytes != fileSize {
			t.Fatal("metadata or order changed", first.Attachments)
		}
		want[i] = messageattachments.Metadata{ID: order[i], FileName: names[i], MediaType: "text/plain", SizeBytes: fileSize}
	}
	// Changed limits and expired upload deadlines apply only before linking.
	f.repo.MaxFilesPerMessage = 1
	f.repo.MaxMessageAttachmentBytes = 1
	if _, err := f.db.Exec(`UPDATE history.attachments SET expires_at=clock_timestamp()-interval '1 second' WHERE message_id=$1`, first.MessageId); err != nil {
		t.Fatal(err)
	}
	retry := call(t, req, codes.OK)
	if !retry.Duplicate {
		t.Fatal(retry)
	}
	retry.Duplicate = false
	if !proto.Equal(retry, first) {
		t.Fatal("duplicate response changed", retry)
	}
	for _, change := range []*historyv1.SaveMessageRequest{
		{Body: "changed", AttachmentIds: order},
		{Body: "", AttachmentIds: []string{order[1], order[0], order[2]}},
		{Body: "", AttachmentIds: order[:2]},
		{Body: "text instead"},
	} {
		change.ChatId, change.SenderId, change.ClientMsgId = chat, userA, req.ClientMsgId
		call(t, change, codes.AlreadyExists)
	}
	call(t, send("", file1), codes.FailedPrecondition)
	assertMessageCounts(t, f.db, chat, 2, 2)

	const caption = "  Подпись ☀\n"
	withCaption := call(t, send(caption, captionFile), codes.OK)
	if withCaption.Seq != 3 || len(withCaption.Attachments) != 1 || withCaption.Attachments[0].Id != captionFile {
		t.Fatal(withCaption)
	}
	page := f.page(t, chat, "?after_seq=1", userB)
	if len(page.Messages) != 2 || page.Messages[0].ID != first.MessageId || page.Messages[0].Body != "" ||
		!slices.Equal(page.Messages[0].Attachments, want) ||
		page.Messages[1].ID != withCaption.MessageId || page.Messages[1].Body != caption ||
		len(page.Messages[1].Attachments) != 1 || page.Messages[1].Attachments[0].ID != captionFile {
		t.Fatalf("history changed body or file order: %+v", page)
	}
	data := f.request(t, "GET", contextPath(chat, first.MessageId)+"?limit=3", userB, "", 200)
	var window reading.MessageContext
	if err := json.Unmarshal(data, &window); err != nil || len(window.Messages) != 3 ||
		window.TargetMessageID != first.MessageId || window.Messages[0].ID != text.MessageId ||
		len(window.Messages[0].Attachments) != 0 || !slices.Equal(window.Messages[1].Attachments, want) ||
		window.Messages[2].Body != caption || !slices.Equal(window.Messages[2].Attachments, page.Messages[1].Attachments) {
		t.Fatalf("unexpected context: %s (%v)", data, err)
	}
	f.request(t, "GET", "/chats/"+chat+"/messages", userC, "", 403)
}

func TestAttachmentExpiresWhileSaveWaitsIntegration(t *testing.T) {
	f := newReadingFixture(t)
	chat := messageChat(t, f.db, 0, userA, userB)
	store := &attachments.Store{DB: f.db, Dir: t.TempDir(), Quota: 1024}
	id := uploadTestAttachment(t, store, chat, userA, "deadline.txt", "x")
	var expiry time.Time
	err := f.db.QueryRow(`UPDATE history.attachments SET expires_at=clock_timestamp()+interval '2 seconds'
 WHERE id=$1 RETURNING expires_at`, id).Scan(&expiry)
	if err != nil {
		t.Fatal(err)
	}
	gate, err := f.db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = gate.Rollback() }()
	if _, err := gate.ExecContext(t.Context(), `SELECT id FROM history.attachments WHERE id=$1 FOR UPDATE`, id); err != nil {
		t.Fatal(err)
	}
	rpc := &historyGRPC{repo: f.repo, messages: messages.New(f.repo)}
	req := &historyv1.SaveMessageRequest{ChatId: chat, SenderId: userA, ClientMsgId: messageKey(t), AttachmentIds: []string{id}}
	done := make(chan error, 1)
	go func() {
		_, err := rpc.SaveMessageWithAttachments(t.Context(), &historyv1.SaveMessageWithAttachmentsRequest{Message: req})
		done <- err
	}()
	waitMessageQuery(t, f.db, "SELECT id FROM history.attachments", true)
	if _, err := gate.ExecContext(t.Context(), `SELECT pg_sleep_until($1)`, expiry.Add(time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	if err := gate.Commit(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if status.Code(err) != codes.FailedPrecondition {
			t.Fatalf("expected expired attachment, got %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("send did not finish after releasing the attachment lock")
	}
	assertMessageCounts(t, f.db, chat, 0, 0)
	assertAttachmentUnlinked(t, f.db, id)
}

func assertAttachmentUnlinked(t *testing.T, db *sql.DB, id string) {
	t.Helper()
	var unlinked bool
	if err := db.QueryRow(`SELECT message_id IS NULL AND position IS NULL FROM history.attachments WHERE id=$1`, id).Scan(&unlinked); err != nil || !unlinked {
		t.Fatalf("attachment was not rolled back: %s (%v)", id, err)
	}
}

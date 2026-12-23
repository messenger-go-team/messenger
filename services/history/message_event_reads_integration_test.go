package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

func decodeEventRead[T any](t *testing.T, data []byte) T {
	t.Helper()
	var value T
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if err := d.Decode(&value); err != nil {
		t.Fatal(err, string(data))
	}
	return value
}

func eventSave(t *testing.T, db *sql.DB, chat, user, body, reply string) messages.Saved {
	t.Helper()
	result, err := (&postgres.Repository{DB: db}).Save(t.Context(), messages.Input{
		ChatID: chat, SenderID: user, ClientID: messageKey(t), Body: body, ReplyToMessageID: reply,
	})
	if err != nil {
		t.Fatal(err)
	}
	return result
}

// The actual public mutation writer is out of scope. Use the existing owner
// journal primitive and the same atomic update of current state as its contract.
func eventMutation(t *testing.T, db *sql.DB, chat, message, user, kind, currentBody string) int64 {
	t.Helper()
	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	var seq int64
	var duplicate bool
	err = tx.QueryRowContext(t.Context(), recordMessageMutationSQL, chat, message, user, messageKey(t),
		kind, bytes.Repeat([]byte{0x42}, 32)).Scan(&seq, &duplicate)
	if err != nil || duplicate {
		t.Fatal(seq, duplicate, err)
	}
	if kind == "message.edited" {
		if _, err := tx.ExecContext(t.Context(), `UPDATE history.messages SET body=$1 WHERE id=$2`, currentBody, message); err != nil {
			t.Fatal(err)
		}
	}
	// Leave deleted fixture text and metadata physically present. A new read
	// must not depend on physical cleanup or accidentally serialize either.
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	return seq
}

func assertEventReadPage(t *testing.T, got reading.EventPage, through, next int64, seqs ...int64) {
	t.Helper()
	if got.ThroughSeq != through || got.NextAfterSeq != next || got.HasMore != (next < through) || got.Events == nil {
		t.Fatal(got, through, next)
	}
	gotSeqs := make([]int64, 0, len(got.Events))
	for _, e := range got.Events {
		gotSeqs = append(gotSeqs, e.Seq)
		if e.State.VersionSeq < e.Seq || e.MessageSeq <= 0 ||
			(e.Type == "message.new" && e.MessageSeq != e.Seq) || (e.Type != "message.new" && e.MessageSeq >= e.Seq) {
			t.Fatal(e)
		}
	}
	if !slices.Equal(gotSeqs, seqs) {
		t.Fatal(gotSeqs, seqs)
	}
}

func TestMessageEventReadsIntegration(t *testing.T) {
	db := historyDatabase(t)
	runtime, role := groupRuntime(t, db)
	f := newGroupsFixture(t, db, runtime)
	var canReadRaw, canWrite bool
	if err := db.QueryRowContext(t.Context(), `SELECT has_table_privilege($1,'history.message_mutation_events','SELECT'),
 has_column_privilege($1,'history.messages','body','UPDATE')`, strings.Trim(role, `"`)).Scan(&canReadRaw, &canWrite); err != nil || canReadRaw || canWrite {
		t.Fatal("expected view-only journal access", canReadRaw, canWrite, err)
	}
	chat := messageChat(t, db, 40, userA, userB)
	path := "/chats/" + chat
	snapshot := func(user, q string) reading.Snapshot {
		return decodeEventRead[reading.Snapshot](t, f.call(t, "GET", path+"/message-snapshot"+q, user, "", 200, ""))
	}
	page := func(user, q string) reading.EventPage {
		data := f.call(t, "GET", path+"/message-events"+q, user, "", 200, "")
		p := decodeEventRead[reading.EventPage](t, data)
		var raw struct {
			Events []struct {
				State map[string]json.RawMessage
			}
		}
		if err := json.Unmarshal(data, &raw); err != nil {
			t.Fatal(err)
		}
		for i, e := range p.Events {
			if e.State.Status != "visible" && len(raw.Events[i].State) != 2 {
				t.Fatal("terminal event exposes additional fields", string(data))
			}
		}
		return p
	}
	if got := snapshot(userA, ""); got.SnapshotSeq != 40 || got.LastMessageSeq != 0 || got.Items == nil || len(got.Items) != 0 || got.NextBeforeSeq != nil {
		t.Fatal(got)
	}
	assertEventReadPage(t, page(userA, "?after_seq=0"), 40, 40)
	original := eventSave(t, db, chat, userA, "secret original text", "")
	second := eventSave(t, db, chat, userB, "second", original.ID)
	third := eventSave(t, db, chat, userA, "third", "")
	var fileID string
	err := db.QueryRowContext(t.Context(), `INSERT INTO history.attachments
 (chat_id,uploader_id,filename,content_type,size_bytes,reserved_bytes,state,expires_at,message_id,position)
 VALUES($1,$2,'confidential-fixture.txt','text/plain',1,0,'ready',clock_timestamp()+interval '1 hour',$3,0) RETURNING id`,
		chat, userA, original.ID).Scan(&fileID)
	if err != nil {
		t.Fatal(err)
	}
	first := snapshot(userA, "?limit=2")
	if first.SnapshotSeq != 43 || first.LastMessageSeq != 43 || len(first.Items) != 2 || first.NextBeforeSeq == nil ||
		*first.NextBeforeSeq != second.Seq || first.Items[0].Message == nil || first.Items[0].Message.ID != second.ID ||
		!first.Items[0].Message.HasReply || first.Items[1].Message == nil || first.Items[1].Message.ID != third.ID {
		t.Fatal(first)
	}
	old := snapshot(userA, "?before_seq=42&limit=2")
	if len(old.Items) != 1 || old.NextBeforeSeq != nil || old.Items[0].EditedAt != nil || old.Items[0].Message == nil ||
		len(old.Items[0].Message.Attachments) != 1 || old.Items[0].Message.Attachments[0].ID != fileID {
		t.Fatal(old)
	}
	if edit := eventMutation(t, db, chat, original.ID, userA, "message.edited", "current edited text"); edit != 44 {
		t.Fatal(edit)
	}
	p := page(userA, "?after_seq=0&through_seq=43&limit=1")
	assertEventReadPage(t, p, 43, 41, 41)
	s := p.Events[0].State
	if s.Message == nil || s.Message.ID != original.ID || s.Message.Body != "current edited text" ||
		s.VersionSeq != 44 || s.EditedAt == nil || len(s.Message.Attachments) != 1 || s.Message.Attachments[0].ID != fileID {
		t.Fatal(p)
	}
	p = page(userB, "?after_seq=43")
	assertEventReadPage(t, p, 44, 44, 44)
	if m := p.Events[0]; m.MessageSeq != 41 || m.MessageID != original.ID || m.Type != "message.edited" ||
		m.State.Message == nil || m.State.Message.Seq != 41 || m.State.Message.Body != "current edited text" {
		t.Fatal(m)
	}
	editedSnapshot := snapshot(userA, "?before_seq=42")
	if len(editedSnapshot.Items) != 1 || editedSnapshot.Items[0].VersionSeq != 44 ||
		editedSnapshot.Items[0].EditedAt == nil || !editedSnapshot.Items[0].EditedAt.Equal(*s.EditedAt) ||
		editedSnapshot.Items[0].Message == nil || editedSnapshot.Items[0].Message.Body != s.Message.Body {
		t.Fatal(editedSnapshot)
	}
	if hide := eventMutation(t, db, chat, original.ID, userB, "message.hidden", ""); hide != 45 {
		t.Fatal(hide)
	}
	if hide := eventMutation(t, db, chat, third.ID, userA, "message.hidden", ""); hide != 46 {
		t.Fatal(hide)
	}
	if del := eventMutation(t, db, chat, original.ID, userA, "message.deleted", ""); del != 47 {
		t.Fatal(del)
	}
	// Keep H=47 through further writes (adding both interior and tail holes).
	groupExec(t, db, fmt.Sprintf(`UPDATE history.chats SET last_seq=49 WHERE id='%s'`, chat))
	last := eventSave(t, db, chat, userA, "after the fixed horizon", "")
	groupExec(t, db, fmt.Sprintf(`UPDATE history.chats SET last_seq=53 WHERE id='%s'`, chat))
	if last.Seq != 50 {
		t.Fatal(last)
	}
	q := "?after_seq=44&through_seq=47&limit=1"
	p = page(userA, q)
	assertEventReadPage(t, p, 47, 45) // fully filtered page, but not exhausted
	retry := page(userA, q)
	if !reflect.DeepEqual(retry, p) {
		t.Fatal(retry, p)
	}
	p = page(userB, q)
	assertEventReadPage(t, p, 47, 45, 45)
	if e := p.Events[0]; e.Type != "message.hidden" || e.MessageID != original.ID || e.MessageSeq != 41 ||
		e.State.Status != "hidden" || e.State.Message != nil || e.State.EditedAt != nil || e.State.VersionSeq != 45 {
		t.Fatal(e)
	}
	assertEventReadPage(t, page(userB, "?after_seq=45&through_seq=47&limit=1"), 47, 46)
	assertEventReadPage(t, page(userB, "?after_seq=46&through_seq=47&limit=1"), 47, 47)
	assertEventReadPage(t, page(userA, "?after_seq=45&through_seq=47&limit=1"), 47, 46, 46)
	assertEventReadPage(t, page(userA, "?after_seq=46&through_seq=47&limit=1"), 47, 47, 47)
	p = page(userA, "?after_seq=0&through_seq=47")
	assertEventReadPage(t, p, 47, 47, 41, 42, 44, 46, 47)
	for _, e := range p.Events {
		if e.MessageID == original.ID && (e.State.Status != "deleted" || e.State.VersionSeq != 47 ||
			e.State.Message != nil || e.State.EditedAt != nil) {
			t.Fatal(e)
		}
	}
	assertEventReadPage(t, page(userB, "?after_seq=0&through_seq=47"), 47, 47, 42, 43, 45)
	assertEventReadPage(t, page(userA, "?after_seq=47"), 53, 53, 50)
	assertEventReadPage(t, page(userA, "?after_seq=51"), 53, 53)
	assertEventReadPage(t, page(userA, "?after_seq=53"), 53, 53)
	now := snapshot(userA, "?before_seq=50&limit=1")
	if now.SnapshotSeq != 53 || now.LastMessageSeq != 50 || now.NextBeforeSeq != nil || len(now.Items) != 1 ||
		now.Items[0].Message == nil || now.Items[0].Message.ID != second.ID {
		t.Fatal(now)
	}
	// A sees the surviving creation positions on the original endpoint, with
	// exactly the legacy envelope. B still sees A's privately hidden third.
	for _, tc := range []struct {
		user string
		want []int64
	}{
		{userA, []int64{42, 50}}, {userB, []int64{42, 43, 50}},
	} {
		raw := f.call(t, "GET", path+"/messages?after_seq=0", tc.user, "", 200, "")
		got := decodeEventRead[reading.Page](t, raw)
		var seqs []int64
		for _, m := range got.Messages {
			seqs = append(seqs, m.Seq)
		}
		var shape map[string]json.RawMessage
		if err := json.Unmarshal(raw, &shape); err != nil || len(shape) != 5 || !slices.Equal(seqs, tc.want) ||
			got.Before == nil || *got.Before != 42 || got.After == nil || *got.After != 50 || got.MoreBefore || got.MoreAfter ||
			strings.Contains(string(raw), fileID) || strings.Contains(string(raw), "current edited text") {
			t.Fatal(got, string(raw))
		}
		if read, delivered := cursorState(t, db, chat, tc.user); read != 0 || delivered != 0 {
			t.Fatal("GET advanced receipts", tc.user, read, delivered)
		}
	}
	for _, sc := range []struct {
		path, code string
		status     int
	}{
		{"/message-events?after_seq=54", "resync_required", 409},
		{"/message-events?after_seq=0&through_seq=54", "resync_required", 409},
		{"/message-events?after_seq=5&through_seq=4", "validation_error", 422},
		{"/message-events?after_seq=0&after_seq=1", "validation_error", 422},
		{"/message-events?through_seq=4", "validation_error", 422},
		{"/message-events?after_seq=9007199254740992", "validation_error", 422},
		{"/message-events?after_seq=0&limit=101", "validation_error", 422},
		{"/message-events?after_seq=0&before_seq=41", "validation_error", 422},
		{"/message-snapshot?after_seq=0", "validation_error", 422},
		{"/message-snapshot?before_seq=0", "validation_error", 422},
		{"/message-snapshot?limit=0", "validation_error", 422},
	} {
		f.call(t, "GET", path+sc.path, userA, "", sc.status, sc.code)
	}
	f.call(t, "GET", path+"/message-events?after_seq=53", "", "", 401, "unauthorized")
	f.call(t, "GET", path+"/message-events?after_seq=54", userC, "", 403, "chat_membership_required")
	f.call(t, "GET", path+"/message-snapshot", userC, "", 403, "chat_membership_required")
	f.call(t, "GET", "/chats/"+missing+"/message-snapshot", userA, "", 404, "not_found")
	group := f.create(t, userA, `{"type":"closed","title":"Not a personal chat"}`)
	f.call(t, "GET", "/chats/"+group.ID+"/message-events?after_seq=0", userA, "", 404, "not_found")
	groupExec(t, db, fmt.Sprintf(`DELETE FROM history.chat_members WHERE chat_id='%s' AND user_id='%s'`, chat, userB))
	f.call(t, "GET", path+"/message-events?after_seq=45&through_seq=47", userB, "", 403, "chat_membership_required")
	f.call(t, "GET", path+"/message-snapshot?before_seq=50", userB, "", 403, "chat_membership_required")

	// Missing dependent privileges are availability, never a partial success.
	groupExec(t, db, "REVOKE SELECT ON history.message_events FROM "+role)
	f.call(t, "GET", path+"/message-events?after_seq=0", userA, "", 503, "service_unavailable")
	f.call(t, "GET", path+"/message-snapshot", userA, "", 503, "service_unavailable")
}

func TestMessageEventReadCursorLimitsAcrossReplicas(t *testing.T) {
	db := historyDatabase(t)
	firstRuntime, _ := groupRuntime(t, db)
	secondRuntime, _ := groupRuntime(t, db)
	first := newGroupsFixture(t, db, firstRuntime)
	second := newGroupsFixture(t, db, secondRuntime)
	const maxSeq = messages.MaxSeq
	chat := messageChat(t, db, maxSeq, userA, userB)
	if _, err := db.ExecContext(t.Context(), `INSERT INTO history.messages(chat_id,sender_id,client_msg_id,seq,body)
 SELECT $1,$2,gen_random_uuid(),seq,'legacy at the boundary'
 FROM generate_series($3::bigint,$4::bigint) seq`, chat, userA, maxSeq-100, maxSeq); err != nil {
		t.Fatal(err)
	}
	path := "/chats/" + chat
	q := fmt.Sprintf("/message-events?after_seq=%d", maxSeq-101)
	p := decodeEventRead[reading.EventPage](t, first.call(t, "GET", path+q, userB, "", 200, ""))
	if p.ThroughSeq != maxSeq || p.NextAfterSeq != maxSeq-51 || !p.HasMore || len(p.Events) != 50 ||
		p.Events[0].Seq != maxSeq-100 || p.Events[49].Seq != maxSeq-51 {
		t.Fatal(p)
	}
	q = fmt.Sprintf("/message-events?after_seq=%d&through_seq=%d&limit=100", p.NextAfterSeq, p.ThroughSeq)
	p = decodeEventRead[reading.EventPage](t, second.call(t, "GET", path+q, userB, "", 200, ""))
	if p.ThroughSeq != maxSeq || p.NextAfterSeq != maxSeq || p.HasMore || len(p.Events) != 51 ||
		p.Events[0].Seq != maxSeq-50 || p.Events[50].Seq != maxSeq {
		t.Fatal(p)
	}
	s := decodeEventRead[reading.Snapshot](t, second.call(t, "GET", path+"/message-snapshot?limit=100", userB, "", 200, ""))
	if s.SnapshotSeq != maxSeq || s.LastMessageSeq != maxSeq || len(s.Items) != 100 || s.NextBeforeSeq == nil ||
		*s.NextBeforeSeq != maxSeq-99 || s.Items[0].Message == nil || s.Items[0].Message.Seq != maxSeq-99 ||
		s.Items[99].Message == nil || s.Items[99].Message.Seq != maxSeq {
		t.Fatal(s)
	}
	q = fmt.Sprintf("/message-snapshot?before_seq=%d", *s.NextBeforeSeq)
	s = decodeEventRead[reading.Snapshot](t, first.call(t, "GET", path+q, userB, "", 200, ""))
	if len(s.Items) != 1 || s.NextBeforeSeq != nil || s.Items[0].Message == nil || s.Items[0].Message.Seq != maxSeq-100 {
		t.Fatal(s)
	}
}

func TestMessageEventReadSnapshotsConcurrentCommit(t *testing.T) {
	for _, tc := range []struct {
		route, queryPrefix string
	}{
		{"/message-snapshot", "SELECT edit.seq,edit.occurred_at"},
		{"/message-events?after_seq=0", "SELECT e.kind,e.seq,e.message_id"},
	} {
		t.Run(tc.route, func(t *testing.T) {
			db := historyDatabase(t)
			runtime, _ := groupRuntime(t, db)
			f := newGroupsFixture(t, db, runtime)
			chat := messageChat(t, db, 0, userA, userB)
			m := eventSave(t, db, chat, userA, "snapshot before commit", "")
			lock, err := db.BeginTx(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = lock.Rollback() }()
			if _, err := lock.ExecContext(t.Context(), `LOCK TABLE history.attachments IN ACCESS EXCLUSIVE MODE`); err != nil {
				t.Fatal(err)
			}
			path := "/chats/" + chat + tc.route
			req, err := http.NewRequestWithContext(t.Context(), "GET", f.web.URL+path, nil)
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Authorization", "Bearer "+historyJWT(t, userB))
			type result struct {
				status int
				raw    []byte
				err    error
			}
			results := make(chan result, 1)
			go func() {
				res, err := f.web.Client().Do(req)
				if err != nil {
					results <- result{err: err}
					return
				}
				raw, err := io.ReadAll(res.Body)
				results <- result{res.StatusCode, raw, errors.Join(err, res.Body.Close())}
			}()
			// Authorization and H already ran. Delay only the projection's
			// query, then commit a newer edit and revoke B before it completes.
			waitMessageQuery(t, db, tc.queryPrefix, true)
			if seq := eventMutation(t, db, chat, m.ID, userA, "message.edited", "snapshot after commit"); seq != 2 {
				t.Fatal(seq)
			}
			groupExec(t, db, fmt.Sprintf(`DELETE FROM history.chat_members WHERE chat_id='%s' AND user_id='%s'`, chat, userB))
			if err := lock.Commit(); err != nil {
				t.Fatal(err)
			}
			out := <-results
			if out.err != nil || out.status != 200 {
				t.Fatal(out.status, out.err, string(out.raw))
			}
			if tc.route == "/message-snapshot" {
				s := decodeEventRead[reading.Snapshot](t, out.raw)
				if s.SnapshotSeq != 1 || s.LastMessageSeq != 1 || len(s.Items) != 1 || s.Items[0].VersionSeq != 1 ||
					s.Items[0].Message == nil || s.Items[0].Message.Body != "snapshot before commit" {
					t.Fatal(s)
				}
			} else {
				p := decodeEventRead[reading.EventPage](t, out.raw)
				assertEventReadPage(t, p, 1, 1, 1)
				if e := p.Events[0]; e.State.VersionSeq != 1 || e.State.Message == nil || e.State.Message.Body != "snapshot before commit" {
					t.Fatal(e)
				}
			}
			f.call(t, "GET", path, userB, "", 403, "chat_membership_required")
		})
	}
}

package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

func groupReadPage(t *testing.T, data []byte, want []int64, before, after bool) {
	t.Helper()
	var page reading.Page
	if err := json.Unmarshal(data, &page); err != nil {
		t.Fatal(err)
	}
	if page.Messages == nil || !slices.Equal(groupReadSeqs(page.Messages), want) ||
		page.MoreBefore != before || page.MoreAfter != after {
		t.Fatalf("group page seqs %v flags %v/%v, want %v %v/%v",
			groupReadSeqs(page.Messages), page.MoreBefore, page.MoreAfter, want, before, after)
	}
	if len(want) == 0 {
		if page.Before != nil || page.After != nil {
			t.Fatal("empty page exposed cursors")
		}
		return
	}
	if page.Before == nil || page.After == nil || *page.Before != want[0] || *page.After != want[len(want)-1] {
		t.Fatal("page cursors do not match returned rows")
	}
}

func groupReadSearch(t *testing.T, data []byte, want []int64, more bool) {
	t.Helper()
	var page reading.SearchPage
	if err := json.Unmarshal(data, &page); err != nil {
		t.Fatal(err)
	}
	if page.Messages == nil || !slices.Equal(groupReadSeqs(page.Messages), want) || page.HasMore != more {
		t.Fatalf("search seqs %v has_more=%v, want %v %v", groupReadSeqs(page.Messages), page.HasMore, want, more)
	}
	if len(want) == 0 {
		if page.NextAfterSeq != nil {
			t.Fatal("empty search exposed a cursor")
		}
	} else if page.NextAfterSeq == nil || *page.NextAfterSeq != want[len(want)-1] {
		t.Fatal("search cursor does not match last returned row")
	}
}

func groupReadSeqs(messages []reading.Message) []int64 {
	out := make([]int64, 0, len(messages))
	for _, m := range messages {
		out = append(out, m.Seq)
	}
	return out
}

func TestGroupReadClosedPeriodsIntegration(t *testing.T) {
	db := groupLinkDatabase(t)
	applyHistoryMigration(t, db, "000002_later_entries")
	f := newGroupLinkReplica(t, db)
	groupExec(t, db, "GRANT SELECT ON history.later_entries TO "+f.role)
	group := f.create(t, userA, `{"type":"closed","title":"Closed period test"}`)
	path := "/groups/" + group.ID + "/messages"
	contextPath := func(id string) string { return "/chats/" + group.ID + "/messages/" + id + "/context" }
	get := func(path, user string, status int, code string, tokens ...string) []byte {
		t.Helper()
		return f.action(t, "GET", path, user, "", "", status, code, tokens...)
	}
	groupSend(t, db, group.ID, userA, "needle before membership") // seq 1
	period := groupStart(t, db, group.ID, userB, "member")
	first := groupSend(t, db, group.ID, userA, "Needle first period") // seq 2
	groupSend(t, db, group.ID, userA, "needle inclusive upper bound") // seq 3
	groupEnd(t, db, group.ID, userB, period, true)
	gap := groupSend(t, db, group.ID, userA, "needle absent period") // seq 4

	get(path+"?before_seq=1", userB, 404, "group_not_found")
	get(path+"/search?q=needle", userB, 404, "group_not_found")
	f.call(t, "GET", contextPath(first), userB, "", 404, "not_found")
	// An empty period must not make its boundary visible.
	empty := groupStart(t, db, group.ID, userB, "member")
	groupReadPage(t, get(path, userB, 200, ""), []int64{2, 3}, false, false)
	groupEnd(t, db, group.ID, userB, empty, true)
	groupSend(t, db, group.ID, userA, "needle second gap") // seq 5
	newPeriod := groupStart(t, db, group.ID, userB, "member")
	if newPeriod == period {
		t.Fatal("expected a fresh membership period")
	}
	replyHidden := groupSend(t, db, group.ID, userA, "needle reply to unseen source") // seq 6
	groupExec(t, db, `UPDATE history.messages SET reply_to_message_id=$2 WHERE id=$1`, replyHidden, gap)
	// seq 7 is absent entirely; numerical continuity is not necessary.
	groupExec(t, db, `UPDATE history.chats SET last_seq=7 WHERE id=$1`, group.ID)
	replyVisible := groupSend(t, db, group.ID, userA, "needle reply to visible source %_") // seq 8
	groupExec(t, db, `UPDATE history.messages SET reply_to_message_id=$2 WHERE id=$1`, replyVisible, first)
	privateHide := groupSend(t, db, group.ID, userA, "needle privately hidden") // seq 9
	deleted := groupSend(t, db, group.ID, userA, "needle tombstone")            // seq 10
	groupExec(t, db, `UPDATE history.chats SET last_seq=12 WHERE id=$1`, group.ID)
	groupExec(t, db, `INSERT INTO history.message_mutation_events(chat_id,seq,kind,message_id,message_seq,actor_id,viewer_id,occurred_at)
 VALUES ($1,11,'message.hidden',$2,9,$3,$3,now()), ($1,12,'message.deleted',$4,10,$5,NULL,now())`,
		group.ID, privateHide, userB, deleted, userA)

	groupReadPage(t, get(path+"?limit=2", userB, 200, ""), []int64{6, 8}, true, false)
	groupReadPage(t, get(path+"?before_seq=6&limit=1", userB, 200, ""), []int64{3}, true, true)
	groupReadPage(t, get(path+"?after_seq=3&limit=1", userB, 200, ""), []int64{6}, true, true)
	groupReadPage(t, get(path+"?before_seq=2", userB, 200, ""), nil, false, false)
	groupReadPage(t, get(path+"?after_seq=8", userB, 200, ""), nil, false, false)
	groupReadPage(t, get(path, userA, 200, ""), []int64{1, 2, 3, 4, 5, 6, 8, 9}, false, false)
	groupReadSearch(t, get(path+"/search?q=NEEDLE&limit=2", userB, 200, ""), []int64{2, 3}, true)
	groupReadSearch(t, get(path+"/search?q=needle&after_seq=3&limit=3", userB, 200, ""), []int64{6, 8}, false)
	groupReadSearch(t, get(path+"/search?q="+url.QueryEscape("%_"), userB, 200, ""), []int64{8}, false)
	groupReadSearch(t, get(path+"/search?q=absent", userB, 200, ""), nil, false)
	if got := f.list(t, userB); len(got) != 1 || got[0].LastMessage == nil ||
		got[0].LastMessage.ID != replyVisible || got[0].Unread != 4 {
		t.Fatal("group list visibility differs from history", got)
	}

	for _, id := range []string{gap, privateHide, deleted} {
		f.call(t, "GET", contextPath(id), userB, "", 404, "not_found")
	}
	for _, tc := range []struct {
		id, quoteState, original string
		want                     []int64
		moreBefore, moreAfter    bool
	}{
		{replyHidden, "unavailable", "", []int64{3, 6, 8}, true, false},
		{replyVisible, "available", first, []int64{6, 8}, true, false},
	} {
		res := f.send(f.request(t, "GET", contextPath(tc.id)+"?limit=3&include_reply_quote=true", userB, "", ""))
		if res.err != nil || res.status != 200 || !slices.Equal(res.cache, []string{"private, no-store"}) {
			t.Fatalf("group context status=%d cache=%v error=%v", res.status, res.cache, res.err)
		}
		var out reading.MessageContext
		if err := json.Unmarshal(res.body, &out); err != nil || out.TargetMessageID != tc.id || out.ReplyQuote == nil ||
			out.ReplyQuote.State != tc.quoteState || !slices.Equal(groupReadSeqs(out.Messages), tc.want) ||
			out.MoreBefore != tc.moreBefore || out.MoreAfter != tc.moreAfter ||
			out.Before != tc.want[0] || out.After != tc.want[len(tc.want)-1] {
			t.Fatalf("wrong group window %#v, error %v", out, err)
		}
		if tc.original == "" {
			if out.ReplyQuote.ReplyOriginal != nil || bytes.Contains(res.body, []byte(gap)) {
				t.Fatal("unavailable quote exposed the source")
			}
		} else if out.ReplyQuote.ReplyOriginal == nil || out.ReplyQuote.MessageID != tc.original ||
			out.ReplyQuote.Excerpt != "Needle first period" {
			t.Fatal("visible quote missed its source")
		}
	}
	noProjection := f.call(t, "GET", contextPath(replyVisible)+"?limit=1", userB, "", 200, "")
	if bytes.Contains(noProjection, []byte("reply_quote")) {
		t.Fatal("quote was not opt-in")
	}

	// The separate Later feature has not launched for groups. Even a synthetic
	// pre-existing active record cannot get into the old client's list.
	groupExec(t, db, `INSERT INTO history.later_entries(user_id,message_id) VALUES ($1,$2)`, userB, first)
	oldLater := f.call(t, "GET", "/later", userB, "", 200, "")
	var later struct{ Entries []json.RawMessage }
	if err := json.Unmarshal(oldLater, &later); err != nil || later.Entries == nil || len(later.Entries) != 0 {
		t.Fatal("legacy Later is not an empty list", err, string(oldLater))
	}
	f.call(t, "POST", "/later", userB, `{"chat_id":"`+group.ID+`","message_id":"`+first+`","due_at":null}`, 404, "not_found")

	get(path, userC, 404, "group_not_found")
	get(path+"/search?q=needle", userC, 404, "group_not_found")
	// Leaving again removes all visibility, including closed earlier periods.
	groupEnd(t, db, group.ID, userB, newPeriod, true)
	get(path+"?after_seq=8", userB, 404, "group_not_found")
	f.call(t, "GET", contextPath(replyVisible), userB, "", 404, "not_found")
	var read, delivered int64
	if err := db.QueryRow(`SELECT last_read_seq,last_delivered_seq FROM history.group_member_state WHERE chat_id=$1 AND user_id=$2`,
		group.ID, userB).Scan(&read, &delivered); err != nil || read != 0 || delivered != 0 {
		t.Fatalf("read endpoint changed stored cursors: %d/%d (%v)", read, delivered, err)
	}
}

func TestGroupReadOpenLinkAndValidationIntegration(t *testing.T) {
	db := groupLinkDatabase(t)
	f := newGroupLinkReplica(t, db)
	replica := newGroupLinkReplica(t, db)
	group := f.create(t, userA, `{"type":"open","title":"Link history"}`)
	other := f.create(t, userA, `{"type":"open","title":"Different group"}`)
	closed := f.create(t, userA, `{"type":"closed","title":"Never grants link read"}`)
	path := "/groups/" + group.ID + "/messages"
	search := path + "/search?q=needle"
	linkPath := "/groups/" + group.ID + "/link"
	first := groupSend(t, db, group.ID, userA, "needle before any link")
	token, rev := currentGroupLink(t, f.action(t, "POST", linkPath, userA, `{"expected_revision":null}`, "", 200, ""))
	foreign, _ := currentGroupLink(t, f.action(t, "POST", "/groups/"+other.ID+"/link", userA, `{"expected_revision":null}`, "", 200, ""))
	groupSend(t, db, group.ID, userA, "needle after first link")
	get := func(path, user string, status int, code string, tokens ...string) []byte {
		t.Helper()
		return replica.action(t, "GET", path, user, "", "", status, code, tokens...)
	}
	get(path+"?limit=0", "", 401, "unauthorized", token)
	for _, bad := range []string{
		"/groups/not-a-uuid/messages", path + "?limit=0", path + "?limit=101", path + "?limit=1&limit=1",
		path + "?before_seq=0", path + "?after_seq=9007199254740992", path + "?before_seq=2&after_seq=1",
		path + "?ignored=1", path + "?after_seq=%ZZ", path + "/search",
		path + "/search?q=+", path + "/search?q=a&q=b", path + "/search?q=%00",
		path + "/search?q=needle&before_seq=1",
	} {
		get(bad, userB, 422, "invalid_pagination", token)
	}
	for _, tokens := range [][]string{nil, {foreign}, {token, token}, {token + "," + token}, {"bad"}} {
		get(path+"?after_seq=10", userB, 404, "group_not_found", tokens...)
	}
	get("/groups/"+closed.ID+"/messages", userB, 404, "group_not_found", token)
	get("/groups/"+missing+"/messages", userB, 404, "group_not_found", token)
	get(search, userB, 404, "group_not_found", token)
	groupReadPage(t, get(path+"?limit=1", userB, 200, "", token), []int64{2}, true, false)
	groupReadPage(t, get(path+"?before_seq=2", userB, 200, "", token), []int64{1}, false, true)
	groupReadPage(t, get(path+"?after_seq=2", userB, 200, "", token), nil, false, false)
	ctxPath := "/chats/" + group.ID + "/messages/" + first + "/context"
	denied := replica.send(replica.request(t, "GET", ctxPath, userB, "", "", token))
	if denied.err != nil || denied.status != 404 {
		t.Fatalf("reader got ordinary context, status=%d err=%v", denied.status, denied.err)
	}
	f.call(t, "POST", "/chats/"+group.ID+"/read", userB, `{"seq":2}`, 403, "chat_membership_required")
	f.call(t, "POST", "/later", userB, `{"chat_id":"`+group.ID+`","message_id":"`+first+`","due_at":null}`, 404, "not_found")
	if got := f.list(t, userB); len(got) != 0 {
		t.Fatal("history read created membership", got)
	}
	next, _ := currentGroupLink(t, f.action(t, "POST", linkPath, userA, `{"expected_revision":`+strconv.Quote(rev)+`}`, "", 200, ""))
	get(path+"?before_seq=2", userB, 404, "group_not_found", token)
	groupReadPage(t, get(path, userB, 200, "", next), []int64{1, 2}, false, false)
	groupReadPage(t, get(path, userA, 200, "", token, next), []int64{1, 2}, false, false)
	member := groupStart(t, db, group.ID, userB, "member")
	groupReadSearch(t, get(search, userB, 200, "", token), []int64{1, 2}, false)
	f.call(t, "GET", ctxPath, userB, "", 200, "")
	groupEnd(t, db, group.ID, userB, member, true)
	get(search, userB, 404, "group_not_found", next)
	groupReadPage(t, get(path, userB, 200, "", next), []int64{1, 2}, false, false)
	groupEnd(t, db, group.ID, userA, group.MembershipID, true)
	get(path, userB, 404, "group_not_found", next)
	get(path, userA, 404, "group_not_found", next)
}

func TestGroupReadLinkRotationSnapshotIntegration(t *testing.T) {
	db := groupLinkDatabase(t)
	f := newGroupLinkReplica(t, db)
	group := f.create(t, userA, `{"type":"open","title":"Rotation snapshot"}`)
	groupSend(t, db, group.ID, userA, "existing payload")
	path := "/groups/" + group.ID
	token, rev := currentGroupLink(t, f.action(t, "POST", path+"/link", userA, `{"expected_revision":null}`, "", 200, ""))
	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	groupExec(t, tx, `LOCK TABLE history.messages IN ACCESS EXCLUSIVE MODE`)

	// A lock on the page relation arrests the lookup after it has already
	// admitted the old link on its snapshot. The rotation in a separate
	// transaction changes admissions for subsequent requests, not this page.
	req := f.request(t, "GET", path+"/messages", userB, "", "", token)
	done := make(chan groupLinkReply, 1)
	go func() { done <- f.send(req) }()
	deadline := time.Now().Add(4 * time.Second)
	for {
		var waiting bool
		err := db.QueryRowContext(t.Context(), `SELECT EXISTS(SELECT FROM pg_locks
 WHERE relation='history.messages'::regclass AND mode='AccessShareLock' AND NOT granted)`).Scan(&waiting)
		if err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("page SELECT did not reach the barrier")
		}
		time.Sleep(10 * time.Millisecond)
	}
	next, _ := currentGroupLink(t, f.action(t, "POST", path+"/link", userA, `{"expected_revision":`+strconv.Quote(rev)+`}`, "", 200, ""))
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	select {
	case res := <-done:
		groupReadPage(t, checkGroupLinkResponse(t, res, http.StatusOK, ""), []int64{1}, false, false)
	case <-time.After(5 * time.Second):
		t.Fatal("in-flight request did not complete")
	}
	f.action(t, "GET", path+"/messages", userB, "", "", 404, "group_not_found", token)
	groupReadPage(t, f.action(t, "GET", path+"/messages", userB, "", "", 200, "", next), []int64{1}, false, false)
}

func TestGroupReadStorageFailureIntegration(t *testing.T) {
	db := groupLinkDatabase(t)
	f := newGroupLinkReplica(t, db)
	group := f.create(t, userA, `{"type":"closed","title":"Unavailable policy"}`)
	groupSend(t, db, group.ID, userA, "needle")
	path := "/groups/" + group.ID + "/messages"
	groupExec(t, db, `REVOKE SELECT ON history.group_membership_periods FROM `+f.role)
	for _, endpoint := range []string{path, path + "/search?q=needle"} {
		body := f.action(t, "GET", endpoint, userA, "", "", 503, "service_unavailable")
		if bytes.Contains(body, []byte("needle")) {
			t.Fatal("storage failure exposed message contents")
		}
	}
}

func TestGroupReadAttachmentMetadataScopeIntegration(t *testing.T) {
	db := groupLinkDatabase(t)
	f := newGroupLinkReplica(t, db)
	group := f.create(t, userA, `{"type":"closed","title":"Metadata scope"}`)
	other := f.create(t, userC, `{"type":"closed","title":"Other scope"}`)
	groupStart(t, db, group.ID, userB, "member")
	message := groupSend(t, db, group.ID, userA, "metadata fixture")

	// Synthetic import data: valid attachments in their stored order and
	// an inconsistent row in a different chat. No upload/download API,
	// actual file or live data is needed to verify the projection invariant.
	ids := []string{messageKey(t), messageKey(t), messageKey(t)}
	groupExec(t, db, `INSERT INTO history.attachments
 (id,chat_id,uploader_id,filename,content_type,size_bytes,reserved_bytes,state,expires_at,message_id,position)
 VALUES ($1,$4,$6,'first.txt','text/plain',3,0,'ready',now(),$8,0),
 ($2,$5,$7,'imported.txt','text/plain',5,0,'ready',now(),$8,1),
 ($3,$4,$6,'last.pdf','application/pdf',7,0,'ready',now(),$8,2)`,
		ids[0], ids[1], ids[2], group.ID, other.ID, userA, userC, message)

	assertMetadata := func(t *testing.T, item reading.Message) {
		t.Helper()
		if item.ID != message || len(item.Attachments) != 2 {
			t.Fatalf("unexpected metadata projection: target=%v, count=%d", item.ID == message, len(item.Attachments))
		}
		for i, want := range []struct {
			id, name, mediaType string
			size                int64
		}{
			{ids[0], "first.txt", "text/plain", 3},
			{ids[2], "last.pdf", "application/pdf", 7},
		} {
			got := item.Attachments[i]
			if got.ID != want.id || got.FileName != want.name || got.MediaType != want.mediaType ||
				got.SizeBytes != want.size || got.HasThumbnail {
				t.Fatalf("same-chat attachment metadata/order mismatch at %d", i)
			}
		}
	}

	path := "/groups/" + group.ID + "/messages"
	for _, endpoint := range []string{path, path + "/search?q=metadata"} {
		t.Run(endpoint, func(t *testing.T) {
			body := f.action(t, "GET", endpoint, userB, "", "", 200, "")
			var out struct{ Messages []reading.Message }
			if err := json.Unmarshal(body, &out); err != nil || len(out.Messages) != 1 {
				t.Fatalf("expected one visible message, got %d: %v", len(out.Messages), err)
			}
			assertMetadata(t, out.Messages[0])
		})
	}
	data := f.call(t, "GET", "/chats/"+group.ID+"/messages/"+message+"/context?limit=1", userB, "", 200, "")
	var window reading.MessageContext
	if err := json.Unmarshal(data, &window); err != nil || len(window.Messages) != 1 {
		t.Fatalf("expected one context message, got %d: %v", len(window.Messages), err)
	}
	assertMetadata(t, window.Messages[0])

	items := f.list(t, userB)
	if len(items) != 1 || items[0].LastMessage == nil {
		t.Fatal("expected one visible group with a last message")
	}
	assertMetadata(t, *items[0].LastMessage)
}

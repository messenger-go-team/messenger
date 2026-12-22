//go:build linux

package main

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"testing"
	"time"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/internal/frameguard"
	"github.com/messenger-go-team/messenger/services/history/internal/groups"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
)

type membershipDeleteResult struct {
	status int
	header http.Header
	body   []byte
	err    error
}

func TestGuardedGroupMembershipPriorityHTTP(t *testing.T) {
	db := historyDatabase(t)
	applyHistoryMigration(t, db, "000014_message_frame_guards")
	runtime, role := groupRuntime(t, db)
	groupExec(t, db, "GRANT EXECUTE ON FUNCTION history.message_frame_pending(uuid,uuid) TO "+role)
	_, direct := runtime.ExecContext(t.Context(), "UPDATE history.group_member_state SET role='owner' WHERE false")
	checkMessageEventError(t, direct, "42501")

	store := newFrameRoleFixture(t, db)
	groupExec(t, db, "UPDATE history.message_frame_gate SET enabled=true")
	prio := postgres.NewFramePriority(runtime)
	f := newMembershipFixture(t, db, runtime, groups.MembershipService{
		Repo:  &postgres.Repository{DB: runtime, FramePriority: prio},
		Users: testGroupUsers{},
		Resolve: func(_ context.Context, username string) (string, error) {
			if username != "carol" {
				return "", groups.ErrUserNotFound
			}
			return userC, nil
		},
	})
	// The real admission/close SQL uses the restricted History role. Only
	// the witness coordinates are fixture values: there is no socket in
	// this scheduling regression, but the committed grants are real.
	mount := frameguard.Identity{Installation: messageKey(t), Boot: messageKey(t), Device: 5, Inode: 9}
	owner := postgres.FrameOwner{ID: messageKey(t), Identity: mount, OwnerDevice: 5, OwnerInode: 11}
	capHash := bytes.Repeat([]byte{0x49}, 32)
	if ok, err := store.Register(t.Context(), owner, capHash); err != nil || !ok {
		t.Fatal(ok, err)
	}
	acquire := func(chat, viewer string, seq int64, slot int32) (*historyv1.GetMessageEventResponse, error) {
		return store.Acquire(t.Context(), &historyv1.AcquireMessageFrameRequest{
			Reference: &historyv1.GetMessageEventRequest{ChatId: chat, RequesterId: viewer, Seq: seq},
			Lane:      &historyv1.FrameLane{OwnerId: owner.ID, Slot: slot, Generation: 1},
		}, mount, capHash)
	}
	openGrant := func(chat, viewer string, seq int64, slot int32) {
		t.Helper()
		out, e := acquire(chat, viewer, seq, slot)
		if e != nil || out.GetEvent().GetKind() != historyv1.MessageEventKind_MESSAGE_EVENT_KIND_NEW || out.GetCreated() == nil {
			t.Fatal(out, e)
		}
	}
	closeGrant := func(slot int32) {
		t.Helper()
		if ok, err := store.Close(t.Context(), &historyv1.FrameLane{OwnerId: owner.ID, Slot: slot, Generation: 1}, capHash); err != nil || !ok {
			t.Fatal(ok, err)
		}
	}
	remove := func(group, membership, actor string) <-chan membershipDeleteResult {
		result := make(chan membershipDeleteResult, 1)
		token := historyJWT(t, actor)
		go func() {
			req, err := http.NewRequestWithContext(t.Context(), http.MethodDelete,
				f.web.URL+"/chats/groups/"+group+"/members/"+membership, nil)
			if err != nil {
				result <- membershipDeleteResult{err: err}
				return
			}
			req.Header.Set("Authorization", "Bearer "+token)
			res, err := f.web.Client().Do(req)
			if err != nil {
				result <- membershipDeleteResult{err: err}
				return
			}
			defer func() { _ = res.Body.Close() }()
			data, err := io.ReadAll(res.Body)
			result <- membershipDeleteResult{status: res.StatusCode, header: res.Header, body: data, err: err}
		}()
		return result
	}
	checkResult := func(c <-chan membershipDeleteResult, want int, code string) {
		t.Helper()
		select {
		case r := <-c:
			if r.err != nil {
				t.Fatal(r.err)
			}
			if want == 204 {
				if r.status != 204 || len(r.body) != 0 || r.header.Get("Cache-Control") != "no-store" {
					t.Fatal(r)
				}
			} else {
				assertGroupHTTP(t, r.status, r.header, r.body, want, code)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("group DELETE never resolved")
		}
	}
	// Observe the scheduling fence in PostgreSQL while the actual HTTP
	// request is still in flight; a fast error is not successful waiting.
	waitWriter := func(chat string, result <-chan membershipDeleteResult) {
		t.Helper()
		for until := time.Now().Add(180 * time.Millisecond); time.Now().Before(until); time.Sleep(time.Millisecond) {
			select {
			case early := <-result:
				t.Fatalf("group DELETE finished before writer could drain grants: HTTP %d (%v)", early.status, early.err)
			default:
			}
			var held bool
			err := db.QueryRowContext(t.Context(), `SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory'
				 AND classid=139 AND objsubid=2 AND objid::bigint=(hashtext(($1::uuid)::text)::bigint & 4294967295)
				 AND mode='ExclusiveLock' AND granted)`, chat).Scan(&held)
			if err != nil {
				t.Fatal(err)
			}
			if held {
				return
			}
		}
		t.Fatal("group DELETE never reserved writer priority")
	}
	unchanged := func(group, user, period string) {
		t.Helper()
		if active := activeGroupPeriod(t, db, group, user); !active.Valid || active.String != period {
			t.Fatalf("membership changed while grant was live: %v", active)
		}
	}

	next := f.create(t, userA, `{"type":"closed","title":"Active frame recipient"}`)
	bob := groupStart(t, db, next.ID, userB, "member")
	messageSeq := func(id string) int64 {
		t.Helper()
		var seq int64
		if err := db.QueryRowContext(t.Context(), "SELECT seq FROM history.messages WHERE id=$1", id).Scan(&seq); err != nil {
			t.Fatal(err)
		}
		return seq
	}
	first := messageSeq(groupSend(t, db, next.ID, userA, "frame under admission"))
	openGrant(next.ID, userB, first, 1)
	// Wrong actors must not reserve priority or replace domain errors by 503.
	checkResult(remove(next.ID, next.MembershipID, userB), 403, "group_owner_required")
	checkResult(remove(next.ID, bob, userC), 404, "group_not_found")
	checkResult(remove(next.ID, missing, userB), 403, "group_owner_required")
	checkResult(remove(next.ID, missing, userA), 404, "group_not_found")

	kick := remove(next.ID, bob, userA)
	waitWriter(next.ID, kick)
	// The same pending HTTP call, not a second retry, should complete
	// after Close. New admissions cannot overtake the priority writer.
	attempted := 0
	for until := time.Now().Add(100 * time.Millisecond); time.Now().Before(until); time.Sleep(3 * time.Millisecond) {
		out, err := acquire(next.ID, userB, first, 2)
		if out != nil || !errors.Is(err, postgres.ErrFrameUnavailable) {
			t.Fatalf("new admission overtook the leave/kick writer: %v %v", out, err)
		}
		attempted++
	}
	if attempted < 2 {
		t.Fatal("did not exercise repeated admission while writer waited")
	}
	unchanged(next.ID, userB, bob)
	select {
	case res := <-kick:
		t.Fatalf("DELETE finished before the grant reached Close: %+v", res)
	default:
	}
	closeGrant(1)
	checkResult(kick, 204, "")
	if active := activeGroupPeriod(t, db, next.ID, userB); active.Valid {
		t.Fatal("kick did not revoke membership", active)
	}
	if out, err := acquire(next.ID, userB, first, 2); out != nil || !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("commit before a retry still admitted the retired member: %v %v", out, err)
	}
	groupBounds(t, db, bob, 0, sql.NullInt64{Int64: first, Valid: true})
	checkResult(remove(next.ID, bob, userB), 204, "")
	checkResult(remove(next.ID, bob, userA), 204, "")
	// Verify ownership scoping even for an already closed interval.
	checkResult(remove(next.ID, bob, userC), 404, "group_not_found")

	// The only owner is leaving. An unresolved grant must not close their
	// group or cut off the grant by guessing it expired.
	openGrant(next.ID, userA, first, 3)
	// Replaying Bob's finished interval needs no priority or handoff wait.
	checkResult(remove(next.ID, bob, userB), 204, "")
	started := time.Now()
	checkResult(remove(next.ID, next.MembershipID, userA), 503, "service_unavailable")
	if d := time.Since(started); d < 100*time.Millisecond || d > 2*time.Second {
		t.Fatalf("priority waited outside its budget: %s", d)
	}
	unchanged(next.ID, userA, next.MembershipID)
	var closed bool
	if err := db.QueryRowContext(t.Context(), "SELECT group_closed_at IS NOT NULL FROM history.chats WHERE id=$1", next.ID).Scan(&closed); err != nil || closed {
		t.Fatal(closed, err)
	}
	closeGrant(3)
	checkResult(remove(next.ID, next.MembershipID, userA), 204, "")
	checkResult(remove(next.ID, next.MembershipID, userA), 204, "")
	if err := db.QueryRowContext(t.Context(), "SELECT group_closed_at IS NOT NULL FROM history.chats WHERE id=$1", next.ID).Scan(&closed); err != nil || !closed {
		t.Fatal(closed, err)
	}

	// Change only roles, not membership visibility, during a real pending
	// attempt. The preflight owner must not be allowed to kick after losing
	// that role. The following owner exit still promotes a successor.
	other := f.create(t, userA, `{"type":"closed","title":"Authority changes during wait"}`)
	bob = groupStart(t, db, other.ID, userB, "member")
	carol := groupStart(t, db, other.ID, userC, "member")
	latest := messageSeq(groupSend(t, db, other.ID, userA, "authority race"))
	openGrant(other.ID, userC, latest, 4)
	late := remove(other.ID, carol, userA)
	waitWriter(other.ID, late)
	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(t.Context(), "UPDATE history.group_member_state SET role='member' WHERE chat_id=$1 AND user_id=$2", other.ID, userA); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(t.Context(), "UPDATE history.group_member_state SET role='owner' WHERE chat_id=$1 AND user_id=$2", other.ID, userB); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	closeGrant(4)
	checkResult(late, 403, "group_owner_required")
	unchanged(other.ID, userC, carol)
	checkResult(remove(other.ID, bob, userB), 204, "")
	var successor string
	if err := db.QueryRowContext(t.Context(), "SELECT user_id FROM history.group_member_state WHERE chat_id=$1 AND role='owner'", other.ID).Scan(&successor); err != nil || successor != userA {
		t.Fatal(successor, err)
	}

	// Bob's live admission is unrelated to Carol's invite, exit and kick.
	// Keep it open across the real HTTP calls, not just before or after.
	scoped := f.create(t, userA, `{"type":"closed","title":"Recipient-specific membership changes"}`)
	bob = groupStart(t, db, scoped.ID, userB, "member")
	n := messageSeq(groupSend(t, db, scoped.ID, userA, "an older message for Bob"))
	openGrant(scoped.ID, userB, n, 5)
	stillPending := func() {
		t.Helper()
		var pending bool
		err := runtime.QueryRowContext(t.Context(), `SELECT history.message_frame_pending($1,$2)`, scoped.ID, userB).Scan(&pending)
		if err != nil || !pending {
			t.Fatalf("unrelated recipient's original grant was lost: pending=%v error=%v", pending, err)
		}
	}
	chatVersion := func() string {
		t.Helper()
		var txid string
		var seq int64
		err := db.QueryRowContext(t.Context(), "SELECT xmin::text,last_seq FROM history.chats WHERE id=$1", scoped.ID).Scan(&txid, &seq)
		if err != nil || seq != n {
			t.Fatalf("unexpected chat version or sequence: %q, %d, %v", txid, seq, err)
		}
		return txid
	}
	path, command := "/chats/groups/"+scoped.ID+"/members", messageKey(t)
	beforeInvite := chatVersion()
	invite(t, f, path, userA, `{"username":"Carol"}`, []string{command}, 204, "")
	afterInvite := chatVersion()
	if afterInvite == beforeInvite {
		t.Fatal("v12 no-op update must still version the row")
	}
	joined := activeGroupPeriod(t, db, scoped.ID, userC)
	if !joined.Valid {
		t.Fatal("invitation did not add Carol")
	}
	groupBounds(t, db, joined.String, n, sql.NullInt64{})
	invite(t, f, path, userA, `{"username":"Carol"}`, []string{command}, 204, "")
	if chatVersion() != afterInvite {
		t.Fatal("replaying an accepted invite changed the row version")
	}
	unchanged(scoped.ID, userC, joined.String)
	stillPending()

	checkResult(remove(scoped.ID, joined.String, userC), 204, "")
	groupBounds(t, db, joined.String, n, sql.NullInt64{Int64: n, Valid: true})
	stillPending()
	invite(t, f, path, userA, `{"username":"Carol"}`, []string{messageKey(t)}, 204, "")
	rejoined := activeGroupPeriod(t, db, scoped.ID, userC)
	if !rejoined.Valid || rejoined == joined {
		t.Fatalf("fresh invitation did not start a new interval: %v", rejoined)
	}
	checkResult(remove(scoped.ID, rejoined.String, userA), 204, "")
	groupBounds(t, db, rejoined.String, n, sql.NullInt64{Int64: n, Valid: true})
	stillPending()

	// Actual changes to chat-wide projection are still refused, even by
	// direct SQL on the isolated owner connection. No raw runtime writes.
	for _, change := range []struct{ stmt, code string }{
		{"UPDATE history.chats SET group_closed_at=clock_timestamp() WHERE id=$1", "55P03"},
		// v9 already forbids this type of change before a frame check.
		{"UPDATE history.chats SET group_kind='open' WHERE id=$1", "23514"},
		{"UPDATE history.chats SET type='personal' WHERE id=$1", "55P03"},
		{"UPDATE history.chats SET id=gen_random_uuid() WHERE id=$1", "55P03"},
		{"DELETE FROM history.chats WHERE id=$1", "55P03"},
	} {
		_, err := db.ExecContext(t.Context(), change.stmt, scoped.ID)
		checkMessageEventError(t, err, change.code)
	}
	stillPending()

	// Promotion does not revoke the successor. Bob can retain his own
	// outstanding grant as he becomes owner, but his own exit must wait.
	checkResult(remove(scoped.ID, scoped.MembershipID, userA), 204, "")
	if err := db.QueryRowContext(t.Context(), "SELECT user_id FROM history.group_member_state WHERE chat_id=$1 AND role='owner'", scoped.ID).Scan(&successor); err != nil || successor != userB {
		t.Fatal(successor, err)
	}
	stillPending()
	checkResult(remove(scoped.ID, bob, userB), 503, "service_unavailable")
	unchanged(scoped.ID, userB, bob)
	stillPending()
	closeGrant(5)
	checkResult(remove(scoped.ID, bob, userB), 204, "")
	if err := db.QueryRowContext(t.Context(), "SELECT group_closed_at IS NOT NULL FROM history.chats WHERE id=$1", scoped.ID).Scan(&closed); err != nil || !closed {
		t.Fatal(closed, err)
	}
}

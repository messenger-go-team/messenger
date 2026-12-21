package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/messenger-go-team/messenger/services/history/internal/groups"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
)

func TestGroupOwnerExitHTTPLifecycle(t *testing.T) {
	for _, kind := range []string{"closed", "open"} {
		t.Run(kind, func(t *testing.T) {
			db := historyDatabase(t)
			runtime, _ := groupRuntime(t, db)
			var calls atomic.Int32
			f := newMembershipFixture(t, db, runtime, groups.MembershipService{
				Repo: &postgres.Repository{DB: runtime}, Users: testGroupUsers{},
				Resolve: func(_ context.Context, username string) (string, error) {
					calls.Add(1)
					switch username {
					case "bob_2":
						return userB, nil
					case "alice_1":
						return userA, nil
					default:
						return "", groups.ErrUserNotFound
					}
				},
			})
			// Compare actual personal HTTP on the same handler tree before and
			// after group changes, including the attachment route.
			created := f.call(t, "POST", "/chats/personal", userA, `{"user_id":"`+userB+`"}`, 201, "")
			var personal struct{ ID string }
			if err := json.Unmarshal(created, &personal); err != nil || personal.ID == "" {
				t.Fatalf("invalid personal chat result: %s (%v)", created, err)
			}
			before := f.call(t, "GET", "/chats", userA, "", 200, "")
			beforeHistory := f.call(t, "GET", "/chats/"+personal.ID+"/messages", userA, "", 200, "")
			f.call(t, "GET", "/chats/"+personal.ID+"/attachments/"+missing, "", "", 401, "unauthorized")

			g := f.create(t, userA, `{"type":"`+kind+`","title":"Owner transfer"}`)
			path := "/chats/groups/" + g.ID + "/members"
			msg := groupSend(t, db, g.ID, userA, "retained original author")
			key := messageKey(t)
			bob := `{"username":"bob_2"}`
			if kind == "closed" {
				invite(t, f, path, userA, bob, []string{key}, 204, "")
			} else {
				// The future link join is #354. Exercise the storage
				// entry point it must use, not a stub public endpoint.
				groupStart(t, runtime, g.ID, userB, "member")
			}
			firstB := activeGroupPeriod(t, db, g.ID, userB).String
			groupSend(t, db, g.ID, userB, "successor message")
			f.call(t, "DELETE", path+"/"+g.MembershipID, userB, "", 403, "group_owner_required")
			f.call(t, "DELETE", path+"/"+g.MembershipID, userA, "", 204, "")
			f.call(t, "DELETE", path+"/"+g.MembershipID, userA, "", 204, "")
			f.call(t, "DELETE", path+"/"+firstB, userA, "", 404, "group_not_found")
			f.call(t, "GET", path, userA, "", 404, "group_not_found")
			groupBounds(t, db, g.MembershipID, 0, sql.NullInt64{Int64: 2, Valid: true})
			groupBounds(t, db, firstB, 1, sql.NullInt64{})
			var roster groups.Members
			data := f.call(t, "GET", path, userB, "", 200, "")
			if err := json.Unmarshal(data, &roster); err != nil || roster.OwnerID != userB ||
				len(roster.Members) != 1 || roster.Members[0].MembershipID != firstB {
				t.Fatalf("role transfer did not preserve the successor's period: %s (%v)", data, err)
			}
			list := f.list(t, userB)
			if len(list) != 1 || list[0].OwnerID != userB || list[0].MembershipID != firstB ||
				list[0].LastMessage == nil || list[0].LastMessage.Seq != 2 || len(f.list(t, userA)) != 0 {
				t.Fatalf("post-transfer lists inconsistent: %+v", list)
			}

			seen := calls.Load()
			invite(t, f, path, userA, bob, []string{key}, 404, "group_not_found")
			if calls.Load() != seen {
				t.Fatal("former owner's replay reached Auth")
			}
			if kind == "closed" {
				invite(t, f, path, userB, `{"username":"alice_1"}`, []string{messageKey(t)}, 204, "")
			} else {
				groupStart(t, runtime, g.ID, userA, "member")
			}
			newA := activeGroupPeriod(t, db, g.ID, userA).String
			f.call(t, "DELETE", path+"/"+g.MembershipID, userA, "", 204, "")
			if activeGroupPeriod(t, db, g.ID, userA).String != newA || newA == g.MembershipID {
				t.Fatal("old owner replay affected the new period")
			}
			f.call(t, "DELETE", path+"/"+newA, userA, "", 204, "")
			f.call(t, "DELETE", path+"/"+firstB, userB, "", 204, "")
			f.call(t, "DELETE", path+"/"+firstB, userB, "", 204, "")
			f.call(t, "DELETE", path+"/"+firstB, userA, "", 404, "group_not_found")
			f.call(t, "GET", path, userB, "", 404, "group_not_found")
			invite(t, f, path, userB, bob, []string{messageKey(t)}, 404, "group_not_found")
			if len(f.list(t, userB)) != 0 {
				t.Fatal("closed group remained in active list")
			}
			assertClosedGroup(t, db, runtime, g.ID, kind, 2)
			var author, body string
			if err := db.QueryRowContext(t.Context(), `SELECT sender_id,body FROM history.messages WHERE id=$1`, msg).
				Scan(&author, &body); err != nil || author != userA || body != "retained original author" {
				t.Fatalf("original message or author changed: %q, %q, %v", author, body, err)
			}
			if after := f.call(t, "GET", "/chats", userA, "", 200, ""); !bytes.Equal(before, after) {
				t.Fatalf("personal listing changed: before %s; after %s", before, after)
			}
			if after := f.call(t, "GET", "/chats/"+personal.ID+"/messages", userA, "", 200, ""); !bytes.Equal(beforeHistory, after) {
				t.Fatalf("personal history changed: before %s; after %s", beforeHistory, after)
			}
		})
	}
}

func assertClosedGroup(t *testing.T, db, runtime *sql.DB, chat, kind string, seq int64) {
	t.Helper()
	var ts sql.NullTime
	var gotKind string
	var lastSeq int64
	var active int
	if err := db.QueryRowContext(t.Context(), `SELECT group_closed_at,group_kind,last_seq,
		(SELECT count(*) FROM history.group_member_state WHERE chat_id=$1 AND current_membership_id IS NOT NULL)
		FROM history.chats WHERE id=$1`, chat).Scan(&ts, &gotKind, &lastSeq, &active); err != nil ||
		!ts.Valid || gotKind != kind || active != 0 || lastSeq != seq {
		t.Fatalf("closed group: %v %s seq=%d active=%d (%v)", ts, gotKind, lastSeq, active, err)
	}
	// Both a prior participant and a new UUID are denied even when the
	// storage function is called directly under deployed runtime grants.
	for _, request := range []struct{ user, role string }{{userA, "member"}, {userC, "member"}, {userC, "owner"}} {
		var period sql.NullString
		err := runtime.QueryRowContext(t.Context(), `SELECT history.start_group_membership($1,$2,$3)`,
			chat, request.user, request.role).Scan(&period)
		if err != nil || period.Valid {
			t.Fatalf("closed group accepted %s start for %s: %v (%v)", request.role, request.user, period, err)
		}
	}
	_, err := runtime.ExecContext(t.Context(), `UPDATE history.chats SET group_closed_at=NULL WHERE id=$1`, chat)
	groupPGCode(t, err, "42501")
}

func TestGroupOwnerSuccessorCurrentPeriodAndUUID(t *testing.T) {
	db := historyDatabase(t)
	runtime, _ := groupRuntime(t, db)
	for _, tc := range []struct {
		name, bobJoined, carolJoined, want string
	}{
		{"rejoined Bob is younger", "2026-01-03", "2026-01-02", userC},
		{"same timestamp uses UUID not insertion order", "2026-01-02", "2026-01-02", userB},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := groupCreate(t, db, "closed", 0)
			owner := groupStart(t, runtime, g, userA, "owner")
			firstBob := groupStart(t, runtime, g, userB, "member")
			groupExec(t, db, `UPDATE history.group_membership_periods SET joined_at='2026-01-01' WHERE membership_id=$1`, firstBob)
			carol := groupStart(t, runtime, g, userC, "member")
			groupEnd(t, runtime, g, userB, firstBob, true)
			bob := groupStart(t, runtime, g, userB, "member")
			groupExec(t, db, `UPDATE history.group_membership_periods SET joined_at=$1::date WHERE membership_id=$2`, tc.bobJoined, bob)
			groupExec(t, db, `UPDATE history.group_membership_periods SET joined_at=$1::date WHERE membership_id=$2`, tc.carolJoined, carol)
			groupEnd(t, runtime, g, userA, owner, true)
			var successor string
			if err := db.QueryRowContext(t.Context(), `SELECT user_id FROM history.group_member_state
				WHERE chat_id=$1 AND role='owner'`, g).Scan(&successor); err != nil || successor != tc.want {
				t.Fatalf("successor=%q (%v), want %q", successor, err, tc.want)
			}
		})
	}
}

func TestGroupOwnerParallelExitHTTP(t *testing.T) {
	db := historyDatabase(t)
	runtime, _ := groupRuntime(t, db)
	f := newMembershipFixture(t, db, runtime, groups.MembershipService{
		Repo: &postgres.Repository{DB: runtime}, Users: testGroupUsers{},
	})
	g := f.create(t, userA, `{"type":"open","title":"Parallel exits"}`)
	bob := groupStart(t, runtime, g.ID, userB, "member")
	carol := groupStart(t, runtime, g.ID, userC, "member")
	groupSend(t, db, g.ID, userA, "before concurrent exits")
	path := "/chats/groups/" + g.ID + "/members/"
	batch := func(leaves ...[2]string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		holder, err := db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = holder.Rollback() }()
		var holderPID int
		if err := holder.QueryRowContext(ctx, `SELECT pg_backend_pid() FROM history.chats WHERE id=$1 FOR UPDATE`, g.ID).Scan(&holderPID); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, len(leaves))
		for _, leave := range leaves {
			token := historyJWT(t, leave[0])
			go func() {
				req, err := http.NewRequestWithContext(ctx, "DELETE", f.web.URL+path+leave[1], nil)
				if err != nil {
					done <- err
					return
				}
				req.Header.Set("Authorization", "Bearer "+token)
				res, err := f.web.Client().Do(req)
				if err != nil {
					done <- err
					return
				}
				defer func() { _ = res.Body.Close() }()
				b, err := io.ReadAll(res.Body)
				if err == nil && (res.StatusCode != 204 || len(b) != 0 || res.Header.Get("Cache-Control") != "no-store") {
					err = fmt.Errorf("DELETE %s returned %d %q", leave[1], res.StatusCode, b)
				}
				done <- err
			}()
		}
		ticker := time.NewTicker(5 * time.Millisecond)
		defer ticker.Stop()
		// Wait for one request to be blocked by the holder and for the
		// remaining requests to queue behind that lock, not just for scheduling.
		for {
			select {
			case err := <-done:
				t.Fatalf("request returned before chat lock was released: %v", err)
			case <-ctx.Done():
				t.Fatal("DELETE requests did not contend on the chat lock")
			case <-ticker.C:
				var waiters int
				err := db.QueryRowContext(ctx, `WITH RECURSIVE blocked(pid) AS (
					SELECT $1::integer UNION SELECT s.pid FROM pg_stat_activity s, blocked b
					WHERE s.datname=current_database() AND b.pid=ANY(pg_blocking_pids(s.pid))
				) SELECT count(*)-1 FROM blocked`, holderPID).Scan(&waiters)
				if err != nil {
					t.Fatal(err)
				}
				if waiters == len(leaves) {
					goto release
				}
			}
		}
	release:
		if err := holder.Commit(); err != nil {
			t.Fatal(err)
		}
		for range leaves {
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-ctx.Done():
				t.Fatal("parallel DELETE timed out")
			}
		}
	}
	batch([2]string{userA, g.MembershipID}, [2]string{userB, bob})
	list := f.list(t, userC)
	if len(list) != 1 || list[0].OwnerID != userC || list[0].MembershipID != carol {
		t.Fatalf("parallel departures left inconsistent ownership: %+v", list)
	}
	batch([2]string{userC, carol}, [2]string{userC, carol}, [2]string{userA, g.MembershipID})
	assertClosedGroup(t, db, runtime, g.ID, "open", 1)
	assertMessageCounts(t, db, g.ID, 1, 1)
}

func TestGroupOwnerStaleSnapshotCannotMissConcurrentJoin(t *testing.T) {
	db := historyDatabase(t)
	runtime, _ := groupRuntime(t, db)
	chat := groupCreate(t, db, "open", 0)
	owner := groupStart(t, runtime, chat, userA, "owner")
	stale, err := runtime.BeginTx(t.Context(), &sql.TxOptions{Isolation: sql.LevelRepeatableRead})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = stale.Rollback() }()
	var count int
	if err := stale.QueryRowContext(t.Context(), `SELECT count(*) FROM history.group_member_state WHERE chat_id=$1`, chat).Scan(&count); err != nil || count != 1 {
		t.Fatalf("unexpected snapshot: %d (%v)", count, err)
	}
	bob := groupStart(t, runtime, chat, userB, "member")
	_, err = stale.ExecContext(t.Context(), `SELECT history.end_group_membership($1,$2,$3)`, chat, userA, owner)
	groupPGCode(t, err, "40001")
	if err := stale.Rollback(); err != nil {
		t.Fatal(err)
	}
	groupEnd(t, runtime, chat, userA, owner, true)
	var current, role string
	if err := db.QueryRowContext(t.Context(), `SELECT current_membership_id,role
		FROM history.group_member_state WHERE chat_id=$1 AND user_id=$2`, chat, userB).Scan(&current, &role); err != nil ||
		current != bob || role != "owner" {
		t.Fatalf("retry failed to promote joined member: %q %q (%v)", current, role, err)
	}
}

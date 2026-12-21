package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/lib/pq"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
)

type groupSQL interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func groupExec(t *testing.T, db groupSQL, query string, args ...any) {
	t.Helper()
	if _, err := db.ExecContext(t.Context(), query, args...); err != nil {
		t.Fatal(err)
	}
}

func groupCreate(t *testing.T, db groupSQL, kind string, seq int64) string {
	t.Helper()
	var id string
	if err := db.QueryRowContext(t.Context(), `INSERT INTO history.chats(type,group_kind,last_seq)
		VALUES ('group',$1,$2) RETURNING id`, kind, seq).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func groupStart(t *testing.T, db groupSQL, chat, user, role string) string {
	t.Helper()
	var id string
	if err := db.QueryRowContext(t.Context(), `SELECT history.start_group_membership($1,$2,$3)`,
		chat, user, role).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func groupEnd(t *testing.T, db groupSQL, chat, user, period string, want bool) {
	t.Helper()
	var got bool
	if err := db.QueryRowContext(t.Context(), `SELECT history.end_group_membership($1,$2,$3)`,
		chat, user, period).Scan(&got); err != nil || got != want {
		t.Fatalf("end period: %v, %v; want %v", got, err, want)
	}
}

func groupSave(ctx context.Context, tx *sql.Tx, chat, user, body string) (string, error) {
	var seq int64
	if err := tx.QueryRowContext(ctx, `UPDATE history.chats SET last_seq=last_seq+1 WHERE id=$1 RETURNING last_seq`,
		chat).Scan(&seq); err != nil {
		return "", err
	}
	var id string
	err := tx.QueryRowContext(ctx, `INSERT INTO history.messages(chat_id,sender_id,seq,client_msg_id,body)
		VALUES($1,$2,$3,gen_random_uuid(),$4) RETURNING id`, chat, user, seq, body).Scan(&id)
	return id, err
}

func groupSend(t *testing.T, db *sql.DB, chat, user, body string) string {
	t.Helper()
	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	id, err := groupSave(t.Context(), tx, chat, user, body)
	if err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	return id
}

func groupPGCode(t *testing.T, err error, code string) {
	t.Helper()
	var pg *pgconn.PgError
	if !errors.As(err, &pg) || pg.Code != code {
		t.Fatalf("SQL error = %v, want %s", err, code)
	}
}

func groupBounds(t *testing.T, db groupSQL, id string, after int64, through sql.NullInt64) {
	t.Helper()
	var lower int64
	var upper sql.NullInt64
	if err := db.QueryRowContext(t.Context(), `SELECT joined_after_seq,left_through_seq
		FROM history.group_membership_periods WHERE membership_id=$1`, id).Scan(&lower, &upper); err != nil || lower != after || upper != through {
		t.Fatalf("bounds %s = (%d, %v], error %v; want (%d, %v]", id, lower, upper, err, after, through)
	}
}

func TestGroupMembershipStorageIntegration(t *testing.T) {
	f := newReadingFixture(t)
	db := f.db
	personal := messageChat(t, db, 0, userA, userB)
	f.seedBody(t, personal, userB, 1, "personal legacy history", "2026-01-01T10:00:00Z")
	before := f.request(t, http.MethodGet, "/chats", userA, "", http.StatusOK)

	group := groupCreate(t, db, "closed", 0)
	owner := groupStart(t, db, group, userB, "owner")
	groupBounds(t, db, owner, 0, sql.NullInt64{})
	groupSend(t, db, group, userB, "pre-entry")
	p1 := groupStart(t, db, group, userA, "member")
	groupBounds(t, db, p1, 1, sql.NullInt64{})
	if id := groupStart(t, db, group, userA, "member"); id != p1 {
		t.Fatalf("second start created another membership: %s vs %s", id, p1)
	}
	groupSend(t, db, group, userB, "incoming during first interval")
	original := groupSend(t, db, group, userA, "authored during first interval")
	groupExec(t, db, `UPDATE history.group_member_state SET last_read_seq=1,last_delivered_seq=2
		WHERE chat_id=$1 AND user_id=$2`, group, userA)
	groupEnd(t, db, group, userA, p1, true)
	groupBounds(t, db, p1, 1, sql.NullInt64{Int64: 3, Valid: true})
	assertCurrent := func(want sql.NullString, read, delivered int64) {
		t.Helper()
		var current sql.NullString
		var gotRead, gotDelivered int64
		if err := db.QueryRowContext(t.Context(), `SELECT current_membership_id,last_read_seq,last_delivered_seq
			FROM history.group_member_state WHERE chat_id=$1 AND user_id=$2`, group, userA).
			Scan(&current, &gotRead, &gotDelivered); err != nil || current != want || gotRead != read || gotDelivered != delivered {
			t.Fatalf("current=%v cursors=(%d,%d), err=%v; want %v/%d/%d", current, gotRead, gotDelivered, err, want, read, delivered)
		}
	}
	assertCurrent(sql.NullString{}, 1, 2)
	assertMessageCounts(t, db, group, 3, 3)
	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	_, err = groupSave(t.Context(), tx, group, userA, "must not save after exit")
	groupPGCode(t, err, "23503")
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	assertMessageCounts(t, db, group, 3, 3)
	groupSend(t, db, group, userB, "hidden fourth")
	groupSend(t, db, group, userB, "hidden fifth")
	p2 := groupStart(t, db, group, userA, "member")
	if p2 == p1 {
		t.Fatal("returned member reused old period")
	}
	groupEnd(t, db, group, userA, p1, false)
	groupEnd(t, db, group, userA, owner, false)
	assertCurrent(sql.NullString{String: p2, Valid: true}, 1, 2)
	groupBounds(t, db, p1, 1, sql.NullInt64{Int64: 3, Valid: true})
	groupBounds(t, db, p2, 5, sql.NullInt64{})
	groupSend(t, db, group, userB, "incoming during second period")
	groupEnd(t, db, group, userB, owner, true)
	groupBounds(t, db, owner, 0, sql.NullInt64{Int64: 6, Valid: true})
	assertMessageCounts(t, db, group, 6, 6)
	var activeOwner string
	if err := db.QueryRowContext(t.Context(), `SELECT current_membership_id FROM history.group_member_state
		WHERE chat_id=$1 AND user_id=$2 AND role='owner'`, group, userA).Scan(&activeOwner); err != nil || activeOwner != p2 {
		t.Fatalf("owner transfer changed the successor's period: %q, %v", activeOwner, err)
	}
	assertCurrent(sql.NullString{String: p2, Valid: true}, 1, 2)

	var author, body string
	var seq int64
	if err := db.QueryRowContext(t.Context(), `SELECT sender_id,body,seq FROM history.messages WHERE id=$1`,
		original).Scan(&author, &body, &seq); err != nil || author != userA || body != "authored during first interval" || seq != 3 {
		t.Fatalf("old message changed: %q %q %d %v", author, body, seq, err)
	}
	// This is an assertion on persisted intervals, not a new group read route.
	var visible []int64
	if err := db.QueryRowContext(t.Context(), `SELECT ARRAY(
		SELECT m.seq FROM history.messages m
		WHERE m.chat_id=$1 AND EXISTS (
			SELECT FROM history.group_membership_periods p
			WHERE p.chat_id=$1 AND p.user_id=$2 AND p.joined_after_seq<m.seq
			AND (p.left_through_seq IS NULL OR p.left_through_seq>=m.seq)
		) ORDER BY m.seq)`, group, userA).Scan(pq.Array(&visible)); err != nil || !slices.Equal(visible, []int64{2, 3, 6}) {
		t.Fatalf("interval union = %v, want [2 3 6]: %v", visible, err)
	}

	// Managed groups never populate the legacy active roster. Even an active
	// member cannot use the old endpoints to bypass the future group filter.
	after := f.request(t, http.MethodGet, "/chats", userA, "", http.StatusOK)
	if string(before) != string(after) || !strings.Contains(string(after), "personal legacy history") {
		t.Fatalf("bare personal list changed: before %s after %s", before, after)
	}
	data := f.request(t, http.MethodGet, "/chats/"+group+"/messages", userA, "", http.StatusForbidden)
	var failure struct{ Code string }
	if err := json.Unmarshal(data, &failure); err != nil || failure.Code != "chat_membership_required" || strings.Contains(string(data), body) {
		t.Fatalf("group entered legacy history or wrong failure: %s", data)
	}
	_, err = messages.New(f.repo).Save(t.Context(), messages.Input{ChatID: group, SenderID: userA, ClientID: messageKey(t), Body: "legacy gRPC write"})
	if !errors.Is(err, messages.ErrNotMember) {
		t.Fatalf("legacy SaveMessage group error = %v, want not member", err)
	}
	assertMessageCounts(t, db, group, 6, 6)

	// Valid equal bounds at the safe integer limit; never calculate seq+1.
	empty := groupCreate(t, db, "open", messages.MaxSeq)
	groupStart(t, db, empty, userB, "owner")
	pMax := groupStart(t, db, empty, userA, "member")
	groupEnd(t, db, empty, userA, pMax, true)
	groupBounds(t, db, pMax, messages.MaxSeq, sql.NullInt64{Int64: messages.MaxSeq, Valid: true})
}

func TestGroupMembershipSerializesWithMessageSequence(t *testing.T) {
	db := historyDatabase(t)
	chat := groupCreate(t, db, "closed", 0)
	groupStart(t, db, chat, userB, "owner")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	var pid int
	if err := conn.QueryRowContext(ctx, "SELECT pg_backend_pid()").Scan(&pid); err != nil {
		t.Fatal(err)
	}
	withBlockedChange := func(message string, change func() error) {
		t.Helper()
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback() }()
		if _, err := groupSave(ctx, tx, chat, userB, message); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- change() }()
		ticker := time.NewTicker(5 * time.Millisecond)
		defer ticker.Stop()
		waiting := false
		for !waiting {
			select {
			case err := <-done:
				t.Fatalf("membership change escaped the chat lock: %v", err)
			case <-ctx.Done():
				t.Fatal("membership change never waited for writer")
			case <-ticker.C:
				if err := db.QueryRowContext(ctx, `SELECT cardinality(pg_blocking_pids($1)) > 0`, pid).Scan(&waiting); err != nil {
					t.Fatal(err)
				}
			}
		}
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
		case <-ctx.Done():
			t.Fatal("membership change did not finish")
		}
	}
	var period string
	withBlockedChange("before join", func() error {
		return conn.QueryRowContext(ctx, `SELECT history.start_group_membership($1,$2,'member')`,
			chat, userA).Scan(&period)
	})
	groupBounds(t, db, period, 1, sql.NullInt64{})
	var ended bool
	withBlockedChange("before leave", func() error {
		return conn.QueryRowContext(ctx, `SELECT history.end_group_membership($1,$2,$3)`,
			chat, userA, period).Scan(&ended)
	})
	if !ended {
		t.Fatal("the current period did not end")
	}
	groupBounds(t, db, period, 1, sql.NullInt64{Int64: 2, Valid: true})
}

// Membership state must not be used by a transaction whose REPEATABLE READ
// snapshot predates an exit or rejoin.
func TestGroupMembershipRejectsStaleRepeatableRead(t *testing.T) {
	db := historyDatabase(t)
	run := func(t *testing.T, rejoin bool, operation func(context.Context, *sql.Tx, string, string) error) {
		t.Helper()
		chat := groupCreate(t, db, "closed", 0)
		groupStart(t, db, chat, userB, "owner")
		period := groupStart(t, db, chat, userA, "member")
		original := groupSend(t, db, chat, userA, "persisted before exit")

		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		stale, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = stale.Rollback() }()
		var captured string
		if err := stale.QueryRowContext(ctx, `SELECT current_membership_id FROM history.group_member_state
			WHERE chat_id=$1 AND user_id=$2`, chat, userA).Scan(&captured); err != nil || captured != period {
			t.Fatalf("snapshot current period = %q, want %q: %v", captured, period, err)
		}

		// Commit on a separate connection only after pinning the first snapshot.
		groupEnd(t, db, chat, userA, period, true)
		groupBounds(t, db, period, 0, sql.NullInt64{Int64: 1, Valid: true})
		var wantCurrent sql.NullString
		if rejoin {
			next := groupStart(t, db, chat, userA, "member")
			if next == period {
				t.Fatal("rejoin reused the closed interval")
			}
			groupBounds(t, db, next, 1, sql.NullInt64{})
			wantCurrent = sql.NullString{String: next, Valid: true}
		}
		var stillVisible string
		if err := stale.QueryRowContext(ctx, `SELECT current_membership_id FROM history.group_member_state
			WHERE chat_id=$1 AND user_id=$2`, chat, userA).Scan(&stillVisible); err != nil || stillVisible != period {
			t.Fatalf("snapshot no longer represents the stale active period: %q, %v", stillVisible, err)
		}

		groupPGCode(t, operation(ctx, stale, chat, wantCurrent.String), "40001")
		if err := stale.Rollback(); err != nil {
			t.Fatal(err)
		}
		assertMessageCounts(t, db, chat, 1, 1)
		groupBounds(t, db, period, 0, sql.NullInt64{Int64: 1, Valid: true})
		var current sql.NullString
		if err := db.QueryRowContext(ctx, `SELECT current_membership_id FROM history.group_member_state
			WHERE chat_id=$1 AND user_id=$2`, chat, userA).Scan(&current); err != nil || current != wantCurrent {
			t.Fatalf("stale transaction changed active membership: %v, %v", current, err)
		}
		var sender string
		if err := db.QueryRowContext(ctx, `SELECT sender_id FROM history.messages WHERE id=$1`, original).
			Scan(&sender); err != nil || sender != userA {
			t.Fatalf("old message lost its author: %q, %v", sender, err)
		}
		if rejoin {
			groupEnd(t, db, chat, userA, period, false)
			groupBounds(t, db, wantCurrent.String, 1, sql.NullInt64{})
			groupEnd(t, db, chat, userA, wantCurrent.String, true)
			groupBounds(t, db, wantCurrent.String, 1, sql.NullInt64{Int64: 1, Valid: true})
		}
	}

	t.Run("save", func(t *testing.T) {
		run(t, false, func(ctx context.Context, tx *sql.Tx, chat, _ string) error {
			_, err := groupSave(ctx, tx, chat, userA, "must not save after exit")
			return err
		})
	})
	t.Run("start", func(t *testing.T) {
		run(t, false, func(ctx context.Context, tx *sql.Tx, chat, _ string) error {
			var current string
			return tx.QueryRowContext(ctx, `SELECT history.start_group_membership($1,$2,'member')`,
				chat, userA).Scan(&current)
		})
	})
	t.Run("end after rejoin", func(t *testing.T) {
		// Looking up the requested period in the stale snapshot would report
		// false without ever checking that the member state has changed.
		run(t, true, func(ctx context.Context, tx *sql.Tx, chat, period string) error {
			var ended bool
			return tx.QueryRowContext(ctx, `SELECT history.end_group_membership($1,$2,$3)`,
				chat, userA, period).Scan(&ended)
		})
	})
}

func TestGroupMembershipUpgradeWithRuntimeRole(t *testing.T) {
	db := historyDatabaseV8(t)
	role := "history_group_" + strings.ReplaceAll(messageKey(t), "-", "")[:12]
	pass := messageKey(t)
	quoted := pq.QuoteIdentifier(role)
	groupExec(t, db, "CREATE ROLE "+quoted+" LOGIN PASSWORD "+pq.QuoteLiteral(pass))
	t.Cleanup(func() {
		if _, err := db.Exec("DROP OWNED BY " + quoted + "; DROP ROLE " + quoted); err != nil {
			t.Error(err)
		}
	})
	groupExec(t, db, "GRANT USAGE ON SCHEMA history TO "+quoted+";"+
		"GRANT SELECT, INSERT ON history.chats, history.chat_members, history.personal_chat_pairs, history.messages TO "+quoted+";"+
		"GRANT SELECT ON history.attachments TO "+quoted+";"+
		"GRANT UPDATE(last_seq) ON history.chats TO "+quoted+";"+
		"GRANT UPDATE(last_read_seq,last_delivered_seq) ON history.chat_members TO "+quoted)
	cfg, err := pgx.ParseConfig(os.Getenv("HISTORY_TEST_DATABASE_URL"))
	if err != nil {
		t.Fatal("invalid test URL")
	}
	if err := db.QueryRowContext(t.Context(), `SELECT current_database()`).Scan(&cfg.Database); err != nil {
		t.Fatal(err)
	}
	cfg.User, cfg.Password = role, pass
	legacy := stdlib.OpenDB(*cfg)
	t.Cleanup(func() { _ = legacy.Close() })
	repo := &postgres.Repository{DB: legacy}
	chat, created, err := repo.Personal(t.Context(), userA, userB)
	if err != nil || !created {
		t.Fatal(chat, created, err)
	}
	save := func(chat, user, body string) messages.Saved {
		t.Helper()
		out, err := messages.New(repo).Save(t.Context(), messages.Input{
			ChatID: chat, SenderID: user, ClientID: messageKey(t), Body: body,
		})
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	// Exercise actual pre-v10 SQL through the same restricted runtime role.
	// The current repository reads reply_to_message_id and requires v10.
	groupSend(t, legacy, chat.ID, userA, "saved on v8")
	assertMessageCounts(t, db, chat.ID, 1, 1)
	applyHistoryMigration(t, db, "000009_group_membership")
	groupSend(t, legacy, chat.ID, userB, "same v8 writer on v9")
	assertMessageCounts(t, db, chat.ID, 2, 2)
	fresh, created, err := repo.Personal(t.Context(), userA, userC)
	if err != nil || !created {
		t.Fatal(fresh, created, err)
	}
	groupSend(t, legacy, fresh.ID, userC, "v8 personal chat creation on v9")

	applyHistoryMigration(t, db, "000010_message_replies")
	if after := save(chat.ID, userB, "current writer on v10"); after.Seq != 3 {
		t.Fatal(after)
	}
	out, err := repo.List(t.Context(), userA)
	if err != nil || len(out) != 2 || out[0].Type != "personal" || out[1].Type != "personal" {
		t.Fatal(out, err)
	}

	group := groupCreate(t, db, "open", 0)
	_, err = legacy.ExecContext(t.Context(), `SELECT history.start_group_membership($1,$2,'owner')`, group, userB)
	groupPGCode(t, err, "42501")
	groupExec(t, db, "GRANT SELECT ON history.group_member_state,history.group_membership_periods TO "+quoted+";"+
		"GRANT EXECUTE ON FUNCTION history.start_group_membership(uuid,uuid,text),"+
		"history.end_group_membership(uuid,uuid,uuid) TO "+quoted)
	groupStart(t, legacy, group, userB, "owner")
	period := groupStart(t, legacy, group, userA, "member")
	groupEnd(t, legacy, group, userA, period, true)
	groupBounds(t, legacy, period, 0, sql.NullInt64{Int64: 0, Valid: true})
	_, err = legacy.ExecContext(t.Context(), `UPDATE history.group_member_state SET role='owner' WHERE chat_id=$1`, group)
	groupPGCode(t, err, "42501")
	_, err = legacy.ExecContext(t.Context(), `INSERT INTO history.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')`, group, userA)
	groupPGCode(t, err, "23514")
}

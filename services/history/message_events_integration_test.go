package main

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

const recordMessageMutationSQL = `SELECT event_seq,duplicate
	FROM history.record_message_mutation($1,$2,$3,$4,$5,1::smallint,$6)`

func checkMessageEventError(t *testing.T, err error, code string) {
	t.Helper()
	var pg *pgconn.PgError
	if !errors.As(err, &pg) || pg.Code != code {
		t.Fatalf("mutation error = %v, want SQLSTATE %s", err, code)
	}
}

// A v12 writer needs neither a trigger handshake nor new privileges. Its
// committed row is the creation event and remains one after a lost-ack retry.
func TestMessageEventLegacyCreationAndCursors(t *testing.T) {
	db := historyDatabaseV12(t)
	applyHistoryMigration(t, db, "000003_public_receipts")
	repo := &postgres.Repository{DB: db}
	chat := messageChat(t, db, 8, userA, userB)
	firstInput := messages.Input{ChatID: chat, SenderID: userA, ClientID: messageKey(t), Body: "a historical message"}
	first, err := repo.Save(t.Context(), firstInput)
	if err != nil || first.Seq != 9 {
		t.Fatal(first, err)
	}
	if _, _, err := repo.AdvanceReceipt(t.Context(), chat, userB, 9, true); err != nil {
		t.Fatal(err)
	}
	// A persisted legacy watermark can be above the latest creation.
	if _, err := db.ExecContext(t.Context(), `UPDATE history.chats SET last_seq=11 WHERE id=$1`, chat); err != nil {
		t.Fatal(err)
	}
	applyHistoryMigration(t, db, "000013_message_events")
	assertMessageCounts(t, db, chat, 11, 1)
	idempotent, err := repo.Save(t.Context(), firstInput)
	if err != nil || !idempotent.Duplicate || idempotent.ID != first.ID || idempotent.Seq != first.Seq ||
		!idempotent.CreatedAt.Equal(first.CreatedAt) {
		t.Fatal(idempotent, err)
	}
	second, err := repo.Save(t.Context(), messages.Input{ChatID: chat, SenderID: userB, ClientID: messageKey(t),
		Body: "v12 SQL on v13", ReplyToMessageID: first.ID})
	if err != nil || second.Seq != 12 {
		t.Fatal(second, err)
	}
	assertMessageCounts(t, db, chat, 12, 2)
	rows, err := db.QueryContext(t.Context(), `SELECT seq,kind,message_id,message_seq,actor_id,viewer_id,occurred_at
		FROM history.message_events WHERE chat_id=$1 ORDER BY seq`, chat)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	for i, want := range []messages.Saved{first, second} {
		var seq, position int64
		var kind, id, actor string
		var viewer sql.NullString
		var happened time.Time
		if !rows.Next() {
			t.Fatal("missing creation event", i, rows.Err())
		}
		if err := rows.Scan(&seq, &kind, &id, &position, &actor, &viewer, &happened); err != nil {
			t.Fatal(err)
		}
		if seq != want.Seq || position != seq || kind != "message.new" || id != want.ID || viewer.Valid ||
			actor != []string{userA, userB}[i] || !happened.Equal(want.CreatedAt) {
			t.Fatal("creation identity changed", seq, position, kind, id, actor, viewer, happened)
		}
	}
	if rows.Next() || rows.Err() != nil {
		t.Fatal("duplicate/failed creation in journal", rows.Err())
	}
	var privateRead, privateDelivered, publicRead, publicDelivered int64
	if err := db.QueryRowContext(t.Context(), `SELECT last_read_seq,last_delivered_seq,
		public_last_read_seq,public_last_delivered_seq FROM history.chat_members WHERE chat_id=$1 AND user_id=$2`,
		chat, userB).Scan(&privateRead, &privateDelivered, &publicRead, &publicDelivered); err != nil ||
		[4]int64{privateRead, privateDelivered, publicRead, publicDelivered} != [4]int64{9, 9, 9, 9} {
		t.Fatal("cursor changed", privateRead, privateDelivered, publicRead, publicDelivered, err)
	}
	page, err := repo.History(t.Context(), chat, userB, reading.Query{Limit: 10})
	if err != nil || len(page.Messages) != 2 || page.Messages[0].ID != first.ID ||
		page.Messages[0].Body != firstInput.Body || page.Messages[1].ID != second.ID || !page.Messages[1].HasReply {
		t.Fatal(page, err)
	}
}

func TestMessageEventSharedSequenceAndAtomicity(t *testing.T) {
	db := historyDatabase(t)
	repo := &postgres.Repository{DB: db}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	chat := messageChat(t, db, 6, userA, userB)
	makeInput := func() messages.Input {
		return messages.Input{ChatID: chat, SenderID: userA, ClientID: messageKey(t), Body: "original text"}
	}
	message, err := repo.Save(ctx, makeInput())
	if err != nil || message.Seq != 7 {
		t.Fatal(message, err)
	}
	command := messageKey(t)
	fingerprint := bytes.Repeat([]byte{0x42}, 32) // opaque synthetic fixture
	call := func(query interface {
		QueryRowContext(context.Context, string, ...any) *sql.Row
	}, message, actor, key, kind string, hash []byte) (int64, bool, error) {
		var seq int64
		var duplicate bool
		err := query.QueryRowContext(ctx, recordMessageMutationSQL, chat, message, actor, key, kind, hash).Scan(&seq, &duplicate)
		return seq, duplicate, err
	}
	state := func(wantBody string, wantLast, wantEvents, wantCommands int64) {
		t.Helper()
		var body string
		var last, events, commands int64
		err := db.QueryRowContext(ctx, `SELECT m.body,c.last_seq,
			(SELECT count(*) FROM history.message_events WHERE chat_id=c.id),
			(SELECT count(*) FROM history.message_mutation_commands WHERE chat_id=c.id)
			FROM history.chats c JOIN history.messages m ON m.chat_id=c.id
			WHERE c.id=$1 AND m.id=$2`, chat, message.ID).Scan(&body, &last, &events, &commands)
		if err != nil || body != wantBody || last != wantLast || events != wantEvents || commands != wantCommands {
			t.Fatalf("state=%q/%d/%d/%d, expected %q/%d/%d/%d: %v",
				body, last, events, commands, wantBody, wantLast, wantEvents, wantCommands, err)
		}
	}
	write := func(tx *sql.Tx) {
		t.Helper()
		seq, dup, err := call(tx, message.ID, userA, command, "message.edited", fingerprint)
		if err != nil || seq != 8 || dup {
			t.Fatal(seq, dup, err)
		}
		// In the next task the same transaction also changes current state.
		if _, err := tx.ExecContext(ctx, `UPDATE history.messages SET body='current text' WHERE id=$1`, message.ID); err != nil {
			t.Fatal(err)
		}
	}
	failed, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = failed.Rollback() }()
	write(failed)
	state("original text", 7, 1, 0)
	if err := failed.Rollback(); err != nil {
		t.Fatal(err)
	}
	state("original text", 7, 1, 0)

	success, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = success.Rollback() }()
	write(success)
	type sendResult struct {
		out messages.Saved
		err error
	}
	nextInput := makeInput()
	next := make(chan sendResult, 1)
	go func() {
		out, err := (&postgres.Repository{DB: db}).Save(ctx, nextInput)
		next <- sendResult{out, err}
	}()
	waitMessageQuery(t, db, "SELECT last_seq,type FROM history.chats", true)
	state("original text", 7, 1, 0)
	if err := success.Commit(); err != nil {
		t.Fatal(err)
	}
	result := <-next
	if result.err != nil || result.out.Seq != 9 {
		t.Fatal(result)
	}
	state("current text", 9, 3, 1)

	seq, duplicate, err := call(db, message.ID, userA, command, "message.edited", fingerprint)
	if err != nil || seq != 8 || !duplicate {
		t.Fatal(seq, duplicate, err)
	}
	for _, req := range []struct {
		id, kind string
		hash     []byte
	}{
		{message.ID, "message.deleted", fingerprint},
		{result.out.ID, "message.edited", fingerprint},
		{message.ID, "message.edited", bytes.Repeat([]byte{17}, 32)},
	} {
		_, _, err := call(db, req.id, userA, command, req.kind, req.hash)
		checkMessageEventError(t, err, "P0266")
	}
	_, _, err = call(db, message.ID, userB, messageKey(t), "message.edited", fingerprint)
	checkMessageEventError(t, err, "42501")
	_, _, err = call(db, message.ID, userC, command, "message.edited", fingerprint)
	checkMessageEventError(t, err, "42501")

	seq, duplicate, err = call(db, message.ID, userB, messageKey(t), "message.hidden", fingerprint)
	if err != nil || seq != 10 || duplicate {
		t.Fatal(seq, duplicate, err)
	}
	var audience string
	if err := db.QueryRowContext(ctx, `SELECT viewer_id FROM history.message_events
		WHERE chat_id=$1 AND seq=10 AND kind='message.hidden'`, chat).Scan(&audience); err != nil || audience != userB {
		t.Fatal(audience, err)
	}
	rows, err := db.QueryContext(ctx, `SELECT seq FROM history.message_events WHERE chat_id=$1 ORDER BY seq`, chat)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var got []int64
	for rows.Next() {
		var seq int64
		if err := rows.Scan(&seq); err != nil {
			t.Fatal(err)
		}
		got = append(got, seq)
	}
	if rows.Err() != nil || !reflect.DeepEqual(got, []int64{7, 8, 9, 10}) {
		t.Fatal(got, rows.Err())
	}

	if _, err := db.ExecContext(ctx, `UPDATE history.chats SET last_seq=$2 WHERE id=$1`, chat, messages.MaxSeq); err != nil {
		t.Fatal(err)
	}
	_, _, err = call(db, message.ID, userA, messageKey(t), "message.deleted", fingerprint)
	checkMessageEventError(t, err, "22003")
	state("current text", messages.MaxSeq, 4, 2)
	if _, err := db.ExecContext(ctx, `DELETE FROM history.chat_members WHERE chat_id=$1 AND user_id=$2`, chat, userA); err != nil {
		t.Fatal(err)
	}
	_, _, err = call(db, message.ID, userA, command, "message.edited", fingerprint)
	checkMessageEventError(t, err, "42501")
	state("current text", messages.MaxSeq, 4, 2)
}

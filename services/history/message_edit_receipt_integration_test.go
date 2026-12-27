//go:build linux

package main

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestEditEventIsNotReceiptPosition(t *testing.T) {
	db := historyDatabase(t)
	applyHistoryMigration(t, db, "000002_later_entries")
	applyHistoryMigration(t, db, "000003_public_receipts")
	applyHistoryMigration(t, db, "000014_message_frame_guards")
	applyHistoryMigration(t, db, "000015_personal_message_edit")
	applyHistoryMigration(t, db, groupLinksMigration)
	_, repo := editRuntimeFixture(t, db)
	f := newReadingFixtureWithRepository(t, db, repo)
	rpc := startHistoryTestRPC(t, repo)
	legacy := messageChat(t, db, 3, userA, userB)
	// A gap is still accepted before guarded cutover, even with v15 installed.
	receiptCall(t, rpc, receiptRequest(legacy, userB, 3, receiptRead), codes.OK)
	chat := messageChat(t, db, 0, userA, userB)
	save := func() messages.Saved {
		t.Helper()
		m, err := repo.Save(t.Context(), messages.Input{ChatID: chat, SenderID: userA, ClientID: messageKey(t), Body: "creation"})
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	initial := save()
	if initial.Seq != 1 {
		t.Fatal(initial)
	}
	groupExec(t, db, "UPDATE history.message_frame_gate SET enabled=true")
	groupExec(t, db, "UPDATE history.message_edit_gate SET enabled=true")
	seq, position, duplicate, err := repo.EditMessage(t.Context(), chat, initial.ID, userA, messageKey(t), "edited")
	if err != nil || seq != 2 || position != 1 || duplicate {
		t.Fatal(seq, position, duplicate, err)
	}

	post := func(t *testing.T, actor string, pos int64, status int) []byte {
		t.Helper()
		return f.request(t, http.MethodPost, "/chats/"+chat+"/read", actor, fmt.Sprintf("{\"seq\":%d}", pos), status)
	}
	reject := func(pos int64) {
		t.Helper()
		t.Run(fmt.Sprintf("REST-%d", pos), func(t *testing.T) {
			body := post(t, userB, pos, http.StatusUnprocessableEntity)
			if !strings.Contains(string(body), "\"code\":\"validation_error\"") {
				t.Fatal(string(body))
			}
		})
		t.Run(fmt.Sprintf("gRPC-read-%d", pos), func(t *testing.T) {
			receiptCall(t, rpc, receiptRequest(chat, userB, pos, receiptRead), codes.OutOfRange)
		})
		t.Run(fmt.Sprintf("gRPC-delivered-%d", pos), func(t *testing.T) {
			receiptCall(t, rpc, receiptRequest(chat, userB, pos, receiptDelivered), codes.OutOfRange)
		})
	}

	// Turning off the writer cannot turn event numbers into receipt targets.
	reject(2)
	groupExec(t, db, "UPDATE history.message_edit_gate SET enabled=false")
	reject(2)
	// Cutover rejects the same gap without rewriting historical cursors.
	receiptCall(t, rpc, receiptRequest(legacy, userB, 3, receiptRead), codes.OutOfRange)
	checkPrivateReceipt(t, db, legacy, userB, 3, 3)
	checkReceiptSnapshot(t, f, legacy, userB, reading.PublicCursors{}, reading.PublicCursors{Delivered: 3, Read: 3})
	groupExec(t, db, "UPDATE history.chats SET last_seq=3 WHERE id=$1", chat)
	if last := save(); last.Seq != 4 {
		t.Fatal(last)
	}
	reject(3)
	reject(5)
	reject(-1)
	reject(messages.MaxSeq + 1)
	for _, seq := range []int64{2, 3, 5, -1, messages.MaxSeq + 1} {
		post(t, userC, seq, http.StatusForbidden)
		receiptCall(t, rpc, receiptRequest(chat, userC, seq, receiptRead), codes.PermissionDenied)
	}
	post(t, "", 2, http.StatusUnauthorized)
	post(t, userB, 0, http.StatusNoContent)
	receiptCall(t, rpc, receiptRequest(chat, userB, 0, receiptRead), codes.OK)
	checkPrivateReceipt(t, db, chat, userB, 0, 0)
	checkReceiptSnapshot(t, f, chat, userB, reading.PublicCursors{}, reading.PublicCursors{})

	// These are future writers, represented by the real v13 journal primitive.
	// An invisible creation row still supplies its original receipt position.
	recordEvent := func(kind, actor string) {
		t.Helper()
		var event int64
		var dup bool
		err := db.QueryRowContext(t.Context(), recordMessageMutationSQL, chat, initial.ID, actor, messageKey(t), kind, make([]byte, 32)).Scan(&event, &dup)
		if err != nil || event <= 4 || dup {
			t.Fatal(event, dup, err)
		}
		reject(event)
	}
	recordEvent("message.hidden", userB)
	post(t, userB, 1, http.StatusNoContent)
	recordEvent("message.deleted", userA)
	receiptCall(t, rpc, receiptRequest(chat, userB, 1, receiptRead), codes.OK)
	checkPrivateReceipt(t, db, chat, userB, 1, 1)
	checkReceiptSnapshot(t, f, chat, userB, reading.PublicCursors{}, reading.PublicCursors{Delivered: 1, Read: 1})

	// A later creation can cross the gap, but an invalid stale retry must still fail.
	receiptCall(t, rpc, receiptRequest(chat, userB, 4, receiptRead), codes.OK)
	reject(2)
	reject(3)
	checkPrivateReceipt(t, db, chat, userB, 4, 4)
	checkReceiptSnapshot(t, f, chat, userB, reading.PublicCursors{}, reading.PublicCursors{Delivered: 4, Read: 4})
}

func TestGuardedReceiptClassifiesPositionAfterConcurrentWriter(t *testing.T) {
	db := historyDatabase(t)
	applyHistoryMigration(t, db, "000002_later_entries")
	applyHistoryMigration(t, db, "000003_public_receipts")
	applyHistoryMigration(t, db, "000014_message_frame_guards")
	applyHistoryMigration(t, db, "000015_personal_message_edit")
	applyHistoryMigration(t, db, groupLinksMigration)
	_, repo := editRuntimeFixture(t, db)
	rpc := startHistoryTestRPC(t, repo)
	groupExec(t, db, "UPDATE history.message_frame_gate SET enabled=true")
	for _, tc := range []struct {
		name     string
		mutation bool
		want     codes.Code
		cursor   int64
	}{
		{name: "mutation", mutation: true, want: codes.OutOfRange},
		{name: "creation", want: codes.OK, cursor: 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			chat := messageChat(t, db, 0, userA, userB)
			first, err := repo.Save(t.Context(), messages.Input{ChatID: chat, SenderID: userA, ClientID: messageKey(t), Body: "first"})
			if err != nil || first.Seq != 1 {
				t.Fatal(first, err)
			}
			tx, err := db.BeginTx(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback() }()
			if tc.mutation {
				// Pause a journal write before commit under the same chat lock
				// used by the real edit transaction.
				var event int64
				var duplicate bool
				err = tx.QueryRowContext(t.Context(), recordMessageMutationSQL, chat, first.ID, userA, messageKey(t), "message.edited", make([]byte, 32)).Scan(&event, &duplicate)
				if err != nil || event != 2 || duplicate {
					t.Fatal(event, duplicate, err)
				}
			} else {
				groupExec(t, tx, "UPDATE history.chats SET last_seq=2 WHERE id=$1", chat)
				groupExec(t, tx, `INSERT INTO history.messages(chat_id,sender_id,client_msg_id,seq,body)
 VALUES($1,$2,gen_random_uuid(),2,'second')`, chat, userA)
			}
			done := make(chan error, 1)
			go func() {
				_, err := rpc.AdvanceReceipt(t.Context(), receiptRequest(chat, userB, 2, receiptRead))
				done <- err
			}()
			waitMessageQuery(t, db, "SELECT type,last_seq FROM history.chats WHERE id=$1 FOR UPDATE", true)
			if err := tx.Commit(); err != nil {
				t.Fatal(err)
			}
			select {
			case err := <-done:
				if status.Code(err) != tc.want {
					t.Fatal(err, tc.want)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("receipt did not finish after writer committed")
			}
			checkPrivateReceipt(t, db, chat, userB, tc.cursor, tc.cursor)
			members, err := repo.Receipts(t.Context(), chat, userA)
			want := []reading.MemberReceipt{{UserID: userA}, {UserID: userB, PublicCursors: reading.PublicCursors{Delivered: tc.cursor, Read: tc.cursor}}}
			if err != nil || !slices.Equal(members, want) {
				t.Fatal(members, want, err)
			}
		})
	}
}

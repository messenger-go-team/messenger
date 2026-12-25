package main

import (
	"fmt"
	"net/http"
	"testing"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"google.golang.org/grpc/codes"
)

func TestReadCursorModeCompatibility(t *testing.T) {
	f := newReadingFixture(t)
	applyHistoryMigration(t, f.db, "000003_public_receipts")
	rpc := startHistoryTestRPC(t, f.repo)
	for _, mode := range []struct {
		name      string
		installed bool
		guarded   bool
	}{
		{name: "pre-v14"},
		{name: "legacy", installed: true},
		{name: "guarded", installed: true, guarded: true},
	} {
		if mode.installed && !mode.guarded {
			applyHistoryMigration(t, f.db, "000014_message_frame_guards")
		}
		if mode.guarded {
			groupExec(t, f.db, "UPDATE history.message_frame_gate SET enabled=true")
		}
		t.Run(mode.name, func(t *testing.T) {
			personal := messageChat(t, f.db, 3, userA, userB)
			group := messageChat(t, f.db, 3, userA, userB)
			// A historical technical group has chat_members but no group kind.
			groupExec(t, f.db, "UPDATE history.chats SET type='group' WHERE id=$1", group)
			post := func(t *testing.T, chat, user, seq string, want int) {
				t.Helper()
				f.request(t, http.MethodPost, "/chats/"+chat+"/read", user, fmt.Sprintf("{\"seq\":%s}", seq), want)
			}

			t.Run("error-priority", func(t *testing.T) {
				outsider, absent := http.StatusUnprocessableEntity, http.StatusUnprocessableEntity
				if mode.guarded {
					outsider, absent = http.StatusForbidden, http.StatusNotFound
				}
				for _, seq := range []string{"-1", "9007199254740992", "9223372036854775808", "-9223372036854775809"} {
					t.Run(seq, func(t *testing.T) {
						post(t, personal, userB, seq, http.StatusUnprocessableEntity)
						post(t, personal, userC, seq, outsider)
						post(t, group, userC, seq, outsider)
						post(t, missing, userB, seq, absent)
						post(t, personal, "", seq, http.StatusUnauthorized)
					})
				}
				// For syntax errors and out-of-chat values, the old precedence
				// also stays the same: parsing first, chat bounds after access.
				post(t, personal, userC, "1.5", http.StatusUnprocessableEntity)
				post(t, personal, userC, "4", http.StatusForbidden)
				for _, receiptKind := range []historyv1.ReceiptKind{receiptRead, receiptDelivered} {
					receiptCall(t, rpc, receiptRequest(personal, userC, -1, receiptKind), codes.PermissionDenied)
					receiptCall(t, rpc, receiptRequest(personal, userB, -1, receiptKind), codes.OutOfRange)
				}
				checkPrivateReceipt(t, f.db, personal, userB, 0, 0)
				checkPrivateReceipt(t, f.db, group, userB, 0, 0)
			})

			t.Run("legacy-group", func(t *testing.T) {
				post(t, group, userC, "2", http.StatusForbidden)
				post(t, group, userB, "4", http.StatusUnprocessableEntity)
				post(t, group, userB, "2", http.StatusNoContent)
				checkPrivateReceipt(t, f.db, group, userB, 2, 2)
				// Advancing public receipts is still unsupported for groups.
				receiptCall(t, rpc, receiptRequest(group, userB, 2, receiptRead), codes.FailedPrecondition)
			})

			t.Run("personal-gap", func(t *testing.T) {
				want, cursor := http.StatusNoContent, int64(2)
				if mode.guarded {
					want, cursor = http.StatusUnprocessableEntity, 0
				}
				post(t, personal, userB, "2", want)
				checkPrivateReceipt(t, f.db, personal, userB, cursor, cursor)
			})
		})
	}
}

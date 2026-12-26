package postgres

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/messenger-go-team/messenger/services/history/internal/messages"
)

var ErrEditDisabled = errors.New("message edit disabled")

const editMessageSQL = "SELECT event_seq,original_seq,duplicate FROM history.edit_personal_message($1,$2,$3,$4,$5,$6)"

// Probe via the same authorized writer with its effects disabled. A committed
// command needs no frame priority and remains replayable when writes close.
func (r *Repository) EditMessage(ctx context.Context, chat, message, actor, command, body string) (int64, int64, bool, error) {
	if r.FramePriority == nil {
		return 0, 0, false, ErrEditDisabled
	}
	var seq, position int64
	var duplicate bool
	probe, stop := context.WithTimeout(ctx, 350*time.Millisecond)
	err := r.DB.QueryRowContext(probe, editMessageSQL, chat, message, actor, command, body, true).Scan(&seq, &position, &duplicate)
	stop()
	if !errors.Is(err, sql.ErrNoRows) {
		return seq, position, duplicate, err
	}
	// The probe never authorizes a write. Recheck everything after priority
	// and the guarded schema locks inside the actual write transaction.
	err = r.FramePriority.withPriority(ctx, chat, func(ctx context.Context, conn *sql.Conn) error {
		// WS frames project only the target's own body/files. A reply
		// sends has_reply, never its source text; a quote comes from a
		// separate fresh REST read. Wait for this target for all viewers,
		// not for unrelated durable grants sharing the chat. A future WS
		// source excerpt would require widening the affected frame set.
		if err := waitForPendingFrames(ctx, conn, `SELECT history.message_edit_frame_pending($1,$2)`, chat, message); err != nil {
			return err
		}
		// Durability belongs to the confirmed edit, not to the runtime
		// role's connection default. The probe above makes no writes.
		tx, err := beginFrameTx(ctx, conn)
		if err != nil {
			return err
		}
		defer func() { _ = tx.Rollback() }()
		var locked bool
		if err := tx.QueryRowContext(ctx, "SELECT history.lock_message_frame_schema()").Scan(&locked); err != nil {
			return err
		}
		if !locked {
			return ErrFrameUnavailable
		}
		if err := requireFrameStructures(ctx, tx); err != nil {
			return err
		}
		if err := tx.QueryRowContext(ctx, editMessageSQL, chat, message, actor, command, body, false).
			Scan(&seq, &position, &duplicate); err != nil {
			return err
		}
		return tx.Commit()
	})
	return seq, position, duplicate, err
}

// Only the production repository requires the v15 interfaces. Storage
// fixtures for older schemas still use the same original send code.
func (r *Repository) MessageEditsReady(ctx context.Context) error {
	if !r.CheckEditedSendReplay {
		return nil
	}
	var ready bool
	err := r.DB.QueryRowContext(ctx, `
 SELECT to_regclass('history.message_original_send_fingerprints') IS NOT NULL
 AND history.message_edit_enabled() IS NOT NULL
 AND has_function_privilege(
  to_regprocedure('history.message_edit_frame_pending(uuid,uuid)'),'EXECUTE') IS TRUE
 AND has_function_privilege(
  to_regprocedure('history.check_original_personal_send(uuid,uuid,uuid,text,uuid,uuid[])'),'EXECUTE') IS TRUE
 AND has_function_privilege(
  to_regprocedure('history.edit_personal_message(uuid,uuid,uuid,uuid,text,boolean)'),'EXECUTE') IS TRUE`).Scan(&ready)
	if err != nil {
		return err
	}
	if !ready {
		return ErrFrameUnavailable
	}
	return nil
}

func (r *Repository) editAwareSendReplay(ctx context.Context, tx *sql.Tx, in messages.Input, saved messages.Saved, legacyMatch bool) (bool, bool, error) {
	if !r.CheckEditedSendReplay {
		return legacyMatch, false, nil
	}
	var match sql.NullBool
	var suppressed bool
	ids := in.AttachmentIDs
	if ids == nil {
		ids = []string{}
	}
	err := tx.QueryRowContext(ctx, `
 SELECT matches,suppressed FROM history.check_original_personal_send($1,$2,$3,$4,NULLIF($5,'')::uuid,
 ARRAY(SELECT f::uuid FROM unnest($6::text[]) WITH ORDINALITY AS files(f,n) ORDER BY n))`,
		in.ChatID, saved.ID, in.SenderID, in.Body, in.ReplyToMessageID, ids).Scan(&match, &suppressed)
	if err != nil {
		return false, false, err
	}
	if !match.Valid {
		return legacyMatch, suppressed, nil
	}
	return match.Bool, suppressed, nil
}

package postgres

import (
	"context"
	"database/sql"
	"errors"

	"github.com/messenger-go-team/messenger/pkg/messageattachments"
	"github.com/messenger-go-team/messenger/services/history/internal/attachments"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
)

func (r *Repository) Save(ctx context.Context, in messages.Input) (messages.Saved, error) {
	tx, err := r.DB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return messages.Saved{}, err
	}
	defer func() { _ = tx.Rollback() }()
	var last int64
	var chatType string
	err = tx.QueryRowContext(ctx, `SELECT last_seq,type FROM history.chats WHERE id=$1 FOR UPDATE`, in.ChatID).Scan(&last, &chatType)
	if errors.Is(err, sql.ErrNoRows) {
		return messages.Saved{}, messages.ErrChatNotFound
	}
	if err != nil {
		return messages.Saved{}, err
	}
	// Keep the sender's membership stable until commit, including duplicates.
	var member int
	err = tx.QueryRowContext(ctx, `SELECT 1 FROM history.chat_members WHERE chat_id=$1 AND user_id=$2 FOR KEY SHARE`, in.ChatID, in.SenderID).Scan(&member)
	if errors.Is(err, sql.ErrNoRows) {
		return messages.Saved{}, messages.ErrNotMember
	}
	if err != nil {
		return messages.Saved{}, err
	}
	var saved messages.Saved
	var body string
	err = tx.QueryRowContext(ctx, `SELECT m.id,m.seq,m.created_at,m.body,`+messageAttachmentsSQL+`
 FROM history.messages m WHERE m.chat_id=$1 AND m.sender_id=$2 AND m.client_msg_id=$3`,
		in.ChatID, in.SenderID, in.ClientID,
	).Scan(&saved.ID, &saved.Seq, &saved.CreatedAt, &body, (*attachmentList)(&saved.Attachments))
	switch {
	case err == nil:
		if body != in.Body || !sameAttachmentIDs(saved, in.AttachmentIDs) {
			return messages.Saved{}, messages.ErrConflict
		}
		saved.Duplicate = true
	case errors.Is(err, sql.ErrNoRows):
		saved, err = r.insertMessage(ctx, tx, in, chatType, last)
		if err != nil {
			return messages.Saved{}, err
		}
	default:
		return messages.Saved{}, err
	}
	if r.WebPush && !saved.Duplicate {
		// Subscriptions are captured at message creation, never on a retry of the
		// same client_msg_id or on a later sign-in. Lock the subscription before
		// inserting so a concurrent unsubscribe cannot cause an FK violation and
		// abort the message. Provider I/O is outside this tx.
		_, err = tx.ExecContext(ctx, `INSERT INTO history.push_outbox
 (subscription_id,message_id,due_at,expires_at,next_at)
 SELECT s.id,$1,statement_timestamp(),statement_timestamp()+interval '10 minutes',
 statement_timestamp()+interval '2 seconds'
 FROM history.chat_members cm JOIN history.push_subscriptions s ON s.user_id=cm.user_id
 WHERE cm.chat_id=$2 AND cm.user_id<>$3 FOR KEY SHARE OF s`, saved.ID, in.ChatID, in.SenderID)
		if err != nil {
			return messages.Saved{}, err
		}
	}
	if err = tx.Commit(); err != nil {
		return messages.Saved{}, err
	}
	saved.CreatedAt = saved.CreatedAt.UTC()
	return saved, nil
}

func sameAttachmentIDs(saved messages.Saved, ids []string) bool {
	if len(saved.Attachments) != len(ids) {
		return false
	}
	for i, attachment := range saved.Attachments {
		if attachment.ID != ids[i] {
			return false
		}
	}
	return true
}

func (r *Repository) insertMessage(ctx context.Context, tx *sql.Tx, in messages.Input, chatType string, last int64) (messages.Saved, error) {
	maxFiles := r.MaxFilesPerMessage
	if maxFiles == 0 {
		maxFiles = messages.DefaultMaxFiles
	}
	if len(in.AttachmentIDs) > 0 && (chatType != "personal" || len(in.AttachmentIDs) > maxFiles) {
		return messages.Saved{}, messages.ErrInvalid
	}
	if last >= messages.MaxSeq {
		return messages.Saved{}, messages.ErrSeqExhausted
	}
	var saved messages.Saved
	err := tx.QueryRowContext(ctx, `UPDATE history.chats SET last_seq=last_seq+1 WHERE id=$1 RETURNING last_seq`, in.ChatID).Scan(&saved.Seq)
	if err != nil {
		return messages.Saved{}, err
	}
	err = tx.QueryRowContext(ctx, `INSERT INTO history.messages(chat_id,seq,sender_id,client_msg_id,body,created_at)
 VALUES($1,$2,$3,$4,$5,clock_timestamp()) RETURNING id,created_at`,
		in.ChatID, saved.Seq, in.SenderID, in.ClientID, in.Body,
	).Scan(&saved.ID, &saved.CreatedAt)
	if err != nil {
		return messages.Saved{}, err
	}
	if len(in.AttachmentIDs) == 0 {
		return saved, nil
	}
	if err := r.attachMessageFiles(ctx, tx, in, &saved); err != nil {
		return messages.Saved{}, err
	}
	return saved, nil
}

func (r *Repository) attachMessageFiles(ctx context.Context, tx *sql.Tx, in messages.Input, saved *messages.Saved) error {
	for i, id := range in.AttachmentIDs {
		linked, err := attachments.Attach(ctx, tx, id, saved.ID, in.ChatID, in.SenderID, i)
		if err != nil {
			return err
		}
		if !linked {
			return messages.ErrAttachmentUnavailable
		}
	}
	err := tx.QueryRowContext(ctx, `SELECT `+messageAttachmentsSQL+` FROM history.messages m WHERE m.id=$1`, saved.ID).
		Scan((*attachmentList)(&saved.Attachments))
	if err != nil {
		return err
	}
	remaining := r.MaxMessageAttachmentBytes
	if remaining == 0 {
		remaining = messages.DefaultMaxAttachmentBytes
	}
	for _, attachment := range saved.Attachments {
		if !messageattachments.IsAllowedMediaType(attachment.MediaType) {
			return messages.ErrAttachmentUnavailable
		}
		// Subtract each size to avoid overflowing on a large sum.
		if attachment.SizeBytes > remaining {
			return messages.ErrInvalid
		}
		remaining -= attachment.SizeBytes
	}
	return nil
}

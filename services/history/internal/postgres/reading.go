package postgres

import (
	"context"
	"database/sql"
	"errors"
	"slices"

	"github.com/lib/pq"
	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

func (r *Repository) List(ctx context.Context, user string) ([]reading.ChatItem, error) {
	// One statement supplies membership, the latest seq, and the unread count
	// from the same snapshot. No last_seq-last_read_seq arithmetic: gaps and
	// the viewer's own messages are not unread messages.
	rows, err := r.DB.QueryContext(ctx, `SELECT c.id,c.type,c.created_at,
  ARRAY(SELECT m.user_id::text FROM history.chat_members m WHERE m.chat_id=c.id ORDER BY m.user_id),
  m.id,m.chat_id,m.seq,m.sender_id,m.body,m.created_at,m.reply_to_message_id IS NOT NULL,`+messageAttachmentsSQL+`,
  (SELECT count(*) FROM history.messages x WHERE x.chat_id=c.id AND x.seq>mine.last_read_seq AND x.sender_id<>$1)
 FROM history.chat_members mine JOIN history.chats c ON c.id=mine.chat_id
 LEFT JOIN LATERAL (SELECT id,chat_id,seq,sender_id,body,created_at,reply_to_message_id FROM history.messages WHERE chat_id=c.id ORDER BY seq DESC LIMIT 1) m ON true
 WHERE mine.user_id=$1 ORDER BY m.created_at DESC NULLS LAST,c.id ASC`, user)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	items := []reading.ChatItem{}
	for rows.Next() {
		var item reading.ChatItem
		var ids pq.StringArray
		var id, chat, sender, body sql.NullString
		var seq sql.NullInt64
		var created sql.NullTime
		var attachments attachmentList
		var hasReply bool
		if err = rows.Scan(&item.ID, &item.Type, &item.CreatedAt, &ids, &id, &chat, &seq, &sender, &body, &created, &hasReply, &attachments, &item.Unread); err != nil {
			return nil, err
		}
		if item.Type != "personal" || len(ids) != 2 || !slices.Contains(ids, user) {
			return nil, chats.ErrUnavailable
		}
		item.CreatedAt = item.CreatedAt.UTC()
		item.Members = make([]chats.User, len(ids))
		for i, id := range ids {
			item.Members[i] = chats.User{ID: id}
		}
		if id.Valid {
			item.LastMessage = &reading.Message{ID: id.String, ChatID: chat.String, Seq: seq.Int64, SenderID: sender.String, Body: body.String, CreatedAt: created.Time.UTC(), Attachments: attachments, HasReply: hasReply}
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

func (r *Repository) History(ctx context.Context, chat, user string, q reading.Query) (reading.Page, error) {
	tx, err := r.DB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return reading.Page{}, err
	}
	defer func() { _ = tx.Rollback() }()
	var exists, member bool
	err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM history.chats WHERE id=$1),EXISTS(SELECT 1 FROM history.chat_members WHERE chat_id=$1 AND user_id=$2)`, chat, user).Scan(&exists, &member)
	if err != nil {
		return reading.Page{}, err
	}
	if !exists {
		return reading.Page{}, chats.ErrNotFound
	}
	if !member {
		return reading.Page{}, chats.ErrForbidden
	}
	cursor := messages.MaxSeq + 1 // MaxSeq+1 includes the last permissible seq.
	if q.Before != nil {
		cursor = *q.Before
	}
	if q.After != nil {
		cursor = *q.After
	}
	items, err := readMessagePageForViewer(ctx, tx, chat, user, cursor, q.Limit, q.After != nil)
	if err != nil {
		return reading.Page{}, err
	}
	page := reading.Page{Messages: items}
	if q.After == nil {
		slices.Reverse(page.Messages)
	}
	if len(page.Messages) > 0 {
		first, last := page.Messages[0].Seq, page.Messages[len(page.Messages)-1].Seq
		page.Before, page.After = &first, &last
		err = tx.QueryRowContext(ctx, `SELECT
  EXISTS(SELECT FROM history.messages m WHERE m.chat_id=$1 AND m.seq<$3 AND `+visibleMessageSQL+`),
  EXISTS(SELECT FROM history.messages m WHERE m.chat_id=$1 AND m.seq>$4 AND `+visibleMessageSQL+`)`,
			chat, user, first, last).Scan(&page.MoreBefore, &page.MoreAfter)
		if err != nil {
			return reading.Page{}, err
		}
	}
	if err = tx.Commit(); err != nil {
		return reading.Page{}, err
	}
	return page, nil
}

// readMessagePage returns neighbors nearest to the cursor first in the chosen direction.
func readMessagePage(ctx context.Context, tx *sql.Tx, chat string, cursor int64, limit int, after bool) ([]reading.Message, error) {
	query := `SELECT ` + historyMessageColumns + ` FROM history.messages m WHERE m.chat_id=$1 AND m.seq<$2 ORDER BY m.seq DESC LIMIT $3`
	if after {
		query = `SELECT ` + historyMessageColumns + ` FROM history.messages m WHERE m.chat_id=$1 AND m.seq>$2 ORDER BY m.seq ASC LIMIT $3`
	}
	return readHistoryMessages(ctx, tx, query, chat, cursor, limit)
}

// /messages keeps its creation positions and response shape but cannot
// resurrect a hidden/deleted message. Changes are only in the new event API.
func readMessagePageForViewer(ctx context.Context, tx *sql.Tx, chat, viewer string, cursor int64, limit int, after bool) ([]reading.Message, error) {
	comp, order := "<", "DESC"
	if after {
		comp, order = ">", "ASC"
	}
	query := `SELECT ` + historyMessageColumns + ` FROM history.messages m WHERE m.chat_id=$1
 AND m.seq` + comp + `$3 AND ` + visibleMessageSQL + ` ORDER BY m.seq ` + order + ` LIMIT $4`
	return readHistoryMessages(ctx, tx, query, chat, viewer, cursor, limit)
}

func readHistoryMessages(ctx context.Context, tx *sql.Tx, query string, args ...any) ([]reading.Message, error) {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	items := []reading.Message{}
	for rows.Next() {
		item, err := scanHistoryMessage(rows.Scan)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

const historyMessageColumns = `m.id,m.chat_id,m.seq,m.sender_id,m.body,m.created_at,m.reply_to_message_id IS NOT NULL,` + messageAttachmentsSQL

func scanHistoryMessage(scan func(...any) error, prefix ...any) (reading.Message, error) {
	var item reading.Message
	err := scan(append(prefix, &item.ID, &item.ChatID, &item.Seq, &item.SenderID, &item.Body, &item.CreatedAt, &item.HasReply, (*attachmentList)(&item.Attachments))...)
	item.CreatedAt = item.CreatedAt.UTC()
	return item, err
}

func (r *Repository) MarkRead(ctx context.Context, chat, user string, seq int64) error {
	// Legacy REST rejected integers outside the protocol range before looking
	// at the chat. The guarded fleet instead classifies them after membership.
	// Use a fleet-wide priority here, irrespective of chat type: otherwise a
	// non-member could distinguish a group from a personal chat by its error.
	// The range-only rule for legacy groups applies after authorization below.
	// Mode cannot switch while serving requests in a supported rollout.
	if !receiptSeqInRange(seq) {
		guarded, err := messageFrameMode(ctx, r.DB)
		if err != nil {
			return err
		}
		if !guarded {
			return chats.ErrInvalid
		}
	}
	// Reject non-members without waiting behind a writer to someone else's chat.
	// This snapshot is only a fast rejection; access is rechecked under lock below.
	member, err := r.Membership(ctx, chat, user)
	if err != nil {
		return err
	}
	if !member {
		return chats.ErrForbidden
	}
	tx, err := r.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	// Match SaveMessage's lock order: chat first, then the current membership.
	var kind string
	var last int64
	err = tx.QueryRowContext(ctx, `SELECT type,last_seq FROM history.chats WHERE id=$1 FOR UPDATE`, chat).Scan(&kind, &last)
	if errors.Is(err, sql.ErrNoRows) {
		return chats.ErrNotFound
	}
	if err != nil {
		return err
	}
	var membership int
	err = tx.QueryRowContext(ctx, `SELECT 1 FROM history.chat_members WHERE chat_id=$1 AND user_id=$2 FOR UPDATE`, chat, user).Scan(&membership)
	if errors.Is(err, sql.ErrNoRows) {
		return chats.ErrForbidden
	}
	if err != nil {
		return err
	}
	valid, err := validReceiptPosition(ctx, tx, chat, kind, seq, last)
	if err != nil {
		return err
	}
	if !valid {
		return chats.ErrInvalid
	}
	// Reading confirms delivery too, preserving the schema's read<=delivered
	// invariant without publishing the future phase-2 message.read event.
	_, err = tx.ExecContext(ctx, `UPDATE history.chat_members SET last_read_seq=GREATEST(last_read_seq,$3),last_delivered_seq=GREATEST(last_delivered_seq,$3) WHERE chat_id=$1 AND user_id=$2`, chat, user, seq)
	if err != nil {
		return err
	}
	return tx.Commit()
}

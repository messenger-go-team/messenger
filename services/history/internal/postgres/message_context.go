package postgres

import (
	"context"
	"database/sql"
	"errors"
	"slices"

	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

func (r *Repository) MessageContext(ctx context.Context, chat, user, target string, limit int, includeReplyQuote bool) (reading.MessageContext, error) {
	// Authorization, the target and both sides of the window share a read-only snapshot.
	tx, err := r.DB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return reading.MessageContext{}, err
	}
	defer func() { _ = tx.Rollback() }()

	row := tx.QueryRowContext(ctx, `SELECT `+historyMessageColumns+`
 FROM history.messages m JOIN history.chat_members member ON member.chat_id=m.chat_id
 WHERE m.chat_id=$1 AND member.user_id=$2 AND m.id=$3`, chat, user, target)
	message, err := scanHistoryMessage(row.Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return reading.MessageContext{}, reading.ErrMessageNotFound
	}
	if err != nil {
		return reading.MessageContext{}, err
	}

	var quote *reading.ReplyQuote
	if includeReplyQuote && message.HasReply {
		quote, err = readReplyQuote(ctx, tx, chat, user, message.ID)
		if err != nil {
			return reading.MessageContext{}, err
		}
	}

	// Each side fetches one extra row to detect a continuation across gaps in seq.
	beforeLimit := (limit - 1) / 2
	afterLimit := limit - 1 - beforeLimit
	before, err := readMessagePage(ctx, tx, chat, message.Seq, beforeLimit+1, false)
	if err != nil {
		return reading.MessageContext{}, err
	}
	after, err := readMessagePage(ctx, tx, chat, message.Seq, afterLimit+1, true)
	if err != nil {
		return reading.MessageContext{}, err
	}
	moreBefore, moreAfter := len(before) > beforeLimit, len(after) > afterLimit
	before = before[:min(len(before), beforeLimit)]
	after = after[:min(len(after), afterLimit)]
	slices.Reverse(before)

	window := make([]reading.Message, 0, len(before)+1+len(after))
	window = append(window, before...)
	window = append(window, message)
	window = append(window, after...)
	if err = tx.Commit(); err != nil {
		return reading.MessageContext{}, err
	}
	return reading.MessageContext{
		TargetMessageID: message.ID,
		Messages:        window,
		ReplyQuote:      quote,
		Before:          window[0].Seq,
		After:           window[len(window)-1].Seq,
		MoreBefore:      moreBefore,
		MoreAfter:       moreAfter,
	}, nil
}

// The opt-in lookup never follows another reply or selects file metadata.
// For personal chats the entire message history is visible to a current
// member. Refuse projection for any other type until its rules are implemented.
func readReplyQuote(ctx context.Context, tx *sql.Tx, chat, user, reply string) (*reading.ReplyQuote, error) {
	var original reading.ReplyOriginal
	err := tx.QueryRowContext(ctx, `SELECT source.id,source.sender_id,left(source.body,160),
 EXISTS(SELECT 1 FROM history.attachments a WHERE a.message_id=source.id AND a.chat_id=source.chat_id AND a.state='ready')
 FROM history.messages reply
 JOIN history.chats c ON c.id=reply.chat_id AND c.type='personal'
 JOIN history.chat_members viewer ON viewer.chat_id=c.id AND viewer.user_id=$2
 JOIN history.messages source ON source.chat_id=c.id AND source.id=reply.reply_to_message_id
 WHERE reply.chat_id=$1 AND reply.id=$3`, chat, user, reply).
		Scan(&original.MessageID, &original.SenderID, &original.Excerpt, &original.HasAttachments)
	if errors.Is(err, sql.ErrNoRows) {
		return &reading.ReplyQuote{State: "unavailable"}, nil
	}
	if err != nil {
		return nil, err
	}
	if original.Excerpt == "" && !original.HasAttachments {
		return &reading.ReplyQuote{State: "unavailable"}, nil
	}
	return &reading.ReplyQuote{State: "available", ReplyOriginal: &original}, nil
}

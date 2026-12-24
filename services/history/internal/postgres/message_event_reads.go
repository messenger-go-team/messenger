package postgres

import (
	"context"
	"database/sql"
	"errors"
	"slices"

	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

// A personal-chat-only API. Group access is governed by membership periods and
// separate routes. Recheck access for every request, not just the first page.
func messageEventWatermark(ctx context.Context, tx *sql.Tx, chat, user string) (int64, error) {
	var watermark int64
	var member bool
	err := tx.QueryRowContext(ctx, `SELECT c.last_seq, EXISTS (
 SELECT FROM history.chat_members WHERE chat_id=c.id AND user_id=$2)
 FROM history.chats c WHERE c.id=$1 AND c.type='personal'`, chat, user).Scan(&watermark, &member)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, chats.ErrNotFound
	}
	if err != nil {
		return 0, err
	}
	if !member {
		return 0, chats.ErrForbidden
	}
	return watermark, nil
}

// These filters use the original message position for the journal index and
// also match its ID. No current state is kept in the journal itself.
const privateHideForMessageSQL = `EXISTS (
 SELECT FROM history.message_events x
 WHERE x.chat_id=m.chat_id AND x.message_seq=m.seq AND x.message_id=m.id
 AND x.kind='message.hidden' AND x.viewer_id=$2)`

const visibleMessageSQL = `NOT ` + privateHideForMessageSQL + ` AND NOT EXISTS (
 SELECT FROM history.message_events x
 WHERE x.chat_id=m.chat_id AND x.message_seq=m.seq AND x.message_id=m.id AND x.kind='message.deleted')`

const snapshotItemsSQL = `SELECT edit.seq,edit.occurred_at,` + historyMessageColumns + `
 FROM history.messages m
 LEFT JOIN LATERAL (
  SELECT x.seq,x.occurred_at FROM history.message_events x
  WHERE x.chat_id=m.chat_id AND x.message_seq=m.seq AND x.message_id=m.id AND x.kind='message.edited'
  ORDER BY x.seq DESC LIMIT 1
 ) edit ON true
 WHERE m.chat_id=$1 AND m.seq<$3 AND ` + visibleMessageSQL + `
 ORDER BY m.seq DESC LIMIT $4`

func (r *Repository) MessageSnapshot(ctx context.Context, chat, user string, q reading.Query) (reading.Snapshot, error) {
	tx, err := r.DB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return reading.Snapshot{}, err
	}
	defer func() { _ = tx.Rollback() }()
	watermark, err := messageEventWatermark(ctx, tx, chat, user)
	if err != nil {
		return reading.Snapshot{}, err
	}
	out := reading.Snapshot{SnapshotSeq: watermark}
	// last_message_seq is the last creation, even when the viewer cannot see
	// that message. It is not the event high-water mark or a write to receipts.
	err = tx.QueryRowContext(ctx, `SELECT coalesce((
 SELECT seq FROM history.messages WHERE chat_id=$1 ORDER BY seq DESC LIMIT 1
 ),0)`, chat).Scan(&out.LastMessageSeq)
	if err != nil {
		return reading.Snapshot{}, err
	}
	if out.LastMessageSeq > watermark {
		return reading.Snapshot{}, chats.ErrUnavailable
	}
	before := messages.MaxSeq + 1
	if q.Before != nil {
		before = *q.Before
	}
	out.Items, err = readSnapshotItems(ctx, tx, chat, user, before, q.Limit+1)
	if err != nil {
		return reading.Snapshot{}, err
	}
	if len(out.Items) > q.Limit {
		out.Items = out.Items[:q.Limit]
		first := out.Items[len(out.Items)-1].Message.Seq
		out.NextBeforeSeq = &first
	}
	slices.Reverse(out.Items)
	if err := tx.Commit(); err != nil {
		return reading.Snapshot{}, err
	}
	return out, nil
}

func readSnapshotItems(ctx context.Context, tx *sql.Tx, chat, user string, before int64, limit int) ([]reading.EventState, error) {
	rows, err := tx.QueryContext(ctx, snapshotItemsSQL, chat, user, before, limit)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	items := []reading.EventState{}
	for rows.Next() {
		var seq sql.NullInt64
		var edited sql.NullTime
		m, err := scanHistoryMessage(rows.Scan, &seq, &edited)
		if err != nil {
			return nil, err
		}
		item := reading.EventState{Status: "visible", VersionSeq: m.Seq, Message: &m}
		if seq.Valid {
			item.VersionSeq = seq.Int64
			at := edited.Time.UTC()
			item.EditedAt = &at
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

func (r *Repository) MessageEvents(ctx context.Context, chat, user string, q reading.EventQuery) (reading.EventPage, error) {
	tx, err := r.DB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return reading.EventPage{}, err
	}
	defer func() { _ = tx.Rollback() }()
	current, err := messageEventWatermark(ctx, tx, chat, user)
	if err != nil {
		return reading.EventPage{}, err
	}
	through := current
	if q.Through != nil {
		through = *q.Through
	}
	if through > current || *q.After > through {
		// A restored database may be behind a previously valid checkpoint.
		// Classify against the watermark only after authorizing the caller.
		return reading.EventPage{}, reading.ErrEventResync
	}
	next, err := readEventWindow(ctx, tx, chat, *q.After, through, q.Limit)
	if err != nil {
		return reading.EventPage{}, err
	}
	events := []reading.MessageEvent{}
	if next > *q.After {
		events, err = projectEventWindow(ctx, tx, chat, user, *q.After, next)
		if err != nil {
			return reading.EventPage{}, err
		}
	}
	if err := tx.Commit(); err != nil {
		return reading.EventPage{}, err
	}
	return reading.EventPage{ThroughSeq: through, NextAfterSeq: next, HasMore: next < through, Events: events}, nil
}

// This query deliberately ignores permissions per event: the raw prefix,
// not the filtered response, advances the cursor. One lookahead tells us
// whether the interval fits, even when it ends with holes in the sequence.
func readEventWindow(ctx context.Context, tx *sql.Tx, chat string, after, through int64, limit int) (int64, error) {
	rows, err := tx.QueryContext(ctx, `SELECT seq FROM history.message_events
 WHERE chat_id=$1 AND seq>$2 AND seq<=$3 ORDER BY seq LIMIT $4`, chat, after, through, limit+1)
	if err != nil {
		return 0, err
	}
	defer func() { _ = rows.Close() }()
	last := after
	for i := 0; rows.Next(); i++ {
		if i == limit {
			return last, nil
		}
		if err := rows.Scan(&last); err != nil {
			return 0, err
		}
	}
	return through, rows.Err()
}

// The projection sees the current edit/delete even if its sequence exceeds
// the pinned horizon. Private hides take precedence for the hiding user;
// only that user's hide event is returned and no public row for its target.
const projectEventWindowSQL = `SELECT e.kind,e.seq,e.message_id,e.message_seq,p.status,p.version_seq,
 CASE WHEN p.status='visible' THEN edit.occurred_at END,
 CASE WHEN p.status='visible' THEN m.sender_id::text ELSE '' END,
 CASE WHEN p.status='visible' THEN m.body ELSE '' END,
 CASE WHEN p.status='visible' THEN m.created_at END,
 p.status='visible' AND m.reply_to_message_id IS NOT NULL,
 CASE WHEN p.status='visible' THEN ` + messageAttachmentsSQL + ` END
 FROM history.message_events e
 JOIN history.messages m ON m.chat_id=e.chat_id AND m.seq=e.message_seq AND m.id=e.message_id
 LEFT JOIN LATERAL (
  SELECT x.seq FROM history.message_events x
  WHERE x.chat_id=m.chat_id AND x.message_seq=m.seq AND x.message_id=m.id AND x.kind='message.deleted'
  ORDER BY x.seq DESC LIMIT 1
 ) deleted ON e.kind<>'message.hidden'
 LEFT JOIN LATERAL (
  SELECT x.seq,x.occurred_at FROM history.message_events x
  WHERE x.chat_id=m.chat_id AND x.message_seq=m.seq AND x.message_id=m.id AND x.kind='message.edited'
  ORDER BY x.seq DESC LIMIT 1
 ) edit ON e.kind<>'message.hidden' AND deleted.seq IS NULL
 CROSS JOIN LATERAL (
  SELECT CASE WHEN e.kind='message.hidden' THEN 'hidden'
              WHEN deleted.seq IS NOT NULL THEN 'deleted' ELSE 'visible' END AS status,
         CASE WHEN e.kind='message.hidden' THEN e.seq ELSE coalesce(deleted.seq,edit.seq,m.seq) END AS version_seq
 ) p
 WHERE e.chat_id=$1 AND e.seq>$3 AND e.seq<=$4 AND
 CASE WHEN e.kind='message.hidden' THEN e.viewer_id=$2 ELSE NOT ` + privateHideForMessageSQL + ` END
 ORDER BY e.seq`

func projectEventWindow(ctx context.Context, tx *sql.Tx, chat, user string, after, next int64) ([]reading.MessageEvent, error) {
	rows, err := tx.QueryContext(ctx, projectEventWindowSQL, chat, user, after, next)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	events := []reading.MessageEvent{}
	for rows.Next() {
		var event reading.MessageEvent
		var m reading.Message
		var files attachmentList
		var created, edited sql.NullTime
		if err := rows.Scan(&event.Type, &event.Seq, &event.MessageID, &event.MessageSeq, &event.State.Status,
			&event.State.VersionSeq, &edited, &m.SenderID, &m.Body, &created, &m.HasReply, &files); err != nil {
			return nil, err
		}
		if event.State.Status == "visible" {
			m.ID, m.ChatID, m.Seq, m.CreatedAt, m.Attachments = event.MessageID, chat, event.MessageSeq, created.Time.UTC(), files
			event.State.Message = &m
			if edited.Valid {
				at := edited.Time.UTC()
				event.State.EditedAt = &at
			}
		}
		events = append(events, event)
	}
	return events, rows.Err()
}

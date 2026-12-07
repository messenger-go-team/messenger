package postgres

import (
	"context"
	"database/sql"
	"strings"

	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

// Search scans the full stored history of one chat for a case-insensitive
// substring, oldest match first. Membership, existence, the page and the
// has_more flag share one read-only snapshot; nothing here changes cursors.
func (r *Repository) Search(ctx context.Context, chat, user string, q reading.SearchQuery) (reading.SearchPage, error) {
	tx, err := r.DB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return reading.SearchPage{}, err
	}
	defer func() { _ = tx.Rollback() }()
	var personal, member bool
	err = tx.QueryRowContext(ctx, `SELECT
 EXISTS(SELECT 1 FROM history.chats WHERE id=$1 AND type='personal'),
 EXISTS(SELECT 1 FROM history.chat_members WHERE chat_id=$1 AND user_id=$2)`, chat, user).Scan(&personal, &member)
	if err != nil {
		return reading.SearchPage{}, err
	}
	if !personal {
		return reading.SearchPage{}, chats.ErrNotFound
	}
	if !member {
		return reading.SearchPage{}, chats.ErrForbidden
	}
	cursor := int64(0)
	if q.After != nil {
		cursor = *q.After
	}
	// Substring search needs wildcards on both sides. escapeLike keeps user
	// text literal; lower() on both sides makes the match case-insensitive.
	// ORDER BY seq gives a stable order and the seq cursor stays exclusive.
	pattern := "%" + escapeLike(q.Text) + "%"
	rows, err := tx.QueryContext(ctx, `SELECT id,chat_id,seq,sender_id,body,created_at
 FROM history.messages WHERE chat_id=$1 AND seq>$2 AND lower(body) LIKE lower($3) ESCAPE '\'
 ORDER BY seq ASC LIMIT $4`, chat, cursor, pattern, q.Limit+1)
	if err != nil {
		return reading.SearchPage{}, err
	}
	defer func() { _ = rows.Close() }()
	items := []reading.Message{}
	for rows.Next() {
		item, err := scanHistoryMessage(rows.Scan)
		if err != nil {
			return reading.SearchPage{}, err
		}
		items = append(items, item)
	}
	if err = rows.Err(); err != nil {
		return reading.SearchPage{}, err
	}
	page := reading.SearchPage{Messages: items, HasMore: len(items) > q.Limit}
	if page.HasMore {
		page.Messages = items[:q.Limit]
	}
	if len(page.Messages) > 0 {
		last := page.Messages[len(page.Messages)-1].Seq
		page.NextAfterSeq = &last
	}
	if err = tx.Commit(); err != nil {
		return reading.SearchPage{}, err
	}
	return page, nil
}

// escapeLike quotes LIKE metacharacters so user input stays a literal pattern.
func escapeLike(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `%`, `\%`)
	s = strings.ReplaceAll(s, `_`, `\_`)
	return s
}

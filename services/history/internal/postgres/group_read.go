package postgres

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"slices"

	"github.com/messenger-go-team/messenger/services/history/internal/groups"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

// SQL fragments take only fixed aliases/parameter expressions from this
// package, never request text. Access to the group itself must already have
// been checked in the same snapshot. Periods are a union, not the hull from
// earliest join to latest leave; boundaries apply to the original message seq.
func groupMessageVisibleSQL(kind, viewer, message string) string {
	position := message + ".seq"
	return "(" + kind + "='open' OR EXISTS (" +
		"SELECT FROM history.group_membership_periods p" +
		" WHERE p.chat_id=" + message + ".chat_id AND p.user_id=" + viewer +
		" AND " + position + ">p.joined_after_seq" +
		" AND (p.left_through_seq IS NULL OR " + position + "<=p.left_through_seq)" +
		")) AND NOT EXISTS (" +
		"SELECT FROM history.message_events v" +
		" WHERE v.chat_id=" + message + ".chat_id AND v.message_seq=" + position + " AND v.message_id=" + message + ".id" +
		" AND (v.kind='message.deleted' OR (v.kind='message.hidden' AND v.viewer_id=" + viewer + ")))"
}

func groupActiveMemberSQL(chat, viewer string) string {
	return "EXISTS (SELECT FROM history.group_member_state gm WHERE gm.chat_id=" + chat +
		" AND gm.user_id=" + viewer + " AND gm.current_membership_id IS NOT NULL)"
}

func groupLiveSQL(chat string) string {
	return chat + ".group_kind IS NOT NULL AND " + chat + ".group_closed_at IS NULL" +
		" AND EXISTS (SELECT FROM history.group_member_state owner WHERE owner.chat_id=" + chat +
		".id AND owner.role='owner' AND owner.current_membership_id IS NOT NULL)"
}

// A caller without a token is member-only. Even a reader presenting a valid
// token has no search or context rights. No public method can carry the result
// of admission across a transaction or between HTTP requests.
func groupReadKind(ctx context.Context, tx *sql.Tx, chat, user string, token []byte) (string, error) {
	var kind string
	var member bool
	err := tx.QueryRowContext(ctx, `SELECT c.group_kind, `+groupActiveMemberSQL("c.id", "$2")+`
 FROM history.chats c WHERE c.id=$1 AND `+groupLiveSQL("c"), chat, user).Scan(&kind, &member)
	if errors.Is(err, sql.ErrNoRows) {
		return "", groups.ErrNotFound
	}
	if err != nil {
		return "", err
	}
	if member {
		return kind, nil
	}
	if kind != "open" || len(token) != groups.LinkTokenBytes {
		return "", groups.ErrNotFound
	}
	digest := sha256.Sum256(token)
	var valid bool
	err = tx.QueryRowContext(ctx, `SELECT EXISTS (
 SELECT FROM history.group_links WHERE chat_id=$1 AND token_digest=$2)`, chat, digest[:]).Scan(&valid)
	if err != nil {
		return "", err
	}
	if !valid {
		return "", groups.ErrNotFound
	}
	return kind, nil
}

func (r *Repository) GroupHistory(ctx context.Context, chat, user string, token []byte, q reading.Query) (reading.Page, error) {
	tx, err := r.DB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return reading.Page{}, err
	}
	defer func() { _ = tx.Rollback() }()
	kind, err := groupReadKind(ctx, tx, chat, user, token)
	if err != nil {
		return reading.Page{}, err
	}
	cursor := messages.MaxSeq + 1
	if q.Before != nil {
		cursor = *q.Before
	}
	if q.After != nil {
		cursor = *q.After
	}
	items, err := readGroupMessagePage(ctx, tx, chat, user, cursor, q.Limit, q.After != nil, kind)
	if err != nil {
		return reading.Page{}, err
	}
	out := reading.Page{Messages: items}
	if q.After == nil {
		slices.Reverse(items)
	}
	if len(items) > 0 {
		first, last := items[0].Seq, items[len(items)-1].Seq
		out.Before, out.After = &first, &last
		visible := groupMessageVisibleSQL("$5::text", "$2", "m")
		err = tx.QueryRowContext(ctx, `SELECT
 EXISTS(SELECT FROM history.messages m WHERE m.chat_id=$1 AND m.seq<$3 AND `+visible+`),
 EXISTS(SELECT FROM history.messages m WHERE m.chat_id=$1 AND m.seq>$4 AND `+visible+`)`,
			chat, user, first, last, kind).Scan(&out.MoreBefore, &out.MoreAfter)
		if err != nil {
			return reading.Page{}, err
		}
	}
	if err := tx.Commit(); err != nil {
		return reading.Page{}, err
	}
	return out, nil
}

func readGroupMessagePage(ctx context.Context, tx *sql.Tx, chat, user string, cursor int64, limit int, after bool, kind string) ([]reading.Message, error) {
	comp, order := "<", "DESC"
	if after {
		comp, order = ">", "ASC"
	}
	return readHistoryMessages(ctx, tx, `SELECT `+historyMessageColumns+` FROM history.messages m
 WHERE m.chat_id=$1 AND m.seq`+comp+`$3 AND `+groupMessageVisibleSQL("$5::text", "$2", "m")+` ORDER BY m.seq `+order+` LIMIT $4`,
		chat, user, cursor, limit, kind)
}

func (r *Repository) GroupSearch(ctx context.Context, chat, user string, q reading.SearchQuery) (reading.SearchPage, error) {
	tx, err := r.DB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return reading.SearchPage{}, err
	}
	defer func() { _ = tx.Rollback() }()
	kind, err := groupReadKind(ctx, tx, chat, user, nil)
	if err != nil {
		return reading.SearchPage{}, err
	}
	var cursor int64
	if q.After != nil {
		cursor = *q.After
	}
	items, err := readHistoryMessages(ctx, tx, `SELECT `+historyMessageColumns+` FROM history.messages m
 WHERE m.chat_id=$1 AND m.seq>$3 AND lower(m.body) LIKE lower($4) ESCAPE '\'
 AND `+groupMessageVisibleSQL("$6::text", "$2", "m")+` ORDER BY m.seq ASC LIMIT $5`,
		chat, user, cursor, "%"+escapeLike(q.Text)+"%", q.Limit+1, kind)
	if err != nil {
		return reading.SearchPage{}, err
	}
	out := reading.SearchPage{Messages: items, HasMore: len(items) > q.Limit}
	if out.HasMore {
		out.Messages = items[:q.Limit]
	}
	if n := len(out.Messages); n != 0 {
		last := out.Messages[n-1].Seq
		out.NextAfterSeq = &last
	}
	if err := tx.Commit(); err != nil {
		return reading.SearchPage{}, err
	}
	return out, nil
}

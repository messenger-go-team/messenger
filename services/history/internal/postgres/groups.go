package postgres

import (
	"context"
	"database/sql"

	"github.com/messenger-go-team/messenger/services/history/internal/groups"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

func (r *Repository) CreateGroup(ctx context.Context, user, kind, title string) (groups.Item, error) {
	tx, err := r.DB.BeginTx(ctx, nil)
	if err != nil {
		return groups.Item{}, err
	}
	defer func() { _ = tx.Rollback() }()
	item := groups.Item{Type: kind, Title: title, OwnerID: user}
	if err := tx.QueryRowContext(ctx, `INSERT INTO history.chats(type,group_kind,title)
    VALUES ('group',$1,$2) RETURNING id,created_at`, kind, title).
		Scan(&item.ID, &item.CreatedAt); err != nil {
		return groups.Item{}, err
	}
	// Never create a legacy chat_members row: old clients and delivery paths
	// must not see the group. Install the owner using the v9 storage primitive.
	if err := tx.QueryRowContext(ctx, `SELECT history.start_group_membership($1,$2,'owner')`,
		item.ID, user).Scan(&item.MembershipID); err != nil {
		return groups.Item{}, err
	}
	if err := tx.Commit(); err != nil {
		return groups.Item{}, err
	}
	item.CreatedAt = item.CreatedAt.UTC()
	return item, nil
}

func (r *Repository) ListGroups(ctx context.Context, user string) ([]groups.Item, error) {
	return listGroups(ctx, r.DB, user, nil)
}

type groupListQueryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func listGroups(ctx context.Context, db groupListQueryer, user string, chat *string) ([]groups.Item, error) {
	// One snapshot for active membership, owner, latest visible message and unread.
	// Separate indexed scans avoid materializing each member's entire history:
	// latest stops at the first visible seq, unread considers only incoming rows
	// above the saved cursor. Both use the same interval predicate.
	const visible = `(c.group_kind='open' OR EXISTS (
    SELECT FROM history.group_membership_periods p
    WHERE p.chat_id=c.id AND p.user_id=mine.user_id AND x.seq>p.joined_after_seq
      AND (p.left_through_seq IS NULL OR x.seq<=p.left_through_seq)
  ))`
	const query = `SELECT c.id,c.group_kind,c.title,c.created_at,owner.user_id,mine.current_membership_id,
    m.id,m.chat_id,m.seq,m.sender_id,m.body,m.created_at,m.reply_to_message_id IS NOT NULL,` + messageAttachmentsSQL + `,
    (SELECT count(*) FROM history.messages x
      WHERE x.chat_id=c.id AND x.seq>mine.last_read_seq AND x.sender_id<>mine.user_id AND ` + visible + `)
    FROM history.group_member_state mine
    JOIN history.chats c ON c.id=mine.chat_id AND c.group_kind IS NOT NULL AND c.group_closed_at IS NULL
    JOIN history.group_member_state owner ON owner.chat_id=c.id AND owner.role='owner'
    LEFT JOIN LATERAL (
      SELECT x.id,x.chat_id,x.seq,x.sender_id,x.body,x.created_at,x.reply_to_message_id
      FROM history.messages x WHERE x.chat_id=c.id AND ` + visible + ` ORDER BY x.seq DESC LIMIT 1
    ) m ON true
    WHERE mine.user_id=$1 AND mine.current_membership_id IS NOT NULL`
	const order = ` ORDER BY m.created_at DESC NULLS LAST,c.id ASC`
	q, args := query, []any{user}
	if chat != nil {
		q += ` AND c.id=$2`
		args = append(args, *chat)
	}
	rows, err := db.QueryContext(ctx, q+order, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	items := []groups.Item{}
	for rows.Next() {
		var item groups.Item
		var id, chat, sender, body sql.NullString
		var seq sql.NullInt64
		var created sql.NullTime
		var attachments attachmentList
		var hasReply bool
		if err := rows.Scan(&item.ID, &item.Type, &item.Title, &item.CreatedAt, &item.OwnerID, &item.MembershipID,
			&id, &chat, &seq, &sender, &body, &created, &hasReply, &attachments, &item.Unread); err != nil {
			return nil, err
		}
		item.CreatedAt = item.CreatedAt.UTC()
		if id.Valid {
			item.LastMessage = &reading.Message{
				ID: id.String, ChatID: chat.String, Seq: seq.Int64, SenderID: sender.String,
				Body: body.String, CreatedAt: created.Time.UTC(), Attachments: attachments, HasReply: hasReply,
			}
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

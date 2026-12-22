package postgres

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"time"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/internal/frameguard"
	"google.golang.org/protobuf/types/known/timestamppb"
)

const frameLockTimeout = "100ms"

var ErrFrameUnavailable = errors.New("message frame guard unavailable")

type FrameOwner struct {
	ID string
	frameguard.Identity
	OwnerDevice, OwnerInode int64
}

// Extra short RPCs cannot consume the normal History pool. Close and
// retirement also do not wait behind the read/Acquire pool or priority waiters.
type FrameStore struct {
	Admission *sql.DB
	Terminal  *sql.DB
}

type frameQuerier interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func (f FrameStore) Ready(ctx context.Context) error {
	for _, db := range []*sql.DB{f.Admission, f.Terminal} {
		var ready bool
		err := db.QueryRowContext(ctx, `SELECT history.message_frame_enabled() AND NOT pg_is_in_recovery()
          AND bool_and(has_function_privilege(signature,'EXECUTE'))
          FROM unnest(ARRAY['history.message_frame_enabled()',
          'history.register_message_frame_owner(uuid,uuid,uuid,bigint,bigint,bigint,bigint,bytea)',
          'history.open_message_frame(uuid,bytea,smallint,bigint,uuid,uuid,uuid)',
          'history.close_message_frame(uuid,bytea,smallint,bigint)',
          'history.active_message_frame_owners(uuid)',
          'history.retire_message_frame_owner(uuid,uuid,uuid,bigint,bigint,bigint,bigint)',
          'history.message_frame_pending(uuid)']) signature`).Scan(&ready)
		if err != nil {
			return err
		}
		if !ready {
			return ErrFrameUnavailable
		}
	}
	return nil
}

func beginFrameTx(ctx context.Context, db *sql.DB) (*sql.Tx, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return nil, err
	}
	_, err = tx.ExecContext(ctx, "SET LOCAL synchronous_commit=on; SET LOCAL lock_timeout='"+frameLockTimeout+"'")
	if err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	return tx, nil
}

func (f FrameStore) Register(ctx context.Context, o FrameOwner, hash []byte) (bool, error) {
	tx, err := beginFrameTx(ctx, f.Admission)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()
	var yes bool
	err = tx.QueryRowContext(ctx, `SELECT history.register_message_frame_owner($1,$2,$3,$4,$5,$6,$7,$8)`,
		o.ID, o.Installation, o.Boot, o.Device, o.Inode, o.OwnerDevice, o.OwnerInode, hash).Scan(&yes)
	if err != nil || !yes {
		return false, err
	}
	return true, tx.Commit()
}

func (f FrameStore) Get(ctx context.Context, q *historyv1.GetMessageEventRequest) (*historyv1.GetMessageEventResponse, error) {
	return messageFrameProjection(ctx, f.Admission, q)
}

func (f FrameStore) Acquire(ctx context.Context, q *historyv1.AcquireMessageFrameRequest, hash []byte) (*historyv1.GetMessageEventResponse, error) {
	tx, err := beginFrameTx(ctx, f.Admission)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()
	ref, lane := q.GetReference(), q.GetLane()
	var locked bool
	// Separate statements are intentional: a snapshot acquired before the
	// advisory lock is not authoritative after the previous writer commits.
	err = tx.QueryRowContext(ctx, `SELECT NOT pg_is_in_recovery() AND history.message_frame_enabled()
        AND pg_try_advisory_xact_lock_shared(139,hashtext(($1::uuid)::text))`, ref.GetChatId()).Scan(&locked)
	if err != nil {
		return nil, err
	}
	if !locked {
		return nil, ErrFrameUnavailable
	}
	projection, err := messageFrameProjection(ctx, tx, ref)
	if err != nil {
		return nil, err
	}
	err = tx.QueryRowContext(ctx, `SELECT history.open_message_frame($1,$2,$3,$4,$5,$6,$7)`,
		lane.GetOwnerId(), hash, lane.GetSlot(), lane.GetGeneration(), ref.GetChatId(),
		projection.GetEvent().GetMessageId(), ref.GetRequesterId()).Scan(&locked)
	if err != nil {
		return nil, err
	}
	if !locked {
		return nil, ErrFrameUnavailable
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return projection, nil
}

func (f FrameStore) Close(ctx context.Context, lane *historyv1.FrameLane, hash []byte) (bool, error) {
	tx, err := beginFrameTx(ctx, f.Terminal)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()
	var yes bool
	err = tx.QueryRowContext(ctx, `SELECT history.close_message_frame($1,$2,$3,$4)`,
		lane.GetOwnerId(), hash, lane.GetSlot(), lane.GetGeneration()).Scan(&yes)
	if err != nil || !yes {
		return false, err
	}
	return true, tx.Commit()
}

func (f FrameStore) Owners(ctx context.Context, after string) ([]FrameOwner, error) {
	rows, err := f.Terminal.QueryContext(ctx, `SELECT * FROM history.active_message_frame_owners(NULLIF($1,'')::uuid)`, after)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var all []FrameOwner
	for rows.Next() {
		var o FrameOwner
		if err := rows.Scan(&o.ID, &o.Installation, &o.Boot, &o.Device, &o.Inode, &o.OwnerDevice, &o.OwnerInode); err != nil {
			return nil, err
		}
		all = append(all, o)
	}
	return all, rows.Err()
}

func (f FrameStore) Retire(ctx context.Context, o FrameOwner) error {
	tx, err := beginFrameTx(ctx, f.Terminal)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	var retired bool
	if err := tx.QueryRowContext(ctx, `SELECT history.retire_message_frame_owner($1,$2,$3,$4,$5,$6,$7)`,
		o.ID, o.Installation, o.Boot, o.Device, o.Inode, o.OwnerDevice, o.OwnerInode).Scan(&retired); err != nil {
		return err
	}
	return tx.Commit()
}

func messageFrameProjection(ctx context.Context, db frameQuerier, ref *historyv1.GetMessageEventRequest) (*historyv1.GetMessageEventResponse, error) {
	// No point-in-time previous body. For edits/deletions and private hides,
	// return only the event reference. Only an unmodified NEW has a body.
	// Older group NEW support uses the same visibility as the current period;
	// mutations still only exist for personal chats.
	var out historyv1.GetMessageEventResponse
	var event historyv1.MessageEvent
	var kind string
	var created historyv1.NewMessageProjection
	var createdAt time.Time
	var files attachmentList
	err := db.QueryRowContext(ctx, `SELECT e.chat_id,e.seq,e.message_id,e.message_seq,e.kind,
  CASE WHEN e.kind='message.new' THEN m.sender_id::text ELSE '' END,
  CASE WHEN e.kind='message.new' THEN m.client_msg_id::text ELSE '' END,
  CASE WHEN e.kind='message.new' THEN m.body ELSE '' END,
  m.created_at,e.kind='message.new' AND m.reply_to_message_id IS NOT NULL,
  CASE WHEN e.kind='message.new' THEN `+messageAttachmentsSQL+` ELSE '[]'::json END
 FROM history.message_events e
 JOIN history.chats c ON c.id=e.chat_id
 JOIN history.messages m ON m.chat_id=e.chat_id AND m.id=e.message_id AND m.seq=e.message_seq
 WHERE e.chat_id=$1 AND e.seq=$2
 AND (c.type='personal' OR e.kind='message.new')
 AND ((c.group_kind IS NULL AND EXISTS (
   SELECT FROM history.chat_members cm WHERE cm.chat_id=c.id AND cm.user_id=$3))
 OR (c.group_kind IS NOT NULL AND c.group_closed_at IS NULL AND EXISTS (
   SELECT FROM history.group_member_state gs JOIN history.group_membership_periods gp
   ON (gp.chat_id,gp.user_id,gp.membership_id)=(gs.chat_id,gs.user_id,gs.current_membership_id)
   WHERE gs.chat_id=c.id AND gs.user_id=$3 AND gp.left_through_seq IS NULL
   AND (c.group_kind='open' OR e.message_seq>gp.joined_after_seq))))
 AND ( (e.kind='message.hidden' AND e.viewer_id=$3)
 OR (e.kind<>'message.hidden' AND NOT EXISTS (
   SELECT FROM history.message_events next WHERE next.chat_id=e.chat_id
   AND next.message_seq=e.message_seq AND next.message_id=e.message_id AND
   ((next.kind='message.hidden' AND next.viewer_id=$3)
      OR (next.kind IN ('message.edited','message.deleted') AND next.seq>e.seq
          AND e.kind IN ('message.new','message.edited'))))))
 `, ref.GetChatId(), ref.GetSeq(), ref.GetRequesterId()).Scan(&event.ChatId, &event.Seq, &event.MessageId,
		&event.MessageSeq, &kind, &created.SenderId, &created.ClientMsgId, &created.Body, &createdAt, &created.HasReply, &files)
	if err != nil {
		return nil, err
	}
	switch kind {
	case "message.new":
		event.Kind = historyv1.MessageEventKind_MESSAGE_EVENT_KIND_NEW
		created.CreatedAt = timestamppb.New(createdAt)
		for _, file := range files {
			created.Attachments = append(created.Attachments, &historyv1.Attachment{Id: file.ID, FileName: file.FileName,
				MediaType: file.MediaType, SizeBytes: file.SizeBytes, HasThumbnail: file.HasThumbnail})
		}
		out.Created = &created
	case "message.edited":
		event.Kind = historyv1.MessageEventKind_MESSAGE_EVENT_KIND_EDITED
	case "message.hidden":
		event.Kind = historyv1.MessageEventKind_MESSAGE_EVENT_KIND_HIDDEN
	case "message.deleted":
		event.Kind = historyv1.MessageEventKind_MESSAGE_EVENT_KIND_DELETED
	default:
		return nil, ErrFrameUnavailable
	}
	out.Event = &event
	return &out, nil
}

// FramePriority is the single entry point for future authorized visibility
// writers. It holds a bounded scheduling lock, not the authority of a frame.
// Close/Retire have their own physical pool. Callers must perform preflight
// auth before taking priority and *recheck* it in their write transaction on conn.
type FramePriority struct {
	DB    *sql.DB
	slots chan struct{}
}

func NewFramePriority(db *sql.DB) *FramePriority {
	return &FramePriority{DB: db, slots: make(chan struct{}, 2)}
}

func (p *FramePriority) Run(ctx context.Context, chat string, write func(context.Context, *sql.Conn) error) error {
	select {
	case p.slots <- struct{}{}:
	default:
		return ErrFrameUnavailable
	}
	defer func() { <-p.slots }()
	ctx, cancel := context.WithTimeout(ctx, 350*time.Millisecond)
	defer cancel()
	conn, err := p.DB.Conn(ctx)
	if err != nil {
		return err
	}
	defer func() {
		// In particular when acquiring or unlocking returned an unknown
		// result, never return this session and its advisory lock to the pool.
		_ = conn.Raw(func(any) error { return driver.ErrBadConn })
		_ = conn.Close()
	}()
	if _, err := conn.ExecContext(ctx, "SET lock_timeout='"+frameLockTimeout+"'; SET idle_session_timeout='1s'"); err != nil {
		return err
	}
	if _, err := conn.ExecContext(ctx, `SELECT pg_advisory_lock(139,hashtext(($1::uuid)::text))`, chat); err != nil {
		return err
	}
	poll := time.NewTicker(5 * time.Millisecond)
	defer poll.Stop()
	for {
		var pending bool
		if err := conn.QueryRowContext(ctx, `SELECT history.message_frame_pending($1)`, chat).Scan(&pending); err != nil {
			return err
		}
		if !pending {
			return write(ctx, conn)
		}
		select {
		case <-ctx.Done():
			return ErrFrameUnavailable
		case <-poll.C:
		}
	}
}

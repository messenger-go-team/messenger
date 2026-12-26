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

// Only known failures before the registration statement may carry this
// evidence to the RPC. Do not attach it to an uncertain COMMIT result or
// a rejected registration which could conflict with an existing owner.
var ErrFrameRegistrationNotAttempted = errors.New("message frame owner registration not attempted")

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

const messageFrameStructuresSQL = `
WITH api(signature) AS (VALUES
 ('history.message_frame_enabled()'),
 ('history.register_message_frame_owner(uuid,uuid,uuid,bigint,bigint,bigint,bigint,bytea)'),
 ('history.open_message_frame(uuid,bytea,smallint,bigint,uuid,uuid,uuid)'),
 ('history.close_message_frame(uuid,bytea,smallint,bigint)'),
 ('history.active_message_frame_owners(uuid)'),
 ('history.retire_message_frame_owner(uuid,uuid,uuid,bigint,bigint,bigint,bigint)'),
 ('history.message_frame_pending(uuid,uuid)'),
 ('history.lock_message_frame_schema()'),
 ('history.message_frame_owner_ready(uuid,uuid,uuid,bigint,bigint,bigint,bigint,bytea)')
), tables(relation, fields) AS (VALUES
 ('history.message_frame_gate', ARRAY['singleton:boolean','enabled:boolean']),
 ('history.message_frame_owners', ARRAY['owner_id:uuid','installation_id:uuid','boot_id:uuid',
   'root_device:bigint','root_inode:bigint','owner_device:bigint','owner_inode:bigint','capability_hash:bytea','retired:boolean']),
 ('history.message_frame_lanes', ARRAY['owner_id:uuid','lane:smallint','generation:bigint',
   'chat_id:uuid','message_id:uuid','viewer_id:uuid'])
), required_indexes(index_name, relation, columns, unique_index, predicate) AS (VALUES
 ('history.message_frame_gate_pkey','history.message_frame_gate',ARRAY['singleton'],true,NULL::text),
 ('history.message_frame_owners_pkey','history.message_frame_owners',ARRAY['owner_id'],true,NULL::text),
 ('history.message_frame_lanes_pkey','history.message_frame_lanes',ARRAY['owner_id','lane'],true,NULL::text),
 ('history.message_frame_open_idx','history.message_frame_lanes',ARRAY['chat_id','message_id','viewer_id'],false,'(chat_id IS NOT NULL)')
), required_constraints(relation, constraint_name, kind, reference) AS (VALUES
 ('history.message_frame_gate','message_frame_gate_singleton_check','c',NULL::text),
 ('history.message_frame_owners','message_frame_owners_root_device_check','c',NULL::text),
 ('history.message_frame_owners','message_frame_owners_root_inode_check','c',NULL::text),
 ('history.message_frame_owners','message_frame_owners_check','c',NULL::text),
 ('history.message_frame_owners','message_frame_owners_owner_inode_check','c',NULL::text),
 ('history.message_frame_owners','message_frame_owners_capability_hash_check','c',NULL::text),
 ('history.message_frame_lanes','message_frame_lanes_lane_check','c',NULL::text),
 ('history.message_frame_lanes','message_frame_lanes_generation_check','c',NULL::text),
 ('history.message_frame_lanes','message_frame_lanes_check','c',NULL::text),
 ('history.message_frame_lanes','message_frame_lanes_owner_id_fkey','f','history.message_frame_owners')
), guard(relation, name, flags, function_name, columns) AS (VALUES
 ('history.message_frame_gate','keep_message_frame_gate',19,'history.keep_message_frame_gate()',ARRAY['enabled']),
 ('history.message_mutation_events','message_frame_mutation_guard',7,'history.guard_message_frame_change()',ARRAY[]::text[]),
 ('history.messages','message_frame_message_guard',27,'history.guard_message_frame_change()',ARRAY[]::text[]),
 ('history.chats','message_frame_chat_guard',27,'history.guard_message_frame_change()',ARRAY['group_closed_at','group_kind','id','type']),
 ('history.chat_members','message_frame_legacy_member_guard',27,'history.guard_message_frame_change()',ARRAY['chat_id','user_id']),
 ('history.group_member_state','message_frame_member_guard',27,'history.guard_message_frame_change()',ARRAY['chat_id','current_membership_id','user_id']),
 ('history.group_membership_periods','message_frame_period_guard',27,'history.guard_message_frame_change()',ARRAY['chat_id','joined_after_seq','left_through_seq','membership_id','user_id']),
 ('history.messages','message_frame_truncate_messages',34,'history.guard_message_frame_change()',ARRAY[]::text[]),
 ('history.chats','message_frame_truncate_chats',34,'history.guard_message_frame_change()',ARRAY[]::text[]),
 ('history.chat_members','message_frame_truncate_members',34,'history.guard_message_frame_change()',ARRAY[]::text[]),
 ('history.group_member_state','message_frame_truncate_group_members',34,'history.guard_message_frame_change()',ARRAY[]::text[]),
 ('history.group_membership_periods','message_frame_truncate_periods',34,'history.guard_message_frame_change()',ARRAY[]::text[]),
 ('history.message_mutation_events','message_frame_truncate_mutations',34,'history.guard_message_frame_change()',ARRAY[]::text[])
)
SELECT NOT pg_is_in_recovery() AND current_setting('session_replication_role') IN ('origin','local')
 AND has_schema_privilege('history','USAGE')
 AND NOT EXISTS (SELECT FROM api a WHERE has_function_privilege(to_regprocedure(a.signature),'EXECUTE') IS NOT TRUE)
 AND to_regprocedure('history.require_message_frame_quiescent(uuid,uuid,uuid)') IS NOT NULL
 AND NOT EXISTS (SELECT FROM tables t WHERE NOT EXISTS (
   SELECT FROM pg_class c WHERE c.oid=to_regclass(t.relation) AND c.relkind='r' AND c.relpersistence='p'
   AND ARRAY(SELECT a.attname||':'||format_type(a.atttypid,a.atttypmod) FROM pg_attribute a
     WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum)=t.fields
   AND NOT EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
     AND a.attnotnull=(t.relation='history.message_frame_lanes' AND a.attname IN ('chat_id','message_id','viewer_id')))

 ))
 AND NOT EXISTS (SELECT FROM required_indexes i WHERE NOT EXISTS (
   SELECT FROM pg_index ix WHERE ix.indexrelid=to_regclass(i.index_name) AND ix.indrelid=to_regclass(i.relation)
    AND ix.indisvalid AND ix.indisready AND ix.indislive AND ix.indisunique=i.unique_index
    AND pg_get_expr(ix.indpred,ix.indrelid) IS NOT DISTINCT FROM i.predicate
    AND ARRAY(SELECT a.attname::text FROM unnest(ix.indkey) WITH ORDINALITY AS col(num,pos)
      JOIN pg_attribute a ON a.attrelid=ix.indrelid AND a.attnum=col.num
      ORDER BY col.pos)=i.columns
 ))
 AND NOT EXISTS (SELECT FROM required_constraints r WHERE NOT EXISTS (
   SELECT FROM pg_constraint k WHERE k.conrelid=to_regclass(r.relation) AND k.conname=r.constraint_name
     AND k.contype::text=r.kind AND k.convalidated AND NOT k.condeferrable
     AND (r.reference IS NULL OR k.confrelid=to_regclass(r.reference))
 ))
 AND NOT EXISTS (SELECT FROM guard g WHERE NOT EXISTS (
   SELECT FROM pg_trigger tr WHERE tr.tgrelid=to_regclass(g.relation) AND tr.tgname=g.name
     AND NOT tr.tgisinternal AND tr.tgenabled IN ('O','A') AND tr.tgtype=g.flags
     AND tr.tgfoid=to_regprocedure(g.function_name) AND tr.tgqual IS NULL AND tr.tgnargs=0
     AND ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid=tr.tgrelid
                AND a.attnum=ANY(tr.tgattr::smallint[]) ORDER BY a.attname::text COLLATE "C")=g.columns
 ))
`

func requireFrameStructures(ctx context.Context, db frameQuerier) error {
	var available bool
	if err := db.QueryRowContext(ctx, messageFrameStructuresSQL).Scan(&available); err != nil {
		return err
	}
	if !available {
		return ErrFrameUnavailable
	}
	return nil
}

// RequireLegacyFrameMode permits pre-v14 databases and a disabled v14 gate.
// An enabled gate must not silently fall back when a restart loses the env.
// The administrator may change the gate only with the fleet stopped.
func RequireLegacyFrameMode(ctx context.Context, db *sql.DB) error {
	enabled, err := messageFrameMode(ctx, db)
	if err != nil {
		return err
	}
	if enabled {
		return ErrFrameUnavailable
	}
	return nil
}

func messageFrameMode(ctx context.Context, db frameQuerier) (bool, error) {
	var installed bool
	if err := db.QueryRowContext(ctx, `SELECT to_regclass('history.message_frame_gate') IS NOT NULL
		OR to_regprocedure('history.message_frame_enabled()') IS NOT NULL`).Scan(&installed); err != nil {
		return false, err
	}
	if !installed {
		return false, nil
	}
	var enabled bool
	if err := db.QueryRowContext(ctx, `SELECT history.message_frame_enabled()`).Scan(&enabled); err != nil {
		return false, err
	}
	return enabled, nil
}

func (f FrameStore) Ready(ctx context.Context) error {
	for _, db := range []*sql.DB{f.Admission, f.Terminal} {
		if err := requireFrameStructures(ctx, db); err != nil {
			return err
		}
		var ready bool
		if err := db.QueryRowContext(ctx, `SELECT history.message_frame_enabled()`).Scan(&ready); err != nil {
			return err
		}
		if !ready {
			return ErrFrameUnavailable
		}
	}
	// Parse and authorize the actual projection without executing it or
	// changing data. The terminal pool does not need to read these tables.
	_, err := f.Admission.ExecContext(ctx, "EXPLAIN "+messageFrameProjectionSQL,
		"00000000-0000-0000-0000-000000000000", int64(0), "00000000-0000-0000-0000-000000000000")
	return err
}

func requireFrameOwner(ctx context.Context, db frameQuerier, id string, i frameguard.Identity, device, inode any, hash []byte) error {
	var current bool
	err := db.QueryRowContext(ctx, `SELECT history.message_frame_owner_ready($1,$2,$3,$4,$5,$6,$7,$8)`,
		id, i.Installation, i.Boot, i.Device, i.Inode, device, inode, hash).Scan(&current)
	if err != nil {
		return err
	}
	if !current {
		return ErrFrameUnavailable
	}
	return nil
}

func (f FrameStore) CheckOwner(ctx context.Context, o FrameOwner, hash []byte) error {
	if err := requireFrameStructures(ctx, f.Admission); err != nil {
		return err
	}
	return requireFrameOwner(ctx, f.Admission, o.ID, o.Identity, o.OwnerDevice, o.OwnerInode, hash)
}

type frameTxStarter interface {
	BeginTx(context.Context, *sql.TxOptions) (*sql.Tx, error)
}

func beginFrameTx(ctx context.Context, db frameTxStarter) (*sql.Tx, error) {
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
		return false, errors.Join(ErrFrameRegistrationNotAttempted, err)
	}
	defer func() { _ = tx.Rollback() }()
	// This check cannot write anything. The registration statement still
	// uses its own gate row lock; a positive probe is not write authority.
	var enabled bool
	if err := tx.QueryRowContext(ctx, `SELECT history.message_frame_enabled()`).Scan(&enabled); err != nil {
		return false, errors.Join(ErrFrameRegistrationNotAttempted, err)
	}
	if !enabled {
		return false, ErrFrameRegistrationNotAttempted
	}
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

func (f FrameStore) Acquire(ctx context.Context, q *historyv1.AcquireMessageFrameRequest, root frameguard.Identity, hash []byte) (*historyv1.GetMessageEventResponse, error) {
	tx, err := beginFrameTx(ctx, f.Admission)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()
	ref, lane := q.GetReference(), q.GetLane()
	// Health may have turned stale, and an existing WS can outlive it.
	// Keep the gate and relevant table DDL locks until this admission's
	// commit, then check a fresh catalog snapshot before projecting data.
	var locked bool
	if err := tx.QueryRowContext(ctx, `SELECT history.lock_message_frame_schema()`).Scan(&locked); err != nil {
		return nil, err
	}
	if !locked {
		return nil, ErrFrameUnavailable
	}
	if err := requireFrameStructures(ctx, tx); err != nil {
		return nil, err
	}
	if err := requireFrameOwner(ctx, tx, lane.GetOwnerId(), root, nil, nil, hash); err != nil {
		return nil, err
	}
	// The separate projection statement observes a snapshot after the
	// advisory lock, not one taken before the preceding writer commits.
	if err := tx.QueryRowContext(ctx, `SELECT pg_try_advisory_xact_lock_shared(139,hashtext(($1::uuid)::text))`,
		ref.GetChatId()).Scan(&locked); err != nil {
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

const messageFrameProjectionSQL = `SELECT e.chat_id,e.seq,e.message_id,e.message_seq,e.kind,
  CASE WHEN e.kind='message.new' THEN m.sender_id::text ELSE '' END,
  CASE WHEN e.kind='message.new' THEN m.client_msg_id::text ELSE '' END,
  CASE WHEN e.kind='message.new' THEN m.body ELSE '' END,
  m.created_at,e.kind='message.new' AND m.reply_to_message_id IS NOT NULL,
  CASE WHEN e.kind='message.new' THEN ` + messageAttachmentsSQL + ` ELSE '[]'::json END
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
 `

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
	err := db.QueryRowContext(ctx, messageFrameProjectionSQL, ref.GetChatId(), ref.GetSeq(), ref.GetRequesterId()).Scan(&event.ChatId, &event.Seq, &event.MessageId,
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

// FramePriority schedules guarded leave/kick and future visibility writers.
// It holds a bounded scheduling lock, not the authority of a frame.
// Close/Retire have their own physical pool. Callers must perform preflight
// auth before taking priority and *recheck* it in their write transaction on conn.
type FramePriority struct {
	DB    *sql.DB
	slots chan struct{}
}

func NewFramePriority(db *sql.DB) *FramePriority {
	return &FramePriority{DB: db, slots: make(chan struct{}, 2)}
}

// Run schedules a writer which may change visibility for any recipient.
func (p *FramePriority) Run(ctx context.Context, chat string, write func(context.Context, *sql.Conn) error) error {
	return p.withPriority(ctx, chat, func(ctx context.Context, conn *sql.Conn) error {
		if err := waitForMessageFrames(ctx, conn, chat, sql.NullString{}); err != nil {
			return err
		}
		return write(ctx, conn)
	})
}

func (p *FramePriority) withPriority(ctx context.Context, chat string, run func(context.Context, *sql.Conn) error) error {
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
	defer func() {
		// In the normal case release before returning the writer's result.
		// Merely closing TCP could let its subsequent fanout reach another
		// History session before PostgreSQL notices the old socket close.
		// If confirmation is lost, the defer above still discards the
		// physical session, and no durable admission is implicitly cleared.
		release, cancel := context.WithTimeout(context.WithoutCancel(ctx), 100*time.Millisecond)
		defer cancel()
		_, _ = conn.ExecContext(release, `SELECT pg_advisory_unlock(139,hashtext(($1::uuid)::text))`, chat)
	}()
	return run(ctx, conn)
}

// The pinned session must hold writer priority, so no new admissions can
// appear between the last poll and the transaction's authoritative checks.
func waitForMessageFrames(ctx context.Context, conn *sql.Conn, chat string, viewer sql.NullString) error {
	return waitForPendingFrames(ctx, conn, `SELECT history.message_frame_pending($1,$2)`, chat, viewer)
}

func waitForPendingFrames(ctx context.Context, conn *sql.Conn, query string, args ...any) error {
	poll := time.NewTicker(5 * time.Millisecond)
	defer poll.Stop()
	for {
		var pending bool
		if err := conn.QueryRowContext(ctx, query, args...).Scan(&pending); err != nil {
			return err
		}
		if !pending {
			return nil
		}
		select {
		case <-ctx.Done():
			return ErrFrameUnavailable
		case <-poll.C:
		}
	}
}

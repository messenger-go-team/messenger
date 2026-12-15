package push

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"net/http"
	"time"
)

type Sessions interface {
	PushSessionActive(context.Context, string, string) (bool, error)
}
type Sender interface {
	Send(context.Context, Subscription, Event, int) (int, error)
}
type Service struct {
	DB       *sql.DB
	Sessions Sessions
	Sender   Sender
}

var ErrConflict = errors.New("subscription unavailable")
var ErrSession = errors.New("session expired")

// Only the browser's own refresh session can reconcile local state. Even a
// successful response does not return capability URLs or encryption secrets.
func (s *Service) EndpointHashes(ctx context.Context, user, sid string) ([]string, error) {
	active, err := s.Sessions.PushSessionActive(ctx, user, sid)
	if err != nil {
		return nil, err
	}
	if !active {
		return []string{}, nil
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT encode(sha256(convert_to(endpoint,'UTF8')),'hex')
 FROM history.push_subscriptions WHERE user_id=$1 AND session_id=$2 ORDER BY id`, user, sid)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	hashes := []string{}
	for rows.Next() {
		var hash string
		if err := rows.Scan(&hash); err != nil {
			return nil, err
		}
		hashes = append(hashes, hash)
	}
	return hashes, rows.Err()
}

func (s *Service) Subscribe(ctx context.Context, user, sid string, sub Subscription) error {
	active, err := s.Sessions.PushSessionActive(ctx, user, sid)
	if err != nil {
		return err
	}
	if !active {
		return ErrSession
	}
	err = s.putSubscription(ctx, user, sid, sub, nil)
	if !errors.Is(err, ErrConflict) {
		return err
	}
	// A browser may have been reset or a session expired without ever receiving
	// a push. Reclaim only old sessions definitively invalidated by Auth, before
	// retrying the capped insert. Do not hold a DB transaction while calling Auth.
	obsolete, err := s.inactiveSubscriptions(ctx, user, sid)
	if err != nil {
		return err
	}
	if len(obsolete) == 0 {
		return ErrConflict
	}
	active, err = s.Sessions.PushSessionActive(ctx, user, sid)
	if err != nil {
		return err
	}
	if !active {
		return ErrSession
	}
	return s.putSubscription(ctx, user, sid, sub, obsolete)
}

func (s *Service) inactiveSubscriptions(ctx context.Context, user, currentSession string) ([]string, error) {
	rows, err := s.DB.QueryContext(ctx, `SELECT id,session_id FROM history.push_subscriptions
 WHERE user_id=$1 AND session_id<>$2 ORDER BY id LIMIT 16`, user, currentSession)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	type binding struct{ id, sid string }
	var candidates []binding
	for rows.Next() {
		var candidate binding
		if err := rows.Scan(&candidate.id, &candidate.sid); err != nil {
			return nil, err
		}
		candidates = append(candidates, candidate)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	sessions := make(map[string]bool)
	var obsolete []string
	for _, candidate := range candidates {
		active, checked := sessions[candidate.sid]
		if !checked {
			active, err = s.Sessions.PushSessionActive(ctx, user, candidate.sid)
			if err != nil {
				return nil, err
			}
			sessions[candidate.sid] = active
		}
		if !active {
			obsolete = append(obsolete, candidate.id)
		}
	}
	return obsolete, nil
}

func (s *Service) putSubscription(ctx context.Context, user, sid string, sub Subscription, obsolete []string) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err = tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 267))`, user); err != nil {
		return err
	}
	for _, id := range obsolete {
		// An endpoint recreated since the snapshot has a new row ID. Never
		// delete another account's binding or the currently enrolling session.
		if _, err := tx.ExecContext(ctx, `DELETE FROM history.push_subscriptions
 WHERE id=$1 AND user_id=$2 AND session_id<>$3`, id, user, sid); err != nil {
			return err
		}
	}
	// Do not reassign an endpoint across accounts or sessions, even when an
	// old tab retries after logout. Cap new endpoints per recipient.
	res, err := tx.ExecContext(ctx, `INSERT INTO history.push_subscriptions AS current_sub
 (user_id,session_id,endpoint,auth_secret,p256dh)
 SELECT $1,$2,$3,$4,$5 WHERE
 (SELECT count(*) FROM history.push_subscriptions WHERE user_id=$1)<16
 OR EXISTS(SELECT 1 FROM history.push_subscriptions WHERE endpoint=$3 AND user_id=$1)
 ON CONFLICT(endpoint) DO UPDATE SET auth_secret=EXCLUDED.auth_secret,p256dh=EXCLUDED.p256dh
 WHERE current_sub.user_id=EXCLUDED.user_id AND current_sub.session_id=EXCLUDED.session_id`,
		user, sid, sub.Endpoint, sub.Keys.Auth, sub.Keys.P256dh)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrConflict
	}
	return tx.Commit()
}
func (s *Service) Unsubscribe(ctx context.Context, user, sid, endpoint string) error {
	_, err := s.DB.ExecContext(ctx, `DELETE FROM history.push_subscriptions WHERE user_id=$1 AND session_id=$2 AND endpoint=$3`, user, sid, endpoint)
	return err
}

// A short catch-up window covers worker restarts. Completed rows are retained
// through the same window, otherwise each poll could resend a due reminder.
func (s *Service) Schedule(ctx context.Context) error {
	if _, err := s.DB.ExecContext(ctx, `DELETE FROM history.push_outbox WHERE expires_at<=statement_timestamp()`); err != nil {
		return err
	}
	_, err := s.DB.ExecContext(ctx, `INSERT INTO history.push_outbox
 (subscription_id,message_id,later_id,schedule_version,due_at,expires_at,next_at)
 SELECT s.id,l.message_id,l.id,l.updated_at,l.due_at,l.due_at+interval '1 hour',statement_timestamp()
 FROM history.later_entries l JOIN history.push_subscriptions s ON s.user_id=l.user_id
 WHERE l.state='active' AND l.due_at<=statement_timestamp() AND l.due_at>statement_timestamp()-interval '1 hour'
 AND s.created_at<=l.due_at
 ON CONFLICT DO NOTHING`)
	return err
}

const maxDeliveryAttempts = 6

type delivery struct {
	Event
	Subscription
	subscriptionID, session string
	attempt                 int
}

func (s *Service) claim(ctx context.Context) (delivery, error) {
	var d delivery
	// Each claim consumes one attempt. Reclaiming a lease after an error
	// writing the outcome must not permit a seventh send.
	err := s.DB.QueryRowContext(ctx, `WITH first AS (
 SELECT id FROM history.push_outbox
 WHERE next_at<=statement_timestamp() AND expires_at>statement_timestamp() AND attempts<$1
 ORDER BY next_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
 )
 UPDATE history.push_outbox o SET attempts=attempts+1,next_at=statement_timestamp()+interval '30 seconds'
 FROM first, history.push_subscriptions s,history.messages m
 WHERE first.id=o.id AND s.id=o.subscription_id AND m.id=o.message_id
 RETURNING o.id,o.attempts,s.id,s.user_id,s.session_id,s.endpoint,s.auth_secret,s.p256dh,m.chat_id,m.id,
 CASE WHEN o.later_id IS NULL THEN 'message' ELSE 'later' END`, maxDeliveryAttempts).
		Scan(&d.ID, &d.attempt, &d.subscriptionID, &d.User, &d.session, &d.Endpoint, &d.Keys.Auth, &d.Keys.P256dh, &d.Chat, &d.Message, &d.Type)
	return d, err
}

func (s *Service) deliver(ctx context.Context, d delivery) (int, error) {
	active, err := s.Sessions.PushSessionActive(ctx, d.User, d.session)
	if err != nil {
		return 0, err
	}
	if !active {
		return http.StatusGone, nil
	}
	// Re-check the recipient, current access, read cursor and exact reminder
	// version after Auth latency, not merely when the work was first queued.
	var ttl int
	err = s.DB.QueryRowContext(ctx, `SELECT greatest(0,least(60,floor(extract(epoch FROM o.expires_at-statement_timestamp()))::int))
 FROM history.push_outbox o
 JOIN history.push_subscriptions s ON s.id=o.subscription_id
 JOIN history.messages m ON m.id=o.message_id
 JOIN history.chat_members cm ON cm.chat_id=m.chat_id AND cm.user_id=s.user_id
 LEFT JOIN history.later_entries l ON l.id=o.later_id AND l.user_id=s.user_id AND l.message_id=o.message_id
 WHERE o.id=$1 AND o.attempts=$2 AND o.next_at IS NOT NULL AND o.expires_at>statement_timestamp()
 AND s.id=$3 AND s.auth_secret=$4 AND s.p256dh=$5 AND
 ((o.later_id IS NULL AND cm.last_read_seq<m.seq AND m.sender_id<>s.user_id) OR
 (l.state='active' AND l.updated_at=o.schedule_version AND l.due_at=o.due_at AND l.due_at<=statement_timestamp()))`,
		d.ID, d.attempt, d.subscriptionID, d.Keys.Auth, d.Keys.P256dh).Scan(&ttl)
	if errors.Is(err, sql.ErrNoRows) {
		return http.StatusNoContent, nil
	}
	if err != nil {
		return 0, err
	}
	return s.Sender.Send(ctx, d.Subscription, d.Event, ttl)
}

// retire removes an invalid binding only for the current attempt. The
// subscription is locked before the outbox row, like unsubscribe's cascade.
// Never hold either lock during Auth or provider requests.
func (s *Service) retire(ctx context.Context, d delivery) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	var exists int
	err = tx.QueryRowContext(ctx, `SELECT 1 FROM history.push_subscriptions
 WHERE id=$1 AND auth_secret=$2 AND p256dh=$3 FOR UPDATE`, d.subscriptionID, d.Keys.Auth, d.Keys.P256dh).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	err = tx.QueryRowContext(ctx, `SELECT 1 FROM history.push_outbox
 WHERE id=$1 AND subscription_id=$2 AND attempts=$3 AND next_at IS NOT NULL
 FOR UPDATE`, d.ID, d.subscriptionID, d.attempt).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `DELETE FROM history.push_subscriptions WHERE id=$1`, d.subscriptionID); err != nil {
		return err
	}
	return tx.Commit()
}

// Dispatch claims one row without holding any connection during network I/O.
// A lease makes a crashed worker's row retriable; event_id stays unchanged.
func (s *Service) Dispatch(ctx context.Context) (bool, error) {
	d, err := s.claim(ctx)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	status, failure := s.deliver(ctx, d)
	if failure == nil && (status == http.StatusGone || status == http.StatusNotFound) {
		return true, s.retire(ctx, d)
	}
	retry := (failure != nil || status == http.StatusRequestTimeout || status == http.StatusTooManyRequests || status >= 500) && d.attempt < maxDeliveryAttempts
	_, err = s.DB.ExecContext(ctx, `UPDATE history.push_outbox SET next_at=
 CASE WHEN $3 THEN statement_timestamp()+$4 * interval '1 second' END WHERE id=$1 AND attempts=$2`,
		d.ID, d.attempt, retry, 1<<min(d.attempt, maxDeliveryAttempts))
	if err == nil && (failure != nil || status < 200 || status >= 300) {
		err = errors.New("notification attempt failed")
	}
	return true, err
}

func (s *Service) Run(ctx context.Context, log *slog.Logger) {
	timer := time.NewTimer(0)
	defer timer.Stop()
	var nextSchedule time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		if time.Now().After(nextSchedule) {
			q, stop := context.WithTimeout(ctx, 4*time.Second)
			err := s.Schedule(q)
			stop()
			if err != nil {
				log.Warn("push scheduling unavailable")
			}
			nextSchedule = time.Now().Add(5 * time.Second)
		}
		work, stop := context.WithTimeout(ctx, 14*time.Second)
		found, err := s.Dispatch(work)
		stop()
		delay := time.Second
		if err != nil {
			log.Warn("push delivery unavailable")
		} else if found {
			delay = 0
		}
		timer.Reset(delay)
	}
}

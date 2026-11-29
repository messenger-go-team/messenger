package main

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

var errInvalidTypingPeer = errors.New("invalid Redis typing recipient")

const redisTypingTimestamp = `
local function timestamp(micros)
    local seconds = math.floor(micros / 1000000)
    local days = math.floor(seconds / 86400)
    local year = 1970
    local function leap(y)
        return y % 4 == 0 and (y % 100 ~= 0 or y % 400 == 0)
    end
    local year_days = 365
    while days >= year_days do
        days = days - year_days
        year = year + 1
        year_days = leap(year) and 366 or 365
    end
    local months = {31, leap(year) and 29 or 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}
    local month = 1
    while days >= months[month] do
        days = days - months[month]
        month = month + 1
    end
    return string.format('%04d-%02d-%02dT%02d:%02d:%02d.%06dZ',
        year, month, days+1, math.floor(seconds/3600)%24, math.floor(seconds/60)%60, seconds%60, micros%1000000)
end
`

// Preparing a true never modifies the aggregate or publishes an event.
// Redis times the publication window from this preparation, independently
// of the sender's clock and of the Redis connection's lifetime.
var prepareRedisTyping = redis.NewScript(redisClockMillis + `
local seq = tonumber(ARGV[1])
local deadline = math.min(tonumber(ARGV[2]), now + tonumber(ARGV[3]))
local publish_by = math.min(deadline, now + tonumber(ARGV[4]))
local pending = redis.call('GET', KEYS[2])
local pending_seq = pending and tonumber(string.match(pending, '^(%d+):')) or 0
if deadline <= now or seq <= math.max(pending_seq, tonumber(redis.call('GET', KEYS[1]) or '0')) then
    return 0
end
redis.call('SET', KEYS[2], seq .. ':' .. deadline .. ':' .. publish_by, 'PXAT', deadline)
return 1
`)

// Aggregate and publish in one Redis turn so an older mutation cannot be
// enqueued after a newer one on a different replica. The event is ordinary WS
// JSON, including for subscribers on the previous broker implementation.
var updateRedisTyping = redis.NewScript(redisClockMillis + redisTypingTimestamp + `
local id, seq = ARGV[1], tonumber(ARGV[2])
local deadline = tonumber(ARGV[3])
local lease = KEYS[1]
local previous = tonumber(redis.call('GET', KEYS[2]) or '0')
-- Stops can continue after recording their sequence separately.
if seq < previous or (seq == previous and deadline ~= 0) then
    return 0
end
if deadline ~= 0 then
    local staged = redis.call('GET', KEYS[4])
    if not staged then
        return 0
    end
    local staged_seq, staged_deadline, publish_by = string.match(staged, '^(%d+):(%d+):(%d+)$')
    if tonumber(staged_seq) ~= seq then
        return 0
    end
    -- A command can outlive the caller's timeout or its TCP connection.
    -- Consume this preparation without touching a newer one.
    redis.call('PEXPIREAT', KEYS[4], now)
    if tonumber(publish_by) <= now then
        return 0
    end
    deadline = tonumber(staged_deadline)
end
redis.call('SET', KEYS[2], seq, 'PX', 2 * tonumber(ARGV[4]))
redis.call('ZREMRANGEBYSCORE', lease, '-inf', now)
local before = redis.call('ZREVRANGE', lease, 0, 0, 'WITHSCORES')
if deadline > now then
    redis.call('ZADD', lease, deadline, id)
else
    redis.call('ZREM', lease, id)
end
local after = redis.call('ZREVRANGE', lease, 0, 0, 'WITHSCORES')
local expires = tonumber(after[2])
if expires then
    redis.call('PEXPIREAT', lease, expires)
end
if ARGV[5] == '' or (deadline == 0 and before[2] == after[2]) then
    return 0
end
local ts = tonumber(clock[1]) * 1000000 + tonumber(clock[2])
ts = math.max(ts, 1 + tonumber(redis.call('GET', KEYS[3]) or '0'))
redis.call('SET', KEYS[3], string.format('%.0f', ts), 'PX', 2 * tonumber(ARGV[4]))
return redis.call('PUBLISH', ARGV[5], cjson.encode({
    type = 'typing', id = ARGV[6], ts = timestamp(ts),
    payload = {chat_id = ARGV[7], user_id = ARGV[8], is_typing = expires ~= nil,
        expires_at = timestamp(expires and expires * 1000 or ts)}
}))
`)

// Fence before any History RPC. A valid old update can still be in transit
// after its Go context has been canceled.
var fenceRedisTyping = redis.NewScript(`
local seq = tonumber(ARGV[1])
if seq <= tonumber(redis.call('GET', KEYS[1]) or '0') then
    return 0
end
redis.call('SET', KEYS[1], seq, 'PX', ARGV[2])
return 1
`)

type redisTypingLease struct {
	peer      string
	expiresAt time.Time
	seq       uint64
	cancel    context.CancelFunc
}

type redisTypingStop struct {
	chat, peer string
	seq        uint64
	expiresAt  time.Time
}

func (s *redisState) typingKeys(socket *socketSession, chatID string) []string {
	key := s.prefix + "typing:live:" + chatID + ":" + socket.userID
	sequence := key + ":" + socket.leaseID
	return []string{key, sequence, s.prefix + "typing:clock", sequence + ":pending"}
}

// An update never occupies the slots reserved for canceling updates.
func (ws *wsEndpoint) mutateRedisTyping(ctx context.Context, socket *socketSession,
	chatID, peerID string, seq uint64, deadline time.Time,
) error {
	state := ws.state
	select {
	case state.typeSlots <- struct{}{}:
		defer func() { <-state.typeSlots }()
	default:
		return errRedisStateBusy
	}
	if !validWSUUID(peerID) || strings.ToLower(peerID) != peerID {
		return errInvalidTypingPeer
	}
	keys := state.typingKeys(socket, chatID)
	prepared, err := prepareRedisTyping.Run(ctx, state.typing, []string{keys[1], keys[3]},
		seq, deadline.UnixMilli(), typingTTL.Milliseconds(), redisOperationTimeout.Milliseconds()).Int()
	if err != nil || prepared != 1 {
		return err
	}

	// Recheck at the source after Redis replies, before handing off anything
	// publishable. Cancellation does not depend on the stop reaching Redis.
	ws.typing.mu.Lock()
	current := socket.redisTyping[chatID]
	approved := current.seq == seq && socket.pendingTyping == nil && ctx.Err() == nil && time.Now().Before(deadline)
	ws.typing.mu.Unlock()
	if !approved {
		return nil
	}
	return ws.publishRedisTyping(ctx, socket, keys, chatID, ws.redis.userChannel(peerID), seq, deadline.UnixMilli())
}

func (ws *wsEndpoint) stopRedisTyping(ctx context.Context, socket *socketSession, stop redisTypingStop) error {
	state := ws.state
	select {
	case state.stopSlots <- struct{}{}:
		defer func() { <-state.stopSlots }()
	default:
		return errRedisStateBusy
	}
	keys := state.typingKeys(socket, stop.chat)
	fenced, err := fenceRedisTyping.Run(ctx, state.typing, keys[1:2], stop.seq, 2*typingTTL.Milliseconds()).Int()
	if err != nil || fenced != 1 {
		return err
	}

	// Clean up our lease even when the old recipient is no longer allowed.
	channel := ""
	if peer, problem := ws.typingPeer(ctx, socket.userID, stop.chat); problem == "" && peer == stop.peer {
		channel = ws.redis.userChannel(peer)
	}
	return ws.publishRedisTyping(ctx, socket, keys, stop.chat, channel, stop.seq, 0)
}

func (ws *wsEndpoint) publishRedisTyping(ctx context.Context, socket *socketSession, keys []string,
	chatID, channel string, seq uint64, expiry int64,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return updateRedisTyping.Run(ctx, ws.state.typing, keys,
		socket.leaseID, seq, expiry, typingTTL.Milliseconds(), channel,
		newWSEventID(), chatID, socket.userID,
	).Err()
}

// Caller holds the typing mutex. The stop's sequence is assigned before the
// next true can be admitted, even if the two workers reach Redis out of order.
func (socket *socketSession) queueRedisTypingStop(chatID string, now time.Time) {
	lease, active := socket.redisTyping[chatID]
	if !active {
		return
	}
	delete(socket.redisTyping, chatID)
	if lease.cancel != nil {
		lease.cancel()
	}
	if !now.Before(lease.expiresAt) {
		return
	}
	if socket.redisTypingStops == nil {
		socket.redisTypingStops = make(map[string]redisTypingStop)
	}
	socket.typingSequence++
	socket.redisTypingStops[chatID] = redisTypingStop{
		chat: chatID, peer: lease.peer, seq: socket.typingSequence, expiresAt: lease.expiresAt,
	}
}

func (ws *wsEndpoint) runRedisTypingStops(ctx context.Context, socket *socketSession) {
	defer ws.flushRedisTypingStops(ws.fanoutCtx, socket, true)
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
		case <-socket.typingStopWake:
			ws.flushRedisTypingStops(ws.fanoutCtx, socket, false)
		}
	}
}

func (ws *wsEndpoint) flushRedisTypingStops(ctx context.Context, socket *socketSession, disconnect bool) {
	ws.typing.mu.Lock()
	now := time.Now()
	if disconnect {
		for chatID := range socket.redisTyping {
			socket.queueRedisTypingStop(chatID, now)
		}
	}
	stops := socket.redisTypingStops
	socket.redisTypingStops = nil
	ws.typing.mu.Unlock()

	budget, cancel := context.WithTimeout(ctx, redisOperationTimeout)
	defer cancel()
	for _, stop := range stops {
		if now.Before(stop.expiresAt) {
			if err := ws.stopRedisTyping(budget, socket, stop); err != nil && ctx.Err() == nil {
				ws.redis.errors.WithLabelValues("typing_stop").Inc()
			}
		}
	}
}

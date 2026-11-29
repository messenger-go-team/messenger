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

// Aggregate and publish in one Redis turn so an older mutation cannot be
// enqueued after a newer one on a different replica. The event is ordinary WS
// JSON, including for subscribers on the previous broker implementation.
var updateRedisTyping = redis.NewScript(redisClockMillis + redisTypingTimestamp + `
local id, seq = ARGV[1], tonumber(ARGV[2])
local deadline = math.min(tonumber(ARGV[3]), now + tonumber(ARGV[4]))
local lease = KEYS[1]
if seq <= tonumber(redis.call('GET', KEYS[2]) or '0') then
    return 0
end
-- A later stop fences even a true whose Redis reply was lost.
redis.call('SET', KEYS[2], seq, 'PX', 2 * tonumber(ARGV[4]))
redis.call('ZREMRANGEBYSCORE', lease, '-inf', now)
local before = redis.call('ZREVRANGE', lease, 0, 0, 'WITHSCORES')
if deadline > now then
    redis.call('ZADD', lease, deadline, id)
elseif deadline == 0 then
    redis.call('ZREM', lease, id)
else
    return 0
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

type redisTypingLease struct {
	peer      string
	expiresAt time.Time
	stop      bool
}

type redisTypingStop struct {
	chat, peer string
	seq        uint64
}

// Called by the socket's typing worker only. Admission and snapshot reads
// are separate from message fanout, and neither waits in a Redis work queue.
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
	if err := ctx.Err(); err != nil {
		return err
	}
	if !validWSUUID(peerID) || strings.ToLower(peerID) != peerID {
		return errInvalidTypingPeer
	}
	channel := ws.redis.userChannel(peerID)
	expiry := int64(0)
	if deadline.IsZero() {
		// Always remove our own lease. A publication to the old peer needs
		// a current membership check, even if the aggregate remains active.
		if currentPeer, problem := ws.typingPeer(ctx, socket.userID, chatID); problem != "" || currentPeer != peerID {
			channel = ""
		}
	} else {
		expiry = deadline.UnixMilli()
	}
	key := state.prefix + "typing:live:" + chatID + ":" + socket.userID
	return updateRedisTyping.Run(ctx, state.typing,
		[]string{key, key + ":" + socket.leaseID, state.prefix + "typing:clock"},
		socket.leaseID, seq, expiry, typingTTL.Milliseconds(), channel,
		newWSEventID(), chatID, socket.userID,
	).Err()
}

func (ws *wsEndpoint) flushRedisTypingStops(ctx context.Context, socket *socketSession, disconnect bool) {
	ws.typing.mu.Lock()
	var stops []redisTypingStop
	now := time.Now()
	for chatID, lease := range socket.redisTyping {
		if !now.Before(lease.expiresAt) {
			delete(socket.redisTyping, chatID)
		} else if disconnect || lease.stop {
			delete(socket.redisTyping, chatID)
			socket.typingSequence++
			stops = append(stops, redisTypingStop{chat: chatID, peer: lease.peer, seq: socket.typingSequence})
		}
	}
	ws.typing.mu.Unlock()
	if len(stops) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, redisOperationTimeout)
	defer cancel()
	for _, stop := range stops {
		if err := ws.mutateRedisTyping(ctx, socket, stop.chat, stop.peer, stop.seq, time.Time{}); err != nil {
			ws.redis.errors.WithLabelValues("typing_stop").Inc()
		}
	}
}

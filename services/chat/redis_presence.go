package main

import (
	"context"
	"errors"
	"maps"
	"slices"
	"time"

	"github.com/redis/go-redis/v9"
)

const redisClockMillis = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
`

var beginPresenceRound = redis.NewScript(redisClockMillis + `
local epoch = redis.call('GET', KEYS[1])
if not epoch then
    epoch = now .. ':' .. ARGV[1]
    redis.call('SET', KEYS[1], epoch)
end
return epoch
`)

// A successful upgrade must already be visible to other replicas. A reserved
// upgrade blocks an offline observation without counting as confirmed activity.
var reservePresenceUpgrade = redis.NewScript(redisClockMillis + `
local deadline = math.min(now + tonumber(ARGV[2]), tonumber(ARGV[3]))
if deadline <= now then
    return 0
end
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZADD', KEYS[1], deadline, ARGV[1])
local latest = redis.call('ZREVRANGE', KEYS[1], 0, 0, 'WITHSCORES')
redis.call('PEXPIREAT', KEYS[1], latest[2])
return 1
`)

// Each row addresses one socket, with a separate last-seen key so TTL cleanup
// cannot replace the time of the last confirmed activity with the close time.
var writePresenceLeases = redis.NewScript(redisClockMillis + `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then
    return 0
end
local ttl, retention = tonumber(ARGV[2]), tonumber(ARGV[3])
for i = 2, #KEYS, 3 do
    local lease, last, pending = KEYS[i], KEYS[i+1], KEYS[i+2]
    local offset = i + 2
    local id = ARGV[offset]
    local seen = math.min(now, tonumber(ARGV[offset+1]))
    local deadline = math.min(seen + ttl, tonumber(ARGV[offset+2]))
    local previous = tonumber(redis.call('GET', last) or '0')
    if seen > previous and seen + retention > now then
        redis.call('SET', last, seen, 'PXAT', seen + retention)
    end
    redis.call('ZREMRANGEBYSCORE', lease, '-inf', now)
    if deadline > now then
        redis.call('ZADD', lease, deadline, id)
        local latest = redis.call('ZREVRANGE', lease, 0, 0, 'WITHSCORES')
        redis.call('PEXPIREAT', lease, latest[2])
    else
        redis.call('ZREM', lease, id)
    end
    redis.call('ZREM', pending, id)
end
return 1
`)

var finishPresenceRound = redis.NewScript(redisClockMillis + `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then
    return 0
end
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
local deadline = now + tonumber(ARGV[3])
redis.call('ZADD', KEYS[2], deadline, ARGV[2])
redis.call('PEXPIREAT', KEYS[2], deadline)
return 1
`)

// Positive observations need one lease. A negative observation also needs a
// complete namespace and a recent full round from each still-leased replica.
var readPresenceLeases = redis.NewScript(redisClockMillis + `
local epoch = redis.call('GET', KEYS[1])
local born = epoch and tonumber(string.match(epoch, '^(%d+):'))
local ttl = tonumber(ARGV[1])
local complete = born and born + ttl <= now
    and redis.call('ZCOUNT', KEYS[2], '(' .. now, '+inf') > 0
    and redis.call('ZCOUNT', KEYS[2], '(' .. now, now + ttl - tonumber(ARGV[2])) == 0
local rows = {}
for i = 3, #KEYS, 3 do
    local latest = redis.call('ZREVRANGE', KEYS[i], 0, 0, 'WITHSCORES')
    local deadline = tonumber(latest[2]) or 0
    if epoch and deadline > now then
        rows[#rows+1] = deadline
    elseif complete and redis.call('ZCOUNT', KEYS[i+2], '(' .. now, '+inf') == 0 then
        rows[#rows+1] = -tonumber(redis.call('GET', KEYS[i+1]) or '0')
    else
        rows[#rows+1] = false
    end
end
return rows
`)

type presenceLease struct {
	user, id string
	seen     int64
	expires  int64
}

func (s *redisState) trackPresence(socket *socketSession, seen time.Time) {
	socket.presenceSeen.Store(seen.UnixMilli())
	s.live.Store(socket, struct{}{})
}

func (s *redisState) removePresence(socket *socketSession) {
	s.live.Delete(socket)
	lease := presenceLease{user: socket.userID, id: socket.leaseID, seen: socket.presenceSeen.Load()}
	select {
	case s.closed <- lease:
	default: // The old lease still expires at its original heartbeat deadline.
	}
}

func (ws *wsEndpoint) redisPresenceInterval() time.Duration {
	return min(time.Second, max(10*time.Millisecond, ws.timing.pingInterval/2))
}

func (ws *wsEndpoint) redisPresenceTTL() time.Duration {
	return ws.timing.pingInterval + ws.timing.pongTimeout + ws.timing.writeTimeout + 2*ws.redisPresenceInterval()
}

func (s *redisState) presenceKeys() []string {
	return []string{s.prefix + "presence:epoch", s.prefix + "presence:replicas"}
}

func (s *redisState) appendPresenceKeys(keys []string, user string) []string {
	return append(keys, s.prefix+"presence:live:"+user, s.prefix+"presence:last:"+user, s.pendingPresenceKey(user))
}

func (s *redisState) pendingPresenceKey(user string) string {
	return s.prefix + "presence:pending:" + user
}

func (ws *wsEndpoint) reservePresence(ctx context.Context, socket *socketSession) error {
	state := ws.state
	select {
	case state.admitSlots <- struct{}{}:
		defer func() { <-state.admitSlots }()
	default:
		return errRedisStateBusy
	}
	if !state.admission.acceptsProbeKey() {
		return errRedisStateBusy
	}
	budget, cancel := context.WithTimeout(ctx, redisOperationTimeout)
	defer cancel()
	key := state.pendingPresenceKey(socket.userID)
	result, err := reservePresenceUpgrade.Run(budget, state.presence, []string{key},
		socket.leaseID, ws.redisPresenceTTL().Milliseconds(), socket.expiresAt.UnixMilli()).Int()
	if err != nil {
		// A lost reply may hide a reservation. Removal is idempotent.
		state.removePresence(socket)
		if ctx.Err() == nil {
			state.admission.recordFailure(key)
		}
		return err
	}
	if result != 1 {
		return errors.New("presence upgrade reservation expired")
	}
	return nil
}

func (ws *wsEndpoint) runRedisPresence(ctx context.Context) {
	replica := newWSEventID()
	var pendingCloses []presenceLease
	ticker := time.NewTicker(ws.redisPresenceInterval())
	defer ticker.Stop()
	for ctx.Err() == nil {
		budget, cancel := context.WithTimeout(ctx, redisOperationTimeout)
		err := ws.syncPresenceLeases(budget, replica, &pendingCloses)
		cancel()
		if err != nil && ctx.Err() == nil {
			ws.redis.errors.WithLabelValues("presence_lease").Inc()
		}
		select {
		case <-ctx.Done():
		case <-ticker.C:
		}
	}
}

func (ws *wsEndpoint) syncPresenceLeases(ctx context.Context, replica string, pendingCloses *[]presenceLease) error {
	state := ws.state
	keys := state.presenceKeys()
	ttl := ws.redisPresenceTTL().Milliseconds()
	epoch, err := beginPresenceRound.Run(ctx, state.presence, keys[:1], replica).Text()
	if err != nil {
		return err
	}

	// Refresh before draining closes. If Range sees a concurrent close, its
	// removal will cover this write. No hub lock is held while sending batches.
	if err := state.refreshLiveLeases(ctx, keys[0], epoch, ttl); err != nil {
		return err
	}
	// Keep only the failed batch in addition to the bounded close queue.
	// Replaying removal of these unique socket IDs is safe after a lost reply.
	remaining := len(state.closed)
	for len(*pendingCloses) > 0 || remaining > 0 {
		if len(*pendingCloses) == 0 {
			count := min(remaining, presenceBatchSize)
			for range count {
				*pendingCloses = append(*pendingCloses, <-state.closed)
			}
			remaining -= count
		}
		if err := state.writeLeases(ctx, keys[0], epoch, ttl, *pendingCloses); err != nil {
			return err
		}
		clear(*pendingCloses)
		*pendingCloses = (*pendingCloses)[:0]
	}
	result, err := finishPresenceRound.Run(ctx, state.presence, keys, epoch, replica, ttl).Int()
	return presenceRoundResult(result, err)
}

func (s *redisState) refreshLiveLeases(ctx context.Context, epochKey, epoch string, ttl int64) error {
	batch := make([]presenceLease, 0, presenceBatchSize)
	var err error
	s.live.Range(func(key, _ any) bool {
		if err = ctx.Err(); err != nil {
			return false
		}
		socket := key.(*socketSession)
		batch = append(batch, presenceLease{
			user: socket.userID, id: socket.leaseID, seen: socket.presenceSeen.Load(), expires: socket.expiresAt.UnixMilli(),
		})
		if len(batch) < cap(batch) {
			return true
		}
		err = s.writeLeases(ctx, epochKey, epoch, ttl, batch)
		batch = batch[:0]
		return err == nil
	})
	if err != nil || len(batch) == 0 {
		return err
	}
	return s.writeLeases(ctx, epochKey, epoch, ttl, batch)
}

func (s *redisState) writeLeases(ctx context.Context, epochKey, epoch string, ttl int64, leases []presenceLease) error {
	keys := make([]string, 1, 1+3*len(leases))
	keys[0] = epochKey
	args := make([]any, 0, 3+3*len(leases))
	args = append(args, epoch, ttl, presenceRetention.Milliseconds())
	for _, lease := range leases {
		keys = s.appendPresenceKeys(keys, lease.user)
		args = append(args, lease.id, lease.seen, lease.expires)
	}
	result, err := writePresenceLeases.Run(ctx, s.presence, keys, args...).Int()
	return presenceRoundResult(result, err)
}

func presenceRoundResult(result int, err error) error {
	if err != nil {
		return err
	}
	if result != 1 {
		return errors.New("redis presence epoch changed")
	}
	return nil
}

func (ws *wsEndpoint) redisPresenceViews(ctx context.Context, peers map[string]struct{}) (map[string]presenceSnapshot, error) {
	state := ws.state
	select {
	case state.readSlots <- struct{}{}:
		defer func() { <-state.readSlots }()
	default:
		return nil, errRedisStateBusy
	}
	ctx, cancel := context.WithTimeout(ctx, redisOperationTimeout)
	defer cancel()
	ttl := ws.redisPresenceTTL()
	freshness := min(ttl/2, 4*ws.redisPresenceInterval())
	views := make(map[string]presenceSnapshot, len(peers))
	for ids := range slices.Chunk(slices.Sorted(maps.Keys(peers)), presenceBatchSize) {
		keys := state.presenceKeys()
		for _, id := range ids {
			keys = state.appendPresenceKeys(keys, id)
		}
		validUntil := time.Now().Add(presenceStartWindow)
		rows, err := readPresenceLeases.Run(ctx, state.presence, keys, ttl.Milliseconds(), freshness.Milliseconds()).Slice()
		if err != nil {
			return nil, err
		}
		if len(rows) != len(ids) {
			return nil, errors.New("invalid redis presence snapshot length")
		}
		for i, row := range rows {
			score, known := row.(int64)
			if !known {
				continue
			}
			snapshot := presenceSnapshot{validUntil: validUntil}
			switch {
			case score > 0:
				snapshot.view.online = true
				snapshot.validUntil = minTime(validUntil, time.UnixMilli(score))
			case score < 0:
				snapshot.view.lastSeen = time.UnixMilli(-score).UTC()
			}
			views[ids[i]] = snapshot
		}
	}
	return views, nil
}

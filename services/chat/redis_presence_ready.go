package main

import (
	"context"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// Check the admission commands on the actual key pattern, including keys from
// failed upgrades. Checking ACLs leaves every user's presence state untouched.
var probePresenceAdmission = redis.NewScript(`
local allowed = redis.acl_check_cmd
local function pending(key)
    return allowed('ZREMRANGEBYSCORE', key, '-inf', '0')
        and allowed('ZADD', key, '1', 'probe')
        and allowed('ZREVRANGE', key, '0', '0', 'WITHSCORES')
        and allowed('PEXPIREAT', key, '1')
end
local epoch, replicas, live, last, reservation = unpack(KEYS, 1, 5)
local base = allowed('EVAL', 'return 1', '0') and allowed('EVALSHA', 'probe', '0')
    and allowed('TIME') and allowed('GET', epoch) and allowed('SET', epoch, 'probe')
    and allowed('GET', last) and allowed('SET', last, '1', 'PXAT', '1')
    and pending(replicas) and allowed('ZCOUNT', replicas, '0', '+inf')
    and pending(live) and allowed('ZREM', live, 'probe')
    and pending(reservation) and allowed('ZCOUNT', reservation, '0', '+inf')
    and allowed('ZREM', reservation, 'probe')
if base then
    -- Verify an actual write as well as the ACLs. This per-namespace canary
    -- can never be a user's reservation and is removed in the same script.
    redis.call('ZADD', reservation, 1, 'probe')
    redis.call('PEXPIREAT', reservation, 1)
end
local results = {base and 1 or 0}
for i = 6, #KEYS do
    local key = KEYS[i]
    local usable = pending(key) and not redis.pcall('ZREVRANGE', key, '0', '0').err
    results[#results+1] = usable and 1 or 0
end
return results
`)

type redisPresenceHealth struct {
	mu       sync.Mutex
	ready    bool
	revision uint64
	failed   map[string]struct{}
}

func (s *redisState) presenceReady() bool {
	s.admission.mu.Lock()
	defer s.admission.mu.Unlock()
	return s.admission.ready && len(s.admitSlots) < cap(s.admitSlots)
}

func (h *redisPresenceHealth) recordFailure(key string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.ready = false
	h.revision++
	h.failed[key] = struct{}{}
}

func (h *redisPresenceHealth) acceptsProbeKey() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	// At most the bounded set of in-flight admissions can still join this map.
	return len(h.failed) < redisMaxACLRechecks
}

func (ws *wsEndpoint) runPresenceAdmissionProbe(ctx context.Context) {
	ticker := time.NewTicker(redisProbeInterval)
	defer ticker.Stop()
	for ctx.Err() == nil {
		budget, cancel := context.WithTimeout(ctx, redisOperationTimeout)
		if !ws.state.probePresence(budget) && ctx.Err() == nil {
			ws.redis.errors.WithLabelValues("presence_probe").Inc()
		}
		cancel()
		select {
		case <-ctx.Done():
		case <-ticker.C:
		}
	}
}

func (s *redisState) probePresence(ctx context.Context) bool {
	h := &s.admission
	keys := s.appendPresenceKeys(s.presenceKeys(), "probe")
	const probeKeys = 5
	h.mu.Lock()
	revision := h.revision
	for key := range h.failed {
		keys = append(keys, key)
	}
	h.mu.Unlock()

	rows, err := probePresenceAdmission.Run(ctx, s.presence, keys).Int64Slice()
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.revision != revision {
		return h.ready // An admission failed after this probe started.
	}
	h.ready = false
	if err != nil || len(rows) != len(keys)-probeKeys+1 {
		return false
	}
	for i, key := range keys[probeKeys:] {
		if rows[i+1] == 1 {
			delete(h.failed, key)
		}
	}
	h.ready = rows[0] == 1 && len(h.failed) == 0
	return h.ready
}

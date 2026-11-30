package main

import (
	"errors"
	"sync"

	"github.com/redis/go-redis/v9"
)

const redisStateConcurrency = 4

var errRedisStateBusy = errors.New("redis state workers busy")

// State commands have their own connection pools. In particular a slow script
// cannot occupy the publisher or subscriber's connections.
type redisState struct {
	presence   *redis.Client
	typing     *redis.Client
	prefix     string
	readSlots  chan struct{}
	admitSlots chan struct{}
	typeSlots  chan struct{}
	stopSlots  chan struct{}
	closed     chan presenceLease
	admission  redisPresenceHealth
	live       sync.Map // *socketSession -> struct{}
}

func newRedisState(broker *redisBroker) *redisState {
	options := *broker.client.Options()
	// Reserve a connection each for lease maintenance and the admission probe.
	options.PoolSize = 2*redisStateConcurrency + 2
	options.MaxActiveConns = options.PoolSize
	options.PipelinePoolSize = -1
	presence := redis.NewClient(&options)

	typingOptions := options
	typingOptions.PoolSize = 2 * redisStateConcurrency
	typingOptions.MaxActiveConns = typingOptions.PoolSize
	return &redisState{
		presence:   presence,
		typing:     redis.NewClient(&typingOptions),
		prefix:     broker.prefix + ":state:",
		readSlots:  make(chan struct{}, redisStateConcurrency),
		admitSlots: make(chan struct{}, redisStateConcurrency),
		typeSlots:  make(chan struct{}, redisStateConcurrency),
		stopSlots:  make(chan struct{}, redisStateConcurrency),
		closed:     make(chan presenceLease, redisQueueSize),
		admission:  redisPresenceHealth{failed: make(map[string]struct{})},
	}
}

func (s *redisState) close() error {
	return errors.Join(s.presence.Close(), s.typing.Close())
}

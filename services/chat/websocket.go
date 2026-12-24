package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/prometheus/client_golang/prometheus"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
)

const wsProtocol = "messenger.v1"

// wsEndpoint tracks upgraded sockets so they can be drained alongside HTTP.
type wsEndpoint struct {
	ready    *atomic.Bool
	verifier *jwtauth.Verifier
	upgrader websocket.Upgrader
	timing   wsTiming
	stopping chan struct{}

	fanoutCtx    context.Context
	cancelFanout context.CancelFunc

	hub                *connectionHub
	presenceRPC        *presenceBatcher
	broker             Broker
	redis              *redisBroker
	state              *redisState
	typing             typingTracker
	history            historyv1.HistoryServiceClient
	frames             *frameClient
	historyReadiness   *historyReadiness
	historyTimeout     time.Duration
	sendLimiter        *sendLimiter
	sendRejections     prometheus.Counter
	mutationRejections prometheus.Counter
	receiptLimiter     *sendLimiter
	receiptSlots       chan struct{}
	logger             *slog.Logger

	mu     sync.Mutex
	active sync.WaitGroup
}

func newWSEndpoint(cfg config, ready *atomic.Bool, timing wsTiming,
	history historyv1.HistoryServiceClient, historyHealth healthpb.HealthClient, logger *slog.Logger,
) *wsEndpoint {
	hub := newConnectionHub()
	if timing.presenceRefresh <= 0 {
		timing.presenceRefresh = defaultPresenceRefresh
	}
	fanoutCtx, cancelFanout := context.WithCancel(context.Background())
	return &wsEndpoint{
		logger:           logger,
		ready:            ready,
		verifier:         cfg.JWTVerifier,
		timing:           timing,
		stopping:         make(chan struct{}),
		fanoutCtx:        fanoutCtx,
		cancelFanout:     cancelFanout,
		hub:              hub,
		presenceRPC:      newPresenceBatcher(),
		broker:           memoryBroker{hub: hub},
		typing:           typingTracker{byUser: make(map[string]map[string]*typingGroup)},
		history:          history,
		historyReadiness: newHistoryReadiness(fanoutCtx, historyHealth, cfg.MessageFrames.Enabled()),
		historyTimeout:   cfg.HistoryRPCTimeout,
		sendLimiter:      newSendLimiter(cfg.SendInterval, cfg.SendBurst, time.Now),
		receiptLimiter:   newSendLimiter(wsReceiptInterval, wsReceiptBurst, time.Now),
		receiptSlots:     make(chan struct{}, wsReceiptConcurrency),
		sendRejections: prometheus.NewCounter(prometheus.CounterOpts{
			Name:        "chat_ws_message_send_rejected_total",
			Help:        "Number of valid message.send commands rejected by Chat before calling History.",
			ConstLabels: prometheus.Labels{"reason": wsRateLimited},
		}),
		mutationRejections: prometheus.NewCounter(prometheus.CounterOpts{
			Name:        "chat_ws_message_mutation_rejected_total",
			Help:        "Number of valid message mutation commands rejected by Chat before calling History.",
			ConstLabels: prometheus.Labels{"reason": wsRateLimited},
		}),
		upgrader: websocket.Upgrader{
			HandshakeTimeout: timing.writeTimeout,
			CheckOrigin: func(r *http.Request) bool {
				origins := r.Header.Values("Origin")
				if len(origins) != 1 {
					return false
				}
				_, allowed := cfg.AllowedOrigins[origins[0]]
				return allowed
			},
			Error: func(w http.ResponseWriter, _ *http.Request, status int, _ error) {
				writeHandshakeError(w, status)
			},
		},
	}
}

// setRedisBroker is called before the HTTP server or hub starts serving.
func (ws *wsEndpoint) setRedisBroker(b *redisBroker) {
	ws.redis = b
	ws.broker = b
	ws.hub.localUserChanged = b.SetLocalUser
	ws.state = newRedisState(b)
	b.state = ws.state
	ws.hub.redisState = ws.state
	b.workers.Go(func() { ws.runRedisPresence(b.ctx) })
	b.workers.Go(func() { ws.runPresenceAdmissionProbe(b.ctx) })
}

func (ws *wsEndpoint) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !ws.ready.Load() {
		writeHandshakeError(w, http.StatusServiceUnavailable)
		return
	}
	token, validProtocol := handshakeCredentials(r.Header.Values("Sec-WebSocket-Protocol"))
	if r.Method != http.MethodGet || !websocket.IsWebSocketUpgrade(r) || !validProtocol {
		writeHandshakeError(w, http.StatusBadRequest)
		return
	}
	if !ws.upgrader.CheckOrigin(r) {
		writeHandshakeError(w, http.StatusForbidden)
		return
	}
	identity, err := ws.verifier.Verify(token)
	if err != nil {
		writeHandshakeError(w, http.StatusUnauthorized)
		return
	}
	// Check History only after validating Origin and JWT, before reserving presence.
	// Nginx can still retry a 503 here, but cannot move an upgraded socket.
	if !ws.readyForUpgrade(r.Context()) || !ws.admit() {
		writeHandshakeError(w, http.StatusServiceUnavailable)
		return
	}
	defer ws.active.Done()

	socket := newSocketSession(nil, identity)
	var registered bool
	if ws.state != nil {
		socket.leaseID = newWSEventID()
		// Establish the pending lease before Gorilla sends HTTP 101. An
		// invisible new socket could otherwise race the last remote close.
		if err := ws.reservePresence(r.Context(), socket); err != nil {
			if r.Context().Err() == nil {
				ws.redis.errors.WithLabelValues("presence_admission").Inc()
			}
			writeHandshakeError(w, http.StatusServiceUnavailable)
			return
		}
		defer func() {
			if !registered {
				ws.state.removePresence(socket)
			}
		}()
	}

	// The reservation may outlast cached History readiness. Recheck History
	// and then Redis Pub/Sub while Nginx can still retry a 503.
	if !ws.readyForUpgrade(r.Context()) {
		writeHandshakeError(w, http.StatusServiceUnavailable)
		return
	}

	// Pass only the selected subprotocol and our response request ID to 101.
	headers := http.Header{}
	headers.Set("Sec-WebSocket-Protocol", wsProtocol)
	headers.Set("X-Request-ID", w.Header().Get("X-Request-ID"))
	conn, err := ws.upgrader.Upgrade(w, r, headers)
	if err != nil {
		return
	}
	defer func() { _ = conn.Close() }()
	socket.conn = conn
	if ws.frames != nil {
		wire, ok := conn.NetConn().(*wireConn)
		if !ok {
			return
		}
		wire.upgraded.Store(true)
		socket.wire = wire
	}

	user, registered := ws.hub.register(ws.fanoutCtx, socket)
	if !registered {
		if !time.Now().Before(socket.expiresAt) {
			ws.sendClose(conn, wsTokenExpired, "access token expired")
		}
		return
	}
	if user != nil && ws.history != nil {
		ws.active.Go(func() { ws.runPresence(user) })
	}
	ws.serveSocket(socket)
}

// handshakeCredentials reads all offered protocol lines, including repeated headers.
func handshakeCredentials(values []string) (token string, validProtocol bool) {
	var protocols, credentials int
	for _, value := range values {
		for item := range strings.SplitSeq(value, ",") {
			protocol := strings.Trim(item, " \t")
			if protocol == wsProtocol {
				protocols++
			}
			if raw, found := strings.CutPrefix(protocol, "bearer."); found {
				credentials++
				token = raw
			}
		}
	}
	if credentials != 1 {
		token = ""
	}
	return token, protocols == 1
}

func writeHandshakeError(w http.ResponseWriter, status int) {
	var code, message string
	switch status {
	case http.StatusUnauthorized:
		code, message = "unauthorized", "Требуется действующий access-токен."
		w.Header().Set("WWW-Authenticate", "Bearer")
	case http.StatusForbidden:
		code, message = "origin_not_allowed", "Источник запроса не разрешён."
	case http.StatusServiceUnavailable:
		code, message = "service_unavailable", "Сервис временно недоступен."
	case http.StatusInternalServerError:
		code, message = "internal_error", "Внутренняя ошибка сервера."
	default:
		status = http.StatusBadRequest
		code, message = "invalid_handshake", "Некорректный запрос на WebSocket-подключение."
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"code": code, "message": message})
}

// Only gate new upgrades. Existing connections retain their reconnect semantics.
func (ws *wsEndpoint) readyForUpgrade(ctx context.Context) bool {
	return ws.ready.Load() && ws.redisReadyForUpgrade() && ws.historyReadiness.ready(ctx) &&
		(ws.frames == nil || ws.frames.ready(ctx)) && ws.ready.Load() && ws.redisReadyForUpgrade()
}

func (ws *wsEndpoint) redisReadyForUpgrade() bool {
	return ws.redis == nil || ws.redis.Ready()
}

// admit counts an in-progress upgrade before net/http gives up the socket.
func (ws *wsEndpoint) admit() bool {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	if !ws.ready.Load() {
		return false
	}
	ws.active.Add(1)
	return true
}

func (ws *wsEndpoint) stopAccepting() {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	ws.ready.Store(false)
	close(ws.stopping)
	ws.cancelFanout()
}

func (ws *wsEndpoint) wait(ctx context.Context) error {
	done := make(chan struct{})
	go func() {
		ws.active.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("shutdown WebSocket: %w", ctx.Err())
	}
}

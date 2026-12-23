package main

import (
	"context"
	"sync"
	"time"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
)

const (
	historyReadyTTL     = 500 * time.Millisecond
	historyNotReadyTTL  = 250 * time.Millisecond
	historyProbeTimeout = time.Second
)

// Each Chat replica shares this cache between /readyz and authenticated
// WebSocket admission, so a reconnect burst cannot fan out Health.Check RPCs.
type historyReadiness struct {
	ctx     context.Context
	client  healthpb.HealthClient
	service string

	mu        sync.Mutex
	pending   chan struct{}
	serving   bool
	expiresAt time.Time
}

func newHistoryReadiness(ctx context.Context, client healthpb.HealthClient, guarded bool) *historyReadiness {
	if client == nil {
		return nil
	}
	service := historyv1.HistoryService_ServiceDesc.ServiceName
	if guarded {
		service = historyv1.MessageEventService_ServiceDesc.ServiceName
	}
	return &historyReadiness{ctx: ctx, client: client, service: service}
}

func (h *historyReadiness) ready(ctx context.Context) bool {
	if ctx.Err() != nil {
		return false
	}
	if h == nil {
		return true
	}
	if h.ctx.Err() != nil {
		return false
	}

	h.mu.Lock()
	now := time.Now()
	if now.Before(h.expiresAt) {
		serving := h.serving
		h.mu.Unlock()
		return serving
	}

	// Do not accept the previous positive result while it is being refreshed.
	pending := h.pending
	if pending == nil {
		pending = make(chan struct{})
		h.pending = pending
		go h.refresh(pending, now)
	}
	h.mu.Unlock()

	select {
	case <-ctx.Done():
		return false
	case <-pending:
		h.mu.Lock()
		defer h.mu.Unlock()
		return ctx.Err() == nil && h.serving && time.Now().Before(h.expiresAt)
	}
}

func (h *historyReadiness) refresh(pending chan struct{}, start time.Time) {
	// No individual HTTP request owns this check. A disconnected client
	// can stop waiting, but the other waiters still get a bounded result.
	ctx, cancel := context.WithTimeout(h.ctx, historyProbeTimeout)
	result, err := h.client.Check(ctx, &healthpb.HealthCheckRequest{
		Service: h.service,
	})
	serving := err == nil && ctx.Err() == nil && result.GetStatus() == healthpb.HealthCheckResponse_SERVING
	cancel()

	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now()
	expiresAt := now.Add(historyNotReadyTTL)
	if serving {
		// Cap the age from probe start as well as time since completion.
		// A slow success cannot extend the window into stale readiness.
		expiresAt = now.Add(historyReadyTTL)
		if capAt := start.Add(historyProbeTimeout); capAt.Before(expiresAt) {
			expiresAt = capAt
		}
		if !now.Before(expiresAt) {
			serving = false
			expiresAt = now.Add(historyNotReadyTTL)
		}
	}
	h.serving = serving
	h.expiresAt = expiresAt
	h.pending = nil
	close(pending)
}

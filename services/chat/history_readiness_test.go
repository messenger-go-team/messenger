package main

import (
	"context"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/status"
)

type historyHealthStub struct {
	healthpb.HealthClient
	check func(context.Context) (*healthpb.HealthCheckResponse, error)
}

func (h historyHealthStub) Check(ctx context.Context, _ *healthpb.HealthCheckRequest, _ ...grpc.CallOption) (*healthpb.HealthCheckResponse, error) {
	return h.check(ctx)
}

func historyServing() *healthpb.HealthCheckResponse {
	return &healthpb.HealthCheckResponse{Status: healthpb.HealthCheckResponse_SERVING}
}

func TestHistoryReadinessUsesOnlyFreshResultsAndRecovers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		calls := 0
		serving := true
		h := newHistoryReadiness(t.Context(), historyHealthStub{check: func(context.Context) (*healthpb.HealthCheckResponse, error) {
			calls++
			if !serving {
				return &healthpb.HealthCheckResponse{Status: healthpb.HealthCheckResponse_NOT_SERVING}, nil
			}
			return historyServing(), nil
		}}, false)
		if !h.ready(t.Context()) {
			t.Fatal("initial serving History was rejected")
		}
		serving = false
		time.Sleep(historyReadyTTL - time.Nanosecond)
		if !h.ready(t.Context()) || calls != 1 {
			t.Fatal("fresh success should be reused without probing")
		}
		time.Sleep(time.Nanosecond)
		if h.ready(t.Context()) || calls != 2 {
			t.Fatal("expired success must not hide a new NOT_SERVING response")
		}
		serving = true
		time.Sleep(historyNotReadyTTL - time.Nanosecond)
		if h.ready(t.Context()) || calls != 2 {
			t.Fatal("negative result should briefly prevent repeated retries")
		}
		time.Sleep(time.Nanosecond)
		if !h.ready(t.Context()) || calls != 3 {
			t.Fatal("History did not regain readiness after negative expiry")
		}
	})
}

func TestHistoryReadinessCoalescesReconnectBurst(t *testing.T) {
	for _, warm := range []bool{false, true} {
		name := "cold"
		if warm {
			name = "expired_positive"
		}
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				const waiters = 2000
				finish := make(chan struct{})
				var calls atomic.Int32
				h := newHistoryReadiness(t.Context(), historyHealthStub{check: func(context.Context) (*healthpb.HealthCheckResponse, error) {
					if calls.Add(1) == 1 && warm {
						return historyServing(), nil
					}
					<-finish
					if warm {
						return nil, status.Error(codes.Unavailable, "History connection lost")
					}
					return historyServing(), nil
				}}, false)
				expected := int32(1)
				if warm {
					if !h.ready(t.Context()) {
						t.Fatal("initial serving History was rejected")
					}
					time.Sleep(historyReadyTTL)
					expected++
				}

				results := make(chan bool, waiters)
				for range waiters {
					go func() { results <- h.ready(t.Context()) }()
				}
				synctest.Wait()
				if calls.Load() != expected || len(results) != 0 {
					t.Errorf("while refresh is blocked: %d probes, %d premature decisions", calls.Load(), len(results))
				}
				close(finish)
				for range waiters {
					if got := <-results; got == warm {
						t.Fatal("a waiter used stale readiness or missed the shared fresh result")
					}
				}
				if got := calls.Load(); got != expected {
					t.Fatalf("%d health probes for %d waiters, want %d", got, waiters, expected)
				}
			})
		})
	}
}

func TestHistoryReadinessCancelledWaiterDoesNotCancelProbe(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		resume := make(chan struct{})
		var calls atomic.Int32
		h := newHistoryReadiness(t.Context(), historyHealthStub{check: func(ctx context.Context) (*healthpb.HealthCheckResponse, error) {
			calls.Add(1)
			select {
			case <-resume:
				return historyServing(), nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}}, false)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		first, second := make(chan bool, 1), make(chan bool, 1)
		go func() { first <- h.ready(ctx) }()
		synctest.Wait()
		go func() { second <- h.ready(t.Context()) }()
		synctest.Wait()
		cancel()
		if <-first {
			t.Fatal("cancelled request was ready")
		}
		synctest.Wait()
		if len(second) != 0 {
			t.Error("cancelling the first waiter completed the shared probe")
		}
		close(resume)
		if !<-second || calls.Load() != 1 {
			t.Fatal("remaining waiter did not get the shared successful check")
		}
	})
}

func TestHistoryReadinessBoundsSlowSuccessAndTimeout(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		calls := 0
		h := newHistoryReadiness(t.Context(), historyHealthStub{check: func(ctx context.Context) (*healthpb.HealthCheckResponse, error) {
			calls++
			if calls == 1 {
				time.Sleep(800 * time.Millisecond)
			} else {
				<-ctx.Done()
			}
			return historyServing(), nil
		}}, false)
		if !h.ready(t.Context()) {
			t.Fatal("successful check within the probe deadline was rejected")
		}
		time.Sleep(199 * time.Millisecond)
		if !h.ready(t.Context()) || calls != 1 {
			t.Fatal("success before age cap must still be fresh")
		}
		time.Sleep(time.Millisecond)
		start := time.Now()
		if h.ready(t.Context()) || calls != 2 || time.Since(start) != historyProbeTimeout {
			t.Fatal("cache should refresh at the age cap and fail closed at the probe deadline")
		}
	})
}

func TestHistoryReadinessIsPerReplica(t *testing.T) {
	var calls atomic.Int32
	client := historyHealthStub{check: func(context.Context) (*healthpb.HealthCheckResponse, error) {
		if calls.Add(1) == 1 {
			return historyServing(), nil
		}
		return nil, status.Error(codes.Unavailable, "second replica lost History")
	}}
	a, b := newHistoryReadiness(t.Context(), client, false), newHistoryReadiness(t.Context(), client, false)
	if !a.ready(t.Context()) || b.ready(t.Context()) || !a.ready(t.Context()) || b.ready(t.Context()) || calls.Load() != 2 {
		t.Fatal("the replicas did not make independent readiness decisions")
	}
}

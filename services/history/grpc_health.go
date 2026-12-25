package main

import (
	"context"
	"sync/atomic"
	"time"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"google.golang.org/grpc/codes"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/status"
)

// historyHealth checks History's core storage over its private gRPC listener.
// The HTTP-only attachment backend is not part of this health scope.
type historyHealth struct {
	healthpb.UnimplementedHealthServer
	ready   *atomic.Bool
	check   func(context.Context) error
	guarded bool
}

func (h *historyHealth) Check(ctx context.Context, req *healthpb.HealthCheckRequest) (*healthpb.HealthCheckResponse, error) {
	result := &healthpb.HealthCheckResponse{Status: healthpb.HealthCheckResponse_NOT_SERVING}
	// Chat selects the health scope for its configured transport. A legacy
	// Chat must not accept new sockets against guarded History. The process
	// shutdown runbook is still required for already-upgraded sockets.
	switch req.GetService() {
	case "":
	case historyv1.HistoryService_ServiceDesc.ServiceName:
		if h.guarded {
			return result, nil
		}
	case historyv1.MessageEventService_ServiceDesc.ServiceName:
		if !h.guarded {
			return result, nil
		}
	default:
		return nil, status.Error(codes.NotFound, "unknown service")
	}
	if h.ready.Load() {
		checkCtx, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		if h.check(checkCtx) == nil && checkCtx.Err() == nil && h.ready.Load() {
			result.Status = healthpb.HealthCheckResponse_SERVING
		}
	}
	return result, nil
}

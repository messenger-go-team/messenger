package main

import (
	"github.com/prometheus/client_golang/prometheus"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type wsEnqueueResult uint8

const (
	wsQueued wsEnqueueResult = iota
	wsQueueFull
	wsQueueUnavailable
	wsReplyEncodingError
)

type chatMetrics struct {
	saveDuration     *prometheus.HistogramVec
	fanoutDuration   *prometheus.HistogramVec
	ackDuration      [wsReplyEncodingError + 1]prometheus.Observer
	fanoutEnqueues   [wsQueueUnavailable + 1]prometheus.Counter
	inboundOverload  prometheus.Counter
	outboundOverload prometheus.Counter
	collectors       []prometheus.Collector
}

func newChatMetrics() *chatMetrics {
	latency := func(name, help string, buckets []float64) *prometheus.HistogramVec {
		return prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name: name, Help: help, Buckets: buckets,
		}, []string{"result"})
	}
	rpcBuckets := []float64{0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.3, 0.5, 1, 2, 3, 5, 10}
	save := latency("chat_ws_message_save_duration_seconds",
		"Duration of Chat SaveMessage calls to History in seconds.", rpcBuckets)
	ack := latency("chat_ws_message_ack_enqueue_duration_seconds",
		"Time from Chat receiving message.send to its message.ack enqueue decision in seconds.",
		[]float64{0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.3, 0.5, 1, 2, 3, 5, 10, 30, 60})
	fanout := latency("chat_ws_message_fanout_duration_seconds",
		"Time to resolve recipients and attempt Broker admission for message.new in seconds.", rpcBuckets)
	enqueues := prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "chat_ws_fanout_socket_enqueues_total",
		Help: "Fanout attempts to enqueue events for local WebSocket connections.",
	}, []string{"result"})
	overload := prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "chat_ws_overload_disconnects_total",
		Help: "WebSocket connections closed for overload, classified by the first close attempt with code 1013.",
	}, []string{"reason"})

	for _, result := range []string{"stored", "duplicate", "unavailable", "deadline_exceeded", "canceled", "rejected", "error", "invalid_response"} {
		save.WithLabelValues(result)
	}
	for _, result := range []string{"accepted", "history_error", "broker_queue_full", "broker_error"} {
		fanout.WithLabelValues(result)
	}
	return &chatMetrics{
		saveDuration:   save,
		fanoutDuration: fanout,
		ackDuration: [wsReplyEncodingError + 1]prometheus.Observer{
			wsQueued:             ack.WithLabelValues("queued"),
			wsQueueFull:          ack.WithLabelValues("queue_full"),
			wsQueueUnavailable:   ack.WithLabelValues("unavailable"),
			wsReplyEncodingError: ack.WithLabelValues("encoding_error"),
		},
		// Bind these counters once so fanout does no label lookup under the hub lock.
		fanoutEnqueues: [wsQueueUnavailable + 1]prometheus.Counter{
			wsQueued:           enqueues.WithLabelValues("queued"),
			wsQueueFull:        enqueues.WithLabelValues("queue_full"),
			wsQueueUnavailable: enqueues.WithLabelValues("unavailable"),
		},
		inboundOverload:  overload.WithLabelValues("command_queue_full"),
		outboundOverload: overload.WithLabelValues("outbox_full"),
		collectors:       []prometheus.Collector{save, ack, fanout, enqueues, overload},
	}
}

func saveFailureResult(err error) string {
	rpcStatus, ok := status.FromError(err)
	if !ok {
		rpcStatus = status.FromContextError(err)
	}
	switch rpcStatus.Code() {
	case codes.Unavailable:
		return "unavailable"
	case codes.DeadlineExceeded:
		return "deadline_exceeded"
	case codes.Canceled:
		return "canceled"
	case codes.InvalidArgument, codes.NotFound, codes.PermissionDenied, codes.AlreadyExists, codes.ResourceExhausted, codes.FailedPrecondition:
		return "rejected"
	default:
		return "error"
	}
}

// The reader and writer can both detect overload on the same socket.
func (s *socketSession) recordOverload(counter prometheus.Counter) {
	if s.overloadRecorded.CompareAndSwap(false, true) {
		counter.Inc()
	}
}

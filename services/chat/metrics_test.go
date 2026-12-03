package main

import (
	"context"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/internal/metrics"
	dto "github.com/prometheus/client_model/go"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/timestamppb"
)

func assertChatMetrics(t *testing.T, url string, want map[string]float64) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url+"/metrics", nil)
	if err != nil {
		t.Fatal(err)
	}
	response, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	data, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusOK {
		t.Fatalf("GET /metrics: HTTP %d", response.StatusCode)
	}
	text := string(data)
	samples := make(map[string]string, len(want))
	for line := range strings.SplitSeq(text, "\n") {
		name, value, _ := strings.Cut(line, " ")
		if _, needed := want[name]; needed {
			samples[name] = value
		}
	}
	for name, count := range want {
		value, err := strconv.ParseFloat(samples[name], 64)
		if err != nil || value != count {
			t.Errorf("%s = %q, want %v", name, samples[name], count)
		}
	}
	return text
}

func TestWSMetricsDistinguishHistoryDeadlineAndInvalidResponse(t *testing.T) {
	history := startTestHistoryRPC(t, messageTestServer{
		save: func(ctx context.Context, req *historyv1.SaveMessageRequest) (*historyv1.SaveMessageResponse, error) {
			if req.GetBody() == "slow save" {
				<-ctx.Done()
				return nil, status.FromContextError(ctx.Err()).Err()
			}
			return &historyv1.SaveMessageResponse{
				MessageId: sendTestMessageID, Seq: wsMaxMessageSeq + 1, CreatedAt: timestamppb.Now(),
			}, nil
		},
	})
	cfg := testConfig(t)
	cfg.HistoryRPCTimeout = 150 * time.Millisecond
	_, url := startTestWSEndpointWithConfig(t, cfg, defaultWSTiming(), history)
	alice, _ := dialTestUser(t, url, fanoutAlice)
	deadlineID := newWSEventID()
	sendTestMessage(t, alice, deadlineID, sendTestClientID, "slow save")
	readTestSendError(t, alice, deadlineID, "temporarily_unavailable", true)
	invalidID := newWSEventID()
	sendTestMessage(t, alice, invalidID, sendTestClientID, "invalid save result")
	readTestSendError(t, alice, invalidID, "internal_error", true)
	assertChatMetrics(t, url, map[string]float64{
		`chat_ws_message_save_duration_seconds_count{result="deadline_exceeded"}`: 1,
		`chat_ws_message_save_duration_seconds_count{result="invalid_response"}`:  1,
		`chat_ws_message_save_duration_seconds_count{result="stored"}`:            0,
		`chat_ws_message_ack_enqueue_duration_seconds_count{result="queued"}`:     0,
		`chat_ws_message_fanout_duration_seconds_count{result="accepted"}`:        0,
	})
}

func TestWSMetricsDoNotQueueACKForRemovedSocket(t *testing.T) {
	history, saved := setupRedisTestHistory(t)
	ws, url := startTestWSEndpoint(t, defaultWSTiming(), history)
	removed, _ := registerPresenceTestSocket(t, ws, fanoutAlice)
	active, _ := dialTestUser(t, url, fanoutAlice)
	waitForConnections(t, ws, 2)
	ws.hub.unregister(removed)

	// Model the command worker reaching its reply after the writer unregistered.
	// The worker already passed the context check and the token is still valid.
	ws.handleWSCommand(t.Context(), removed, wsInboundCommand{
		command: wsCommand{
			kind: wsSendType, id: newWSEventID(), chatID: fanoutChat,
			clientMsgID: sendTestClientID, body: "committed before disconnect",
		},
		receivedAt: time.Now(),
	})

	if queued := len(removed.outgoing); queued != 0 {
		t.Errorf("removed socket received %d queued replies, want 0", queued)
	}
	var event wsNewPayload
	readTestEvent(t, active, "message.new", &event)
	if event.ClientMsgID != sendTestClientID || event.Seq != 1 || saved.count() != 1 {
		t.Fatalf("committed message was not published to the remaining socket: %+v", event)
	}
	assertChatMetrics(t, url, map[string]float64{
		`chat_ws_message_save_duration_seconds_count{result="stored"}`:             1,
		`chat_ws_message_ack_enqueue_duration_seconds_count{result="queued"}`:      0,
		`chat_ws_message_ack_enqueue_duration_seconds_count{result="unavailable"}`: 1,
		`chat_active_websocket_connections`:                                        1,
	})
}

func TestWSMetricsReportCommandQueueOverflow(t *testing.T) {
	saveStarted := make(chan struct{})
	history := startTestHistoryRPC(t, messageTestServer{
		save: func(ctx context.Context, _ *historyv1.SaveMessageRequest) (*historyv1.SaveMessageResponse, error) {
			close(saveStarted)
			<-ctx.Done()
			return nil, status.FromContextError(ctx.Err()).Err()
		},
	})
	cfg := testConfig(t)
	cfg.HistoryRPCTimeout = 10 * time.Second
	ws, url := startTestWSEndpointWithConfig(t, cfg, defaultWSTiming(), history)
	alice, _ := dialTestUser(t, url, fanoutAlice)
	sendTestMessage(t, alice, newWSEventID(), newWSEventID(), "in progress")
	select {
	case <-saveStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("SaveMessage did not start")
	}
	for range wsCommandQueueSize + 1 {
		sendTestMessage(t, alice, newWSEventID(), newWSEventID(), "waiting in commands")
	}
	assertSocketClose(t, alice, websocket.CloseTryAgainLater)
	waitForConnections(t, ws, 0)
	assertChatMetrics(t, url, map[string]float64{
		`chat_active_websocket_connections`:                                   0,
		`chat_ws_overload_disconnects_total{reason="command_queue_full"}`:     1,
		`chat_ws_overload_disconnects_total{reason="outbox_full"}`:            0,
		`chat_ws_message_ack_enqueue_duration_seconds_count{result="queued"}`: 0,
	})
}

func TestWSMetricsCountEachOverloadedSocketOnce(t *testing.T) {
	const sockets = 64
	metrics := newChatMetrics()
	var workers sync.WaitGroup
	for range sockets {
		socket := &socketSession{}
		workers.Go(func() { socket.recordOverload(metrics.inboundOverload) })
		workers.Go(func() { socket.recordOverload(metrics.outboundOverload) })
	}
	workers.Wait()

	var inbound, outbound dto.Metric
	if err := metrics.inboundOverload.Write(&inbound); err != nil {
		t.Fatal(err)
	}
	if err := metrics.outboundOverload.Write(&outbound); err != nil {
		t.Fatal(err)
	}
	if total := inbound.GetCounter().GetValue() + outbound.GetCounter().GetValue(); total != sockets {
		t.Fatalf("overload disconnects = %v for %d sockets", total, sockets)
	}
}

func TestRedisCountersBeforeFirstEvent(t *testing.T) {
	// Keep background probes on an isolated local socket. The test only checks
	// zeroes for publication and presence updates, which probes cannot increment.
	listener, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	broker, err := newRedisBroker(redisBrokerConfig{
		URL: "redis://" + listener.Addr().String(), Prefix: "counter-baseline",
	}, nil, newLogger(io.Discard, "test", slog.LevelInfo))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = broker.Close() })
	server := httptest.NewServer(metrics.NewHandler(broker.Collectors()...))
	t.Cleanup(server.Close)

	assertChatMetrics(t, server.URL, map[string]float64{
		`chat_redis_broker_errors_total{operation="publish"}`:         0,
		`chat_redis_broker_errors_total{operation="typing_update"}`:   0,
		`chat_redis_broker_dropped_events_total{reason="invalid"}`:    0,
		`chat_redis_broker_dropped_events_total{reason="queue_full"}`: 0,
	})
	if err := broker.Publish(t.Context(), []string{fanoutAlice}, nil); err == nil {
		t.Fatal("invalid publication was accepted")
	}
	assertChatMetrics(t, server.URL, map[string]float64{
		`chat_redis_broker_dropped_events_total{reason="invalid"}`: 1,
	})
}

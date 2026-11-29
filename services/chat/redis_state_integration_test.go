package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	dto "github.com/prometheus/client_model/go"
	"github.com/redis/go-redis/v9"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/timestamppb"
)

func TestRedisPresenceAcrossReplicas(t *testing.T) {
	redisURL, client := redisIntegrationClient(t)
	history := startTestHistoryRPC(t, presenceTestHistory{list: func(_ context.Context, id string) ([]string, error) {
		return testPresencePair(id), nil
	}})
	timing := wsTiming{
		pingInterval: 200 * time.Millisecond, pongTimeout: 150 * time.Millisecond,
		writeTimeout: 400 * time.Millisecond, presenceRefresh: 80 * time.Millisecond,
	}
	prefix := "chatpresence_" + newWSEventID()
	a, _, urlA := startRedisTestReplicaWithTiming(t, redisURL, prefix, history, timing)
	b, _, urlB := startRedisTestReplicaWithTiming(t, redisURL, prefix, history, timing)

	bobB, _ := dialTestUser(t, urlB, fanoutBob)
	bobBEvents := readPresenceFrames(t, bobB)
	bobA, _ := dialTestUser(t, urlA, fanoutBob)
	_ = readPresenceFrames(t, bobA)
	alice, _ := dialTestUser(t, urlA, fanoutAlice)
	events := readPresenceFrames(t, alice)
	expectPresence(t, events, fanoutBob, "online")
	expectPresence(t, bobBEvents, fanoutAlice, "online")
	key := a.state.appendPresenceKeys(nil, fanoutBob)[0]
	waitRedisTest(t, "both tab leases before closing one", func() bool {
		count, err := client.ZCard(t.Context(), key).Result()
		return err == nil && count == 2
	})

	if err := bobA.Close(); err != nil {
		t.Fatal(err)
	}
	waitForConnections(t, a, 1)
	for range 3 {
		expectPresenceSilence(t, events)
	}

	reconnected, _ := dialTestUser(t, urlA, fanoutAlice)
	fresh := readPresenceFrames(t, reconnected)
	expectPresence(t, fresh, fanoutBob, "online")
	if err := bobB.Close(); err != nil {
		t.Fatal(err)
	}
	waitForConnections(t, b, 0)
	for _, stream := range []<-chan presenceTestFrame{events, fresh} {
		seen, _ := expectPresence(t, stream, fanoutBob, "offline")
		if seen.IsZero() {
			t.Fatal("lost the last confirmed presence when the final remote tab closed")
		}
	}
}

func TestRedisTypingAcrossReplicas(t *testing.T) {
	redisURL, client := redisIntegrationClient(t)
	history, _ := setupRedisTestHistory(t)
	prefix := "chattyping_" + newWSEventID()
	_, _, urlA := startRedisTestReplica(t, redisURL, prefix, history)
	_, b, urlB := startRedisTestReplica(t, redisURL, prefix, history)
	aliceA, _ := dialTestUser(t, urlA, fanoutAlice)
	aliceB, _ := dialTestUser(t, urlB, fanoutAlice)
	bob, _ := dialTestUser(t, urlB, fanoutBob)
	waitRedisTestSubscribers(t, client, b.userChannel(fanoutBob), 1)

	writeTestTyping(t, aliceA, true)
	first := readWSTyping(t, bob, true)
	writeTestTyping(t, aliceB, true)
	if second := readWSTyping(t, bob, true); !second.After(first) {
		t.Fatalf("second tab deadline %s must follow %s", second, first)
	}
	writeTestTyping(t, aliceB, false)
	if restored := readWSTyping(t, bob, true); !restored.Equal(first) {
		t.Fatalf("stopping the second tab left deadline %s, want %s", restored, first)
	}
	if err := aliceA.Close(); err != nil {
		t.Fatal(err)
	}
	readWSTyping(t, bob, false)
}

func TestRedisPresenceRebuildsAfterLostData(t *testing.T) {
	redisURL, client := redisIntegrationClient(t)
	proxy := startRedisTestProxy(t, client.Options().Addr)
	history := startTestHistoryRPC(t, presenceTestHistory{
		list: func(_ context.Context, id string) ([]string, error) { return testPresencePair(id), nil },
	})
	timing := wsTiming{
		pingInterval: 200 * time.Millisecond, pongTimeout: 150 * time.Millisecond,
		writeTimeout: 400 * time.Millisecond, presenceRefresh: 80 * time.Millisecond,
	}
	prefix := "chatpresence_" + newWSEventID()
	a, _, urlA := startRedisTestReplicaWithTiming(t, redisURL, prefix, history, timing)
	_, _, urlB := startRedisTestReplicaWithTiming(t, proxy.redisURL(t, redisURL), prefix, history, timing)
	bob, _ := dialTestUser(t, urlB, fanoutBob)
	_ = readPresenceFrames(t, bob) // Keep responding to ping during the outage.
	alice, _ := dialTestUser(t, urlA, fanoutAlice)
	before := readPresenceFrames(t, alice)
	expectPresence(t, before, fanoutBob, "online")

	keys := a.state.presenceKeys()
	epoch, err := client.Get(t.Context(), keys[0]).Result()
	if err != nil {
		t.Fatal(err)
	}
	proxy.setOnline(false)
	keys = a.state.appendPresenceKeys(keys, fanoutBob)
	if err := client.Del(t.Context(), keys...).Err(); err != nil {
		t.Fatal(err)
	}
	waitRedisTest(t, "a different epoch", func() bool {
		now, err := client.Get(t.Context(), keys[0]).Result()
		return err == nil && now != epoch
	})
	fresh, _ := dialTestUser(t, urlA, fanoutAlice)
	after := readPresenceFrames(t, fresh)
	for range 3 {
		expectPresenceSilence(t, after)
		expectPresenceSilence(t, before)
	}
	proxy.setOnline(true)
	expectPresence(t, after, fanoutBob, "online")
	expectPresence(t, before, fanoutBob, "online")
}

func TestRedisTypingHistoryUnavailable(t *testing.T) {
	redisURL, redisClient := redisIntegrationClient(t)
	history := startTestMembershipRPC(t, func(_ context.Context, req *historyv1.GetChatMembersRequest) (*historyv1.GetChatMembersResponse, error) {
		if req.GetRequesterId() != fanoutAlice || req.GetChatId() != fanoutChat {
			t.Errorf("unexpected membership request: %v", req)
		}
		return nil, status.Error(codes.Unavailable, "injected History failure")
	})
	prefix := "chattyping_" + newWSEventID()
	a, _, urlA := startRedisTestReplica(t, redisURL, prefix, history)
	_, b, urlB := startRedisTestReplica(t, redisURL, prefix, history)
	alice, _ := dialTestUser(t, urlA, fanoutAlice)
	bob, _ := dialTestUser(t, urlB, fanoutBob)
	waitRedisTestSubscribers(t, redisClient, b.userChannel(fanoutBob), 1)
	id := writeTestTyping(t, alice, true)
	expectRetryableTypingError(t, alice, id)
	assertRedisTestFence(t, a, fanoutBob, bob)
}

func expectRetryableTypingError(t *testing.T, conn *websocket.Conn, id string) {
	t.Helper()
	frame := readRedisTestFrame(t, conn, 2*time.Second)
	var problem wsErrorPayload
	err := json.Unmarshal(frame.Payload, &problem)
	fields, duplicate := decodeWSObject(frame.Payload)
	if frame.Type != "error" || frame.ID != id || err != nil || duplicate ||
		problem.Code != "temporarily_unavailable" || !problem.Retryable ||
		problem.RequestType == nil || *problem.RequestType != wsTypingType || string(fields["client_msg_id"]) != "null" {
		t.Fatalf("unexpected typing error for %s: %s %s %s", id, frame.Type, frame.ID, frame.Payload)
	}
}

func TestRedisTypingSlowAndSaturatedDoesNotDelayMessage(t *testing.T) {
	for _, scenario := range []struct {
		name   string
		script *redis.Script
	}{
		{name: "prepare", script: prepareRedisTyping},
		{name: "publish", script: updateRedisTyping},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			redisURL, client := redisIntegrationClient(t)
			proxy := startRedisTestProxy(t, client.Options().Addr)
			history, saved := setupRedisTestHistory(t)
			prefix := "chattyping_" + newWSEventID()
			a, _, urlA := startRedisTestReplica(t, proxy.redisURL(t, redisURL), prefix, history)
			_, b, urlB := startRedisTestReplica(t, redisURL, prefix, history)
			bob, _ := dialTestUser(t, urlB, fanoutBob)
			waitRedisTestSubscribers(t, client, b.userChannel(fanoutBob), 1)
			if err := scenario.script.Load(t.Context(), client).Err(); err != nil {
				t.Fatal(err)
			}
			gate := proxy.holdCommand(t, "EVALSHA", scenario.script.Hash())
			for range redisStateConcurrency {
				tab, _ := dialTestUser(t, urlA, fanoutAlice)
				writeTestTyping(t, tab, true)
			}
			waitRedisTest(t, "all typing slots to enter the Redis dependency", func() bool {
				return gate.reached.Load() == redisStateConcurrency && len(a.state.typeSlots) == redisStateConcurrency
			})
			alice, _ := dialTestUser(t, urlA, fanoutAlice)
			id := writeTestTyping(t, alice, true)
			expectRetryableTypingError(t, alice, id)
			ack := sendRedisTestMessage(t, alice, newWSEventID(), 1, 750*time.Millisecond)
			if saved.count() != 1 {
				t.Fatal("History SaveMessage was not reached with Redis typing held")
			}
			assertRedisTestMessage(t, ack, bob)
			if len(a.state.typeSlots) != redisStateConcurrency {
				t.Fatal("typing RPCs have to remain in flight when ACK and message.new arrive")
			}
			gate.unblock()
			readWSTyping(t, bob, true)
			waitRedisTest(t, "typing slots returned", func() bool { return len(a.state.typeSlots) == 0 })

		})
	}
}

func TestRedisPresenceHeartbeatSurvivesRemoteLeaseExpiry(t *testing.T) {
	redisURL, client := redisIntegrationClient(t)
	proxy := startRedisTestProxy(t, client.Options().Addr)
	history := startTestHistoryRPC(t, presenceTestHistory{
		list: func(_ context.Context, id string) ([]string, error) { return testPresencePair(id), nil },
	})
	timing := wsTiming{
		pingInterval: 200 * time.Millisecond, pongTimeout: 150 * time.Millisecond,
		writeTimeout: 300 * time.Millisecond, presenceRefresh: 80 * time.Millisecond,
	}
	prefix := "chatpresence_" + newWSEventID()
	a, _, urlA := startRedisTestReplicaWithTiming(t, redisURL, prefix, history, timing)
	b, _, urlB := startRedisTestReplicaWithTiming(t, proxy.redisURL(t, redisURL), prefix, history, timing)
	bobA, _ := dialTestUser(t, urlA, fanoutBob)
	_ = readPresenceFrames(t, bobA)
	bobB, _ := dialTestUser(t, urlB, fanoutBob)
	_ = readPresenceFrames(t, bobB)
	alice, _ := dialTestUser(t, urlA, fanoutAlice)
	events := readPresenceFrames(t, alice)
	expectPresence(t, events, fanoutBob, "online")

	key := a.state.appendPresenceKeys(nil, fanoutBob)[0]
	waitRedisTest(t, "two independent Bob leases", func() bool {
		count, err := client.ZCard(t.Context(), key).Result()
		return err == nil && count == 2
	})
	peerLease := presenceLastSeen(a, fanoutBob)
	proxy.setOnline(false)
	if err := bobB.Close(); err != nil {
		t.Fatal(err)
	}
	waitForConnections(t, b, 0)
	waitRedisTest(t, "remote lease expiry and local lease renewed by a matching Pong", func() bool {
		rows, err := client.ZRangeWithScores(t.Context(), key, 0, -1).Result()
		return err == nil && len(rows) == 1 &&
			time.UnixMilli(int64(rows[0].Score)).After(peerLease.Add(a.redisPresenceTTL()))
	})
	expectPresenceSilence(t, events)
	if err := bobA.Close(); err != nil {
		t.Fatal(err)
	}
	seen, _ := expectPresence(t, events, fanoutBob, "offline")
	if seen.Before(peerLease) {
		t.Fatalf("last seen %s must include later confirmed activity since %s", seen, peerLease)
	}
}

func TestRedisPresenceWithholdsSnapshotWithoutHistoryGrant(t *testing.T) {
	redisURL, client := redisIntegrationClient(t)
	var allowed atomic.Bool
	disallowed := make(chan struct{}, 1)
	history := startTestHistoryRPC(t, presenceTestHistory{
		list: func(_ context.Context, id string) ([]string, error) { return testPresencePair(id), nil },
		authorize: func(_ context.Context, id string, peers []string) ([]string, error) {
			if id == fanoutAlice && !allowed.Load() {
				select {
				case disallowed <- struct{}{}:
				default:
				}
				return nil, nil
			}
			return peers, nil
		},
	})
	timing := wsTiming{
		pingInterval: 200 * time.Millisecond, pongTimeout: 150 * time.Millisecond,
		writeTimeout: 300 * time.Millisecond, presenceRefresh: 80 * time.Millisecond,
	}
	prefix := "chatpresence_" + newWSEventID()
	a, _, urlA := startRedisTestReplicaWithTiming(t, redisURL, prefix, history, timing)
	_, _, urlB := startRedisTestReplicaWithTiming(t, redisURL, prefix, history, timing)
	bob, _ := dialTestUser(t, urlB, fanoutBob)
	_ = readPresenceFrames(t, bob)
	alice, _ := dialTestUser(t, urlA, fanoutAlice)
	events := readPresenceFrames(t, alice)
	waitPresenceSignal(t, disallowed)
	expectPresenceSilence(t, events)
	allowed.Store(true)
	expectPresence(t, events, fanoutBob, "online")

	allowed.Store(false)
	select {
	case <-disallowed:
	default:
	}
	if err := bob.Close(); err != nil {
		t.Fatal(err)
	}
	key := a.state.appendPresenceKeys(nil, fanoutBob)[0]
	waitRedisTest(t, "Bob's last lease removed", func() bool {
		count, err := client.ZCard(t.Context(), key).Result()
		return err == nil && count == 0
	})
	waitPresenceSignal(t, disallowed)
	expectPresenceSilence(t, events)
}

func TestRedisTypingExpiresDuringOutage(t *testing.T) {
	redisURL, client := redisIntegrationClient(t)
	proxy := startRedisTestProxy(t, client.Options().Addr)
	history, _ := setupRedisTestHistory(t)
	prefix := "chattyping_" + newWSEventID()
	a, _, urlA := startRedisTestReplica(t, proxy.redisURL(t, redisURL), prefix, history)
	b, broker, urlB := startRedisTestReplica(t, redisURL, prefix, history)
	alice, _ := dialTestUser(t, urlA, fanoutAlice)
	bob, _ := dialTestUser(t, urlB, fanoutBob)
	waitRedisTestSubscribers(t, client, broker.userChannel(fanoutBob), 1)
	start := time.Now()
	writeTestTyping(t, alice, true)
	expires := readWSTyping(t, bob, true)
	if expires.Before(start) || expires.After(time.Now().Add(typingTTL)) {
		t.Fatalf("unbounded typing expiration: %s", expires)
	}

	proxy.setOnline(false)
	writeTestTyping(t, alice, false)
	waitRedisTest(t, "failed stop after Redis disconnect", func() bool {
		metric := &dto.Metric{}
		err := a.redis.errors.WithLabelValues("typing_stop").Write(metric)
		return err == nil && metric.GetCounter().GetValue() >= 1
	})
	assertRedisTestFence(t, b, fanoutBob, bob) // No invented stop arrived.
	key := b.state.prefix + "typing:live:" + fanoutChat + ":" + fanoutAlice
	waitRedisTest(t, "typing key expires without a successful stop", func() bool {
		count, err := client.Exists(t.Context(), key).Result()
		return err == nil && count == 0 && !time.Now().Before(expires)
	})
	proxy.setOnline(true)
	waitRedisTest(t, "sender's Redis reconnect", a.redis.Ready)
	assertRedisTestFence(t, b, fanoutBob, bob) // No expired true is replayed.
	writeTestTyping(t, alice, true)
	if renewed := readWSTyping(t, bob, true); !renewed.After(expires) {
		t.Fatalf("typing did not recover on the existing socket: %s after %s", renewed, expires)
	}
}

func TestRedisTypingStopFencesLateMutation(t *testing.T) {
	redisURL, client := redisIntegrationClient(t)
	history, _ := setupRedisTestHistory(t)
	prefix := "chattyping_" + newWSEventID()
	a, _, _ := startRedisTestReplica(t, redisURL, prefix, history)
	_, b, urlB := startRedisTestReplica(t, redisURL, prefix, history)
	bob, _ := dialTestUser(t, urlB, fanoutBob)
	waitRedisTestSubscribers(t, client, b.userChannel(fanoutBob), 1)
	socket := &socketSession{userID: fanoutAlice, leaseID: newWSEventID()}
	apply := func(seq uint64, deadline time.Time) {
		t.Helper()
		a.typing.mu.Lock()
		socket.redisTyping = map[string]redisTypingLease{fanoutChat: {seq: seq, expiresAt: deadline}}
		a.typing.mu.Unlock()
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		if err := a.mutateRedisTyping(ctx, socket, fanoutChat, fanoutBob, seq, deadline); err != nil {
			t.Fatal(err)
		}
	}
	// A stop took effect before an older command arrived.
	if err := a.stopRedisTyping(t.Context(), socket, redisTypingStop{chat: fanoutChat, peer: fanoutBob, seq: 2}); err != nil {
		t.Fatal(err)
	}
	apply(1, time.Now().Add(typingTTL))
	assertRedisTestFence(t, a, fanoutBob, bob)
	apply(3, time.Now().Add(typingTTL))
	readWSTyping(t, bob, true)
}

func TestRedisTypingStopWithholdsPublicationAfterMembershipLoss(t *testing.T) {
	redisURL, client := redisIntegrationClient(t)
	var allowed atomic.Bool
	allowed.Store(true)
	history := startTestMembershipRPC(t, func(_ context.Context, req *historyv1.GetChatMembersRequest) (*historyv1.GetChatMembersResponse, error) {
		if !allowed.Load() || req.GetRequesterId() != fanoutAlice || req.GetChatId() != fanoutChat {
			return nil, status.Error(codes.PermissionDenied, "no membership")
		}
		return &historyv1.GetChatMembersResponse{UserIds: []string{fanoutAlice, fanoutBob}}, nil
	})
	prefix := "chattyping_" + newWSEventID()
	a, _, urlA := startRedisTestReplica(t, redisURL, prefix, history)
	_, b, urlB := startRedisTestReplica(t, redisURL, prefix, history)
	alice, _ := dialTestUser(t, urlA, fanoutAlice)
	bob, _ := dialTestUser(t, urlB, fanoutBob)
	waitRedisTestSubscribers(t, client, b.userChannel(fanoutBob), 1)
	writeTestTyping(t, alice, true)
	readWSTyping(t, bob, true)

	allowed.Store(false)
	writeTestTyping(t, alice, false)
	key := a.state.prefix + "typing:live:" + fanoutChat + ":" + fanoutAlice
	waitRedisTest(t, "the old tab signal removed", func() bool {
		count, err := client.Exists(t.Context(), key).Result()
		return err == nil && count == 0
	})
	assertRedisTestFence(t, a, fanoutBob, bob)
}

type redisPresenceSaveHistory struct {
	presenceTestHistory
	saved chan string
}

func (h redisPresenceSaveHistory) SaveMessage(ctx context.Context, req *historyv1.SaveMessageRequest) (*historyv1.SaveMessageResponse, error) {
	select {
	case h.saved <- req.GetClientMsgId():
		return &historyv1.SaveMessageResponse{MessageId: sendTestMessageID, Seq: 1, CreatedAt: timestamppb.Now()}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func TestRedisPresenceSlowOperationsKeepAckAndHeartbeat(t *testing.T) {
	for _, tc := range []struct {
		name   string
		script *redis.Script
	}{
		{name: "lease writer", script: writePresenceLeases},
		{name: "snapshot reader", script: readPresenceLeases},
	} {
		t.Run(tc.name, func(t *testing.T) {
			redisURL, admin := redisIntegrationClient(t)
			proxy := startRedisTestProxy(t, admin.Options().Addr)
			saved := make(chan string, 1)
			history := startTestHistoryRPC(t, redisPresenceSaveHistory{
				presenceTestHistory: presenceTestHistory{
					list: func(_ context.Context, id string) ([]string, error) { return testPresencePair(id), nil },
				},
				saved: saved,
			})
			timing := wsTiming{
				pingInterval: 160 * time.Millisecond, pongTimeout: 150 * time.Millisecond,
				writeTimeout: 300 * time.Millisecond, presenceRefresh: 80 * time.Millisecond,
			}
			ws, _, endpoint := startRedisTestReplicaWithTiming(t, proxy.redisURL(t, redisURL),
				"chatpresence_"+newWSEventID(), history, timing)
			if err := tc.script.Load(t.Context(), admin).Err(); err != nil {
				t.Fatal(err)
			}
			gate := proxy.holdCommand(t, "EVALSHA", tc.script.Hash())
			alice, _ := dialTestUser(t, endpoint, fanoutAlice)
			events := readPresenceFrames(t, alice)
			waitPresenceSignal(t, gate.started)
			start := time.Now()
			clientID, requestID := newWSEventID(), newWSEventID()
			sendTestMessage(t, alice, requestID, clientID, "message during Redis presence stall")
			select {
			case got := <-saved:
				if got != clientID {
					t.Fatalf("unexpected History SaveMessage client_msg_id %s", got)
				}
			case <-time.After(450 * time.Millisecond):
				t.Fatal("History SaveMessage waited for Redis")
			}
			select {
			case event := <-events:
				if event.Type != "message.ack" || event.ID != requestID {
					t.Fatalf("unexpected ACK: %+v", event)
				}
			case <-time.After(450 * time.Millisecond):
				t.Fatal("ACK waited for Redis presence")
			}
			previous := presenceLastSeen(ws, fanoutAlice)
			waitRedisTest(t, "matching Pong reaches Chat while Redis is held", func() bool {
				return presenceLastSeen(ws, fanoutAlice).After(previous)
			})
			if time.Since(start) >= redisOperationTimeout-timing.pingInterval/2 {
				t.Fatal("heartbeat and message must complete before the held Redis call could time out")
			}
			gate.unblock()
		})
	}
}

func TestRedisTypingRetryAfterPublicationDenied(t *testing.T) {
	redisURL, client := redisIntegrationClient(t)
	history, _ := setupRedisTestHistory(t)
	prefix, name, password := "chattyping_"+newWSEventID(), "chatstate-"+newWSEventID(), newWSEventID()
	channel := prefix + ":user:" + fanoutBob
	// Probes and state writes work. Only the actual recipient publication fails.
	if err := client.Do(t.Context(), "ACL", "SETUSER", name, "on", ">"+password,
		"+@all", "~"+prefix+":state:*", "&"+prefix+":health", "&"+prefix+":user:probe",
		"&"+prefix+":user:"+fanoutAlice).Err(); err != nil {
		t.Fatalf("configure isolated Redis test user: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = client.Do(ctx, "ACL", "DELUSER", name).Err()
	})
	raw, err := url.Parse(redisURL)
	if err != nil {
		t.Fatal("invalid test Redis URL")
	}
	raw.User = url.UserPassword(name, password)
	a, _, urlA := startRedisTestReplica(t, raw.String(), prefix, history)
	b, broker, urlB := startRedisTestReplica(t, redisURL, prefix, history)
	alice, _ := dialTestUser(t, urlA, fanoutAlice)
	bob, _ := dialTestUser(t, urlB, fanoutBob)
	waitRedisTestSubscribers(t, client, broker.userChannel(fanoutBob), 1)
	id := writeTestTyping(t, alice, true)
	expectRetryableTypingError(t, alice, id)
	key := a.state.prefix + "typing:live:" + fanoutChat + ":" + fanoutAlice
	rows, err := client.ZRangeWithScores(t.Context(), key, 0, -1).Result()
	if err != nil || len(rows) != 1 {
		t.Fatalf("expected a committed tab lease even though PUBLISH was denied: %v (%v)", rows, err)
	}
	before := time.UnixMilli(int64(rows[0].Score))
	assertRedisTestFence(t, b, fanoutBob, bob)
	if err := client.Do(t.Context(), "ACL", "SETUSER", name, "&"+channel).Err(); err != nil {
		t.Fatal(err)
	}
	timer := time.NewTimer(time.Until(before.Add(-typingTTL + typingMinGap + time.Millisecond)))
	defer timer.Stop()
	<-timer.C
	writeTestTyping(t, alice, true)
	if got := readWSTyping(t, bob, true); !got.After(before) {
		t.Fatalf("retry should publish the updated expiry, got %s after %s", got, before)
	}
}

func TestRedisPresenceHandoffWhileFirstLeaseIsHeld(t *testing.T) {
	redisURL, client := redisIntegrationClient(t)
	proxy := startRedisTestProxy(t, client.Options().Addr)
	history := startTestHistoryRPC(t, presenceTestHistory{
		list: func(_ context.Context, id string) ([]string, error) { return testPresencePair(id), nil },
	})
	timing := wsTiming{
		pingInterval: 500 * time.Millisecond, pongTimeout: 200 * time.Millisecond,
		writeTimeout: 300 * time.Millisecond, presenceRefresh: 65 * time.Millisecond,
	}
	prefix := "chatpresence_" + newWSEventID()
	a, _, urlA := startRedisTestReplicaWithTiming(t, redisURL, prefix, history, timing)
	b, _, urlB := startRedisTestReplicaWithTiming(t, proxy.redisURL(t, redisURL), prefix, history, timing)
	bobOld, _ := dialTestUser(t, urlA, fanoutBob)
	_ = readPresenceFrames(t, bobOld)
	alice, _ := dialTestUser(t, urlA, fanoutAlice)
	events := readPresenceFrames(t, alice)
	expectPresence(t, events, fanoutBob, "online")

	keys := a.state.presenceKeys()
	waitRedisTest(t, "negative snapshots become authoritative", func() bool {
		snapshots, err := a.redisPresenceViews(t.Context(), map[string]struct{}{fanoutCarol: {}})
		_, known := snapshots[fanoutCarol]
		return err == nil && known
	})
	if err := writePresenceLeases.Load(t.Context(), client).Err(); err != nil {
		t.Fatal(err)
	}
	gate := proxy.holdCommand(t, "EVALSHA", writePresenceLeases.Hash())
	bobNew, _ := dialTestUser(t, urlB, fanoutBob)
	_ = readPresenceFrames(t, bobNew)
	waitPresenceSignal(t, gate.started)

	if err := bobOld.Close(); err != nil {
		t.Fatal(err)
	}
	key := a.state.appendPresenceKeys(keys, fanoutBob)[2]
	waitRedisTest(t, "old lease removed while the new write is held", func() bool {
		n, err := client.ZCard(t.Context(), key).Result()
		return err == nil && n == 0
	})
	if views, err := a.redisPresenceViews(t.Context(), map[string]struct{}{fanoutBob: {}}); err != nil || len(views) != 0 {
		t.Fatalf("a reserved tab must leave presence unknown until confirmed, got %v (%v)", views, err)
	}
	for range 3 {
		expectPresenceSilence(t, events)
	}
	gate.unblock()

	// A fresh incoming observer must see the new tab after its normal lease
	// takes over. Closing that last tab must then publish real last activity.
	reconnected, _ := dialTestUser(t, urlA, fanoutAlice)
	fresh := readPresenceFrames(t, reconnected)
	expectPresence(t, fresh, fanoutBob, "online")
	last := presenceLastSeen(b, fanoutBob).Truncate(time.Millisecond)
	_ = bobNew.Close()
	waitForConnections(t, b, 0)
	seen, _ := expectPresence(t, fresh, fanoutBob, "offline")
	if last.IsZero() || seen.Before(last) {
		t.Fatalf("last_seen_at %s predates confirmed activity on the final tab %s", seen, last)
	}
}

func TestRedisTypingCancelsHeldTrueOnSocket(t *testing.T) {
	for _, action := range []string{"false", "disconnect"} {
		t.Run(action, func(t *testing.T) {
			redisURL, client := redisIntegrationClient(t)
			proxy := startRedisTestProxy(t, client.Options().Addr)
			checkingStop, releaseStop := make(chan struct{}), make(chan struct{})
			unblockStop := sync.OnceFunc(func() { close(releaseStop) })
			t.Cleanup(unblockStop)
			var calls atomic.Int32
			history := startTestMembershipRPC(t, func(ctx context.Context, _ *historyv1.GetChatMembersRequest) (*historyv1.GetChatMembersResponse, error) {
				if calls.Add(1) == 2 {
					close(checkingStop)
					select {
					case <-ctx.Done():
						return nil, ctx.Err()
					case <-releaseStop:
					}
				}
				return &historyv1.GetChatMembersResponse{UserIds: []string{fanoutAlice, fanoutBob}}, nil
			})
			prefix := "chattyping_" + newWSEventID()
			a, _, urlA := startRedisTestReplica(t, proxy.redisURL(t, redisURL), prefix, history)
			b, broker, urlB := startRedisTestReplica(t, redisURL, prefix, history)
			alice, _ := dialTestUser(t, urlA, fanoutAlice)
			bob, _ := dialTestUser(t, urlB, fanoutBob)
			waitForConnections(t, a, 1)
			var socketID string
			a.state.live.Range(func(key, _ any) bool {
				socketID = key.(*socketSession).leaseID
				return false
			})
			waitRedisTestSubscribers(t, client, broker.userChannel(fanoutBob), 1)
			if err := updateRedisTyping.Load(t.Context(), client).Err(); err != nil {
				t.Fatal(err)
			}
			gate := proxy.holdFirstCommand(t, "EVALSHA", updateRedisTyping.Hash())
			writeTestTyping(t, alice, true)
			waitPresenceSignal(t, gate.started)
			if action == "false" {
				writeTestTyping(t, alice, false)
				assertNextWSFrameIsInvalidJSON(t, alice) // The reader processed the preceding false.
			} else {
				_ = alice.Close()
				waitForConnections(t, a, 0)
			}

			key := a.state.prefix + "typing:live:" + fanoutChat + ":" + fanoutAlice + ":" + socketID
			canceled := false
			deadline := time.Now().Add(450 * time.Millisecond)
			for time.Now().Before(deadline) {
				sequence, err := client.Get(t.Context(), key).Result()
				if err == nil && sequence == "2" {
					canceled = true
					break
				}
				time.Sleep(5 * time.Millisecond)
			}
			gate.unblock()
			if !canceled {
				// The original implementation could publish true here despite
				// already observing false or losing the socket.
				frame := readRedisTestFrame(t, bob, time.Second)
				t.Fatalf("%s did not reach Redis ahead of held true; received %s %s", action, frame.Type, frame.Payload)
			}
			waitPresenceSignal(t, checkingStop)
			waitPresenceSignal(t, gate.forwarded)
			waitRedisTest(t, "held typing operation returned", func() bool { return len(a.state.typeSlots) == 0 })
			assertRedisTestFence(t, b, fanoutBob, bob)
			if len(a.state.stopSlots) != 1 {
				t.Fatal("cancel must fence the old true before waiting for History")
			}
			unblockStop()
		})
	}
}

func TestRedisPresenceAdmissionSaturationKeepsExistingAck(t *testing.T) {
	redisURL, client := redisIntegrationClient(t)
	proxy := startRedisTestProxy(t, client.Options().Addr)
	history, saved := setupRedisTestHistory(t)
	prefix := "chatpresence_" + newWSEventID()
	a, _, urlA := startRedisTestReplica(t, proxy.redisURL(t, redisURL), prefix, history)
	_, b, urlB := startRedisTestReplica(t, redisURL, prefix, history)
	alice, _ := dialTestUser(t, urlA, fanoutAlice)
	bob, _ := dialTestUser(t, urlB, fanoutBob)
	waitRedisTestSubscribers(t, client, b.userChannel(fanoutBob), 1)
	if err := reservePresenceUpgrade.Load(t.Context(), client).Err(); err != nil {
		t.Fatal(err)
	}
	gate := proxy.holdCommand(t, "EVALSHA", reservePresenceUpgrade.Hash())
	dialer := websocket.Dialer{HandshakeTimeout: 2 * time.Second}
	wsURL := "ws" + strings.TrimPrefix(urlA, "http") + "/ws"
	token := signTestUserToken(t, fanoutBob, time.Now().Add(time.Minute))
	dials := make(chan error, redisStateConcurrency)
	for range redisStateConcurrency {
		go func() {
			conn, resp, err := dialer.DialContext(t.Context(), wsURL, testWSHeaders(token))
			if err == nil {
				_ = conn.Close()
			} else if resp != nil {
				_ = resp.Body.Close()
			}
			dials <- err
		}()
	}
	waitRedisTest(t, "all upgrade reservations held before Redis", func() bool {
		return gate.reached.Load() == redisStateConcurrency && len(a.state.admitSlots) == redisStateConcurrency
	})
	conn, resp, err := dialer.DialContext(t.Context(), wsURL, testWSHeaders(token))
	if err == nil {
		_ = conn.Close()
		t.Fatal("an upgrade bypassed the full Redis admission lane")
	}
	if resp == nil {
		t.Fatal("missing HTTP 503 response")
	}
	defer func() { _ = resp.Body.Close() }()
	assertHandshakeError(t, resp, http.StatusServiceUnavailable, "service_unavailable", token)
	if code := redisTestHTTP(t, urlA+"/readyz"); code != http.StatusServiceUnavailable {
		t.Fatalf("readiness at admission capacity = %d", code)
	}
	if a.hub.size() != 1 {
		t.Fatal("a held reservation registered a WebSocket")
	}

	ack := sendRedisTestMessage(t, alice, newWSEventID(), 1, 500*time.Millisecond)
	assertRedisTestMessage(t, ack, bob)
	if saved.count() != 1 || len(a.state.admitSlots) != redisStateConcurrency {
		t.Fatal("SaveMessage, ACK and delivery must complete before the Redis admissions are released")
	}
	gate.unblock()
	for range redisStateConcurrency {
		if err := <-dials; err != nil {
			t.Fatalf("reserved upgrade did not recover: %v", err)
		}
	}
	waitForConnections(t, a, 1)
	waitRedisTest(t, "upgrade slots released", func() bool { return len(a.state.admitSlots) == 0 })
	waitRedisTest(t, "reservations removed after immediate socket closes", func() bool {
		n, err := client.ZCard(t.Context(), a.state.pendingPresenceKey(fanoutBob)).Result()
		return err == nil && n == 0
	})
}

func TestRedisPresenceInvalidUpgradeReleasesReservation(t *testing.T) {
	redisURL, client := redisIntegrationClient(t)
	proxy := startRedisTestProxy(t, client.Options().Addr)
	a, _, endpoint := startRedisTestReplica(t, proxy.redisURL(t, redisURL), "chatpresence_"+newWSEventID(), nil)
	if err := reservePresenceUpgrade.Load(t.Context(), client).Err(); err != nil {
		t.Fatal(err)
	}
	gate := proxy.holdFirstCommand(t, "EVALSHA", reservePresenceUpgrade.Hash())
	token := signTestUserToken(t, fanoutBob, time.Now().Add(time.Minute))
	request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, endpoint+"/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header = testWSHeaders(token)
	request.Header.Set("Upgrade", "websocket")
	request.Header.Set("Connection", "Upgrade")
	request.Header.Set("Sec-WebSocket-Version", "13")
	request.Header.Set("Sec-WebSocket-Key", "not-a-websocket-key")
	type result struct {
		response *http.Response
		err      error
	}
	results := make(chan result, 1)
	go func() {
		response, err := (&http.Client{Timeout: 2 * time.Second}).Do(request)
		results <- result{response, err}
	}()
	waitPresenceSignal(t, gate.started)
	gate.unblock()
	got := <-results
	if got.err != nil {
		t.Fatal(got.err)
	}
	defer func() { _ = got.response.Body.Close() }()
	assertHandshakeError(t, got.response, http.StatusBadRequest, "invalid_handshake", token)
	waitRedisTest(t, "failed upgrade released its Redis reservation", func() bool {
		n, err := client.ZCard(t.Context(), a.state.pendingPresenceKey(fanoutBob)).Result()
		return err == nil && n == 0
	})
	if a.hub.size() != 0 {
		t.Fatal("the invalid handshake registered a socket")
	}
}

func TestRedisPresenceReadinessWithDeniedAdmission(t *testing.T) {
	redisURL, admin := redisIntegrationClient(t)
	prefix, account, password := "chatpresence_"+newWSEventID(), "admission-"+newWSEventID(), newWSEventID()
	if err := admin.Do(t.Context(), "ACL", "SETUSER", account, "on", ">"+password,
		"+@connection", "+subscribe", "+unsubscribe", "+publish", "+eval", "+evalsha", "+time", "+get", "+set",
		"+zadd", "+zrem", "+zremrangebyscore", "+zrevrange", "+zcount", "+pexpireat",
		"~"+prefix+":state:*", "&"+prefix+":*").Err(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = admin.Do(ctx, "ACL", "DELUSER", account).Err()
	})
	restricted, err := url.Parse(redisURL)
	if err != nil {
		t.Fatal(err)
	}
	restricted.User = url.UserPassword(account, password)
	history, saved := setupRedisTestHistory(t)
	a, brokerA, urlA := startRedisTestReplica(t, restricted.String(), prefix, history)
	_, brokerB, urlB := startRedisTestReplica(t, redisURL, prefix, history)
	alice, _ := dialTestUser(t, urlA, fanoutAlice)
	bob, _ := dialTestUser(t, urlB, fanoutBob)
	waitRedisTestSubscribers(t, admin, brokerB.userChannel(fanoutBob), 1)

	if err := admin.Do(t.Context(), "ACL", "SETUSER", account, "-eval", "-evalsha").Err(); err != nil {
		t.Fatal(err)
	}
	dialer := websocket.Dialer{HandshakeTimeout: 2 * time.Second}
	token := signTestUserToken(t, fanoutBob, time.Now().Add(time.Minute))
	checkRejected := func() {
		t.Helper()
		conn, resp, err := dialer.DialContext(t.Context(), "ws"+strings.TrimPrefix(urlA, "http")+"/ws", testWSHeaders(token))
		if err == nil {
			_ = conn.Close()
			t.Fatal("upgrade accepted while Redis admission is denied")
		}
		if resp == nil {
			t.Fatal("missing upgrade response")
		}
		defer func() { _ = resp.Body.Close() }()
		assertHandshakeError(t, resp, http.StatusServiceUnavailable, "service_unavailable", token)
	}
	checkRejected()
	if code := redisTestHTTP(t, urlA+"/readyz"); code != http.StatusServiceUnavailable || !brokerA.Ready() {
		t.Fatalf("with working Pub/Sub and denied admission, /readyz=%d, broker ready=%t", code, brokerA.Ready())
	}
	if code := redisTestHTTP(t, urlA+"/healthz"); code != http.StatusOK {
		t.Fatalf("process liveness incorrectly changed: %d", code)
	}
	ack := sendRedisTestMessage(t, alice, newWSEventID(), 1, time.Second)
	assertRedisTestMessage(t, ack, bob)
	if saved.count() != 1 {
		t.Fatal("History did not save the existing connection's message")
	}
	if err := admin.Do(t.Context(), "ACL", "SETUSER", account, "+eval", "+evalsha").Err(); err != nil {
		t.Fatal(err)
	}
	waitRedisTest(t, "admission readiness restored", func() bool { return redisTestHTTP(t, urlA+"/readyz") == http.StatusOK })

	// Denying a subcommand must also fail the probe, even when EVAL itself works.
	if err := admin.Do(t.Context(), "ACL", "SETUSER", account, "-zadd").Err(); err != nil {
		t.Fatal(err)
	}
	waitRedisTest(t, "probe notices the missing state command without an upgrade attempt", func() bool {
		return redisTestHTTP(t, urlA+"/readyz") == http.StatusServiceUnavailable
	})
	checkRejected()
	if err := admin.Do(t.Context(), "ACL", "SETUSER", account, "+zadd").Err(); err != nil {
		t.Fatal(err)
	}
	waitRedisTest(t, "state command restored", func() bool { return redisTestHTTP(t, urlA+"/readyz") == http.StatusOK })

	// A good canary must not erase a rejection on the real actor's key.
	if err := admin.Do(t.Context(), "ACL", "SETUSER", account, "resetkeys",
		"~"+a.state.prefix+"presence:epoch", "~"+a.state.prefix+"presence:replicas",
		"~"+a.state.prefix+"presence:live:*", "~"+a.state.prefix+"presence:last:*",
		"~"+a.state.pendingPresenceKey("probe"), "~"+a.state.pendingPresenceKey(fanoutAlice),
	).Err(); err != nil {
		t.Fatal(err)
	}
	checkRejected()
	deadline := time.Now().Add(2 * redisProbeInterval)
	for time.Now().Before(deadline) {
		if code := redisTestHTTP(t, urlA+"/readyz"); code != http.StatusServiceUnavailable {
			t.Fatalf("a successful canary hid the denied actor's key: %d", code)
		}
		time.Sleep(40 * time.Millisecond)
	}
	if err := admin.Do(t.Context(), "ACL", "SETUSER", account, "~"+a.state.pendingPresenceKey(fanoutBob)).Err(); err != nil {
		t.Fatal(err)
	}
	waitRedisTest(t, "specific admission key restored", func() bool {
		return redisTestHTTP(t, urlA+"/readyz") == http.StatusOK && brokerA.Ready()
	})
	dialTestUser(t, urlA, fanoutBob)
}

func TestRedisTypingStopWithBothCommandsDelayed(t *testing.T) {
	for _, action := range []string{"false", "disconnect"} {
		t.Run(action, func(t *testing.T) {
			redisURL, client := redisIntegrationClient(t)
			proxy := startRedisTestProxy(t, client.Options().Addr)
			history, _ := setupRedisTestHistory(t)
			prefix := "chattyping_" + newWSEventID()
			a, _, urlA := startRedisTestReplica(t, proxy.redisURL(t, redisURL), prefix, history)
			b, broker, urlB := startRedisTestReplica(t, redisURL, prefix, history)
			alice, _ := dialTestUser(t, urlA, fanoutAlice)
			bob, _ := dialTestUser(t, urlB, fanoutBob)
			waitRedisTestSubscribers(t, client, broker.userChannel(fanoutBob), 1)

			waitForConnections(t, a, 1)
			var socket *socketSession
			a.state.live.Range(func(key, _ any) bool {
				socket = key.(*socketSession)
				return false
			})
			keys := a.state.typingKeys(socket, fanoutChat)
			for _, script := range []*redis.Script{prepareRedisTyping, fenceRedisTyping} {
				if err := script.Load(t.Context(), client).Err(); err != nil {
					t.Fatal(err)
				}
			}
			begin := proxy.holdFirstCommand(t, "EVALSHA", prepareRedisTyping.Hash())
			writeTestTyping(t, alice, true)
			waitPresenceSignal(t, begin.started)
			stop := proxy.holdFirstCommand(t, "EVALSHA", fenceRedisTyping.Hash())
			if action == "false" {
				writeTestTyping(t, alice, false)
				assertNextWSFrameIsInvalidJSON(t, alice)
			} else {
				_ = alice.Close()
				waitForConnections(t, a, 0)
			}
			waitPresenceSignal(t, stop.started)
			begin.unblock()
			waitPresenceSignal(t, begin.forwarded)
			waitRedisTest(t, "old preparation executed while cancellation is still held", func() bool {
				n, err := client.Exists(t.Context(), keys[3]).Result()
				return err == nil && n == 1
			})
			waitRedisTest(t, "origin worker returned without committing its preparation", func() bool {
				return len(a.state.typeSlots) == 0
			})
			if n, err := client.Exists(t.Context(), keys[0], keys[1]).Result(); err != nil || n != 0 {
				t.Fatalf("held cancellation or canceled preparation changed shared state: %d, %v", n, err)
			}
			assertRedisTestFence(t, b, fanoutBob, bob)
			stop.unblock()
		})
	}
}

func TestRedisPresenceTimestampCoversLastSeen(t *testing.T) {
	redisURL, client := redisIntegrationClient(t)
	history := startTestHistoryRPC(t, presenceTestHistory{
		list: func(_ context.Context, id string) ([]string, error) { return testPresencePair(id), nil },
	})
	timing := wsTiming{
		pingInterval: 60 * time.Millisecond, pongTimeout: 90 * time.Millisecond,
		writeTimeout: 200 * time.Millisecond, presenceRefresh: 65 * time.Millisecond,
	}
	prefix := "chatpresence_" + newWSEventID()
	a, _, endpoint := startRedisTestReplicaWithTiming(t, redisURL, prefix, history, timing)
	waitRedisTest(t, "a known offline Redis snapshot", func() bool {
		snapshots, err := a.redisPresenceViews(t.Context(), map[string]struct{}{fanoutBob: {}})
		_, known := snapshots[fanoutBob]
		return err == nil && known
	})
	last := time.Now().Add(5 * time.Second).Truncate(time.Millisecond)
	if err := client.Set(t.Context(), a.state.appendPresenceKeys(nil, fanoutBob)[1], last.UnixMilli(), time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	alice, _ := dialTestUser(t, endpoint, fanoutAlice)
	events := readPresenceFrames(t, alice)
	seen, offline := expectPresence(t, events, fanoutBob, "offline")
	if !seen.Equal(last) {
		t.Fatalf("last_seen_at = %s, want preserved Redis time %s", seen, last)
	}
	bob, _ := dialTestUser(t, endpoint, fanoutBob)
	_ = readPresenceFrames(t, bob)
	_, online := expectPresence(t, events, fanoutBob, "online")
	if !online.After(offline) {
		t.Fatalf("next status went backwards in time: online=%s, offline=%s", online, offline)
	}
}

func TestRedisTypingDelayedFinalPublication(t *testing.T) {
	for _, action := range []string{"false", "disconnect"} {
		for _, expired := range []bool{false, true} {
			name := action + "/within-budget"
			if expired {
				name = action + "/expired"
			}
			t.Run(name, func(t *testing.T) {
				redisURL, client := redisIntegrationClient(t)
				proxy := startRedisTestProxy(t, client.Options().Addr)
				history, _ := setupRedisTestHistory(t)
				prefix := "chattyping_" + newWSEventID()
				a, _, urlA := startRedisTestReplica(t, proxy.redisURL(t, redisURL), prefix, history)
				b, broker, urlB := startRedisTestReplica(t, redisURL, prefix, history)
				alice, _ := dialTestUser(t, urlA, fanoutAlice)
				bob, _ := dialTestUser(t, urlB, fanoutBob)
				waitRedisTestSubscribers(t, client, broker.userChannel(fanoutBob), 1)

				waitForConnections(t, a, 1)
				var socket *socketSession
				a.state.live.Range(func(key, _ any) bool {
					socket = key.(*socketSession)
					return false
				})
				keys := a.state.typingKeys(socket, fanoutChat)
				for _, script := range []*redis.Script{updateRedisTyping, fenceRedisTyping} {
					if err := script.Load(t.Context(), client).Err(); err != nil {
						t.Fatal(err)
					}
				}
				publication := proxy.holdFirstCommand(t, "EVALSHA", updateRedisTyping.Hash())
				writeTestTyping(t, alice, true)
				waitPresenceSignal(t, publication.started)
				finalEntered := time.Now()
				prepared, err := client.Get(t.Context(), keys[3]).Result()
				if err != nil {
					t.Fatalf("expected prepared signal before final publication: %v", err)
				}
				fields := strings.Split(prepared, ":")
				if len(fields) < 2 {
					t.Fatalf("cannot read expiry of test preparation: %q", prepared)
				}
				expires, err := strconv.ParseInt(fields[1], 10, 64)
				if err != nil {
					t.Fatal(err)
				}

				stop := proxy.holdFirstCommand(t, "EVALSHA", fenceRedisTyping.Hash())
				if action == "false" {
					writeTestTyping(t, alice, false)
					assertNextWSFrameIsInvalidJSON(t, alice)
				} else {
					_ = alice.Close()
					waitForConnections(t, a, 0)
				}
				waitPresenceSignal(t, stop.started)
				if n, err := client.Exists(t.Context(), keys[0], keys[1]).Result(); err != nil || n != 0 {
					t.Fatalf("Redis already received a blocked publication or cancellation: %d (%v)", n, err)
				}

				if expired {
					// Redis prepared the candidate before this timestamp. Hold
					// it longer than the publication budget, within typingTTL.
					time.Sleep(time.Until(finalEntered.Add(redisOperationTimeout + 30*time.Millisecond)))
				}
				publication.unblock()
				waitPresenceSignal(t, publication.forwarded)
				if !expired {
					if got := readWSTyping(t, bob, true); !got.Equal(time.UnixMilli(expires)) {
						t.Fatalf("delayed publication changed expiry: %s, want %s", got, time.UnixMilli(expires))
					}
					stop.unblock()
					readWSTyping(t, bob, false)
					assertRedisTestFence(t, b, fanoutBob, bob)
					return
				}

				waitRedisTest(t, "Redis actually evaluated the expired publication", func() bool {
					n, err := client.Exists(t.Context(), keys[3]).Result()
					if err != nil {
						return false
					}
					active, err := client.ZCard(t.Context(), keys[0]).Result()
					return err == nil && (n == 0 || active != 0)
				})
				assertRedisTestFence(t, b, fanoutBob, bob)
				if n, err := client.Exists(t.Context(), keys[0], keys[1]).Result(); err != nil || n != 0 {
					t.Fatalf("expired final publication changed the shared lease: %d (%v)", n, err)
				}
				stop.unblock()
			})
		}
	}
}

func TestRedisTypingLateFinalDoesNotConsumeNewPreparation(t *testing.T) {
	redisURL, client := redisIntegrationClient(t)
	proxy := startRedisTestProxy(t, client.Options().Addr)
	history, _ := setupRedisTestHistory(t)
	prefix := "chattyping_" + newWSEventID()
	a, _, urlA := startRedisTestReplica(t, proxy.redisURL(t, redisURL), prefix, history)
	b, broker, urlB := startRedisTestReplica(t, redisURL, prefix, history)
	alice, _ := dialTestUser(t, urlA, fanoutAlice)
	bob, _ := dialTestUser(t, urlB, fanoutBob)
	waitRedisTestSubscribers(t, client, broker.userChannel(fanoutBob), 1)
	if err := updateRedisTyping.Load(t.Context(), client).Err(); err != nil {
		t.Fatal(err)
	}

	old := proxy.holdFirstCommand(t, "EVALSHA", updateRedisTyping.Hash())
	first := writeTestTyping(t, alice, true)
	waitPresenceSignal(t, old.started)
	nextAt := time.Now().Add(typingMinGap)
	expectRetryableTypingError(t, alice, first)
	time.Sleep(time.Until(nextAt))
	current := proxy.holdFirstCommand(t, "EVALSHA", updateRedisTyping.Hash())
	writeTestTyping(t, alice, true)
	waitPresenceSignal(t, current.started)

	old.unblock()
	waitPresenceSignal(t, old.forwarded)
	assertRedisTestFence(t, b, fanoutBob, bob)
	current.unblock()
	readWSTyping(t, bob, true)
	writeTestTyping(t, alice, false)
	readWSTyping(t, bob, false)
	waitRedisTest(t, "Redis typing workers released their slots", func() bool {
		return len(a.state.typeSlots) == 0 && len(a.state.stopSlots) == 0
	})
}

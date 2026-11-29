package main

import (
	"context"
	"encoding/json"
	"net/url"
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
	redisURL, client := redisIntegrationClient(t)
	proxy := startRedisTestProxy(t, client.Options().Addr)
	history, saved := setupRedisTestHistory(t)
	prefix := "chattyping_" + newWSEventID()
	a, _, urlA := startRedisTestReplica(t, proxy.redisURL(t, redisURL), prefix, history)
	_, b, urlB := startRedisTestReplica(t, redisURL, prefix, history)
	bob, _ := dialTestUser(t, urlB, fanoutBob)
	waitRedisTestSubscribers(t, client, b.userChannel(fanoutBob), 1)
	if err := updateRedisTyping.Load(t.Context(), client).Err(); err != nil {
		t.Fatal(err)
	}
	gate := proxy.holdCommand(t, "EVALSHA", updateRedisTyping.Hash())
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
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		if err := a.mutateRedisTyping(ctx, socket, fanoutChat, fanoutBob, seq, deadline); err != nil {
			t.Fatal(err)
		}
	}
	apply(2, time.Time{}) // A stop took effect before an older command arrived.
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

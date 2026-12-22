//go:build linux

package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/internal/frameguard"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

type test308MutationAuthority struct {
	historyv1.UnimplementedMessageEventServiceServer
	commandID, messageID, token string
	committed                   atomic.Bool
	lookedUpAlice, lookedUpBob  atomic.Int64
}

func (s *test308MutationAuthority) RegisterFrameOwner(ctx context.Context, _ *historyv1.RegisterFrameOwnerRequest) (*historyv1.RegisterFrameOwnerResponse, error) {
	md, _ := metadata.FromIncomingContext(ctx)
	if a, b := md.Get(frameguard.ServiceHeader), md.Get(frameguard.OwnerHeader); len(a) != 1 || a[0] != s.token || len(b) != 1 || !frameguard.ValidServiceToken(b[0]) {
		return nil, status.Error(codes.Unauthenticated, "test credential")
	}
	return &historyv1.RegisterFrameOwnerResponse{}, nil
}

func (s *test308MutationAuthority) CheckFrameOwner(ctx context.Context, _ *historyv1.CheckFrameOwnerRequest) (*historyv1.CheckFrameOwnerResponse, error) {
	_, err := s.RegisterFrameOwner(ctx, nil)
	if err != nil {
		return nil, err
	}
	return &historyv1.CheckFrameOwnerResponse{}, nil
}

func (s *test308MutationAuthority) event() *historyv1.MessageEvent {
	return &historyv1.MessageEvent{ChatId: fanoutChat, MessageId: s.messageID, MessageSeq: 1, Seq: 2, Kind: historyv1.MessageEventKind_MESSAGE_EVENT_KIND_HIDDEN}
}

func (s *test308MutationAuthority) MutateMessage(_ context.Context, r *historyv1.MutateMessageRequest) (*historyv1.MutateMessageResponse, error) {
	if r.GetActorId() != fanoutAlice || r.GetChatId() != fanoutChat || r.GetMessageId() != s.messageID || r.GetCommandId() != s.commandID || r.GetHide() == nil {
		return nil, status.Error(codes.PermissionDenied, "fixture denies")
	}
	return &historyv1.MutateMessageResponse{Event: s.event(), Duplicate: s.committed.Swap(true)}, nil
}

func (s *test308MutationAuthority) AcquireMessageFrame(_ context.Context, r *historyv1.AcquireMessageFrameRequest) (*historyv1.AcquireMessageFrameResponse, error) {
	ref := r.GetReference()
	if ref.GetRequesterId() == fanoutBob {
		s.lookedUpBob.Add(1)
	}
	if ref.GetRequesterId() == fanoutAlice {
		s.lookedUpAlice.Add(1)
	}
	if !s.committed.Load() || ref.GetRequesterId() != fanoutAlice || ref.GetChatId() != fanoutChat || ref.GetSeq() != 2 {
		return nil, status.Error(codes.NotFound, "fixture projection denies")
	}
	return &historyv1.AcquireMessageFrameResponse{Projection: &historyv1.GetMessageEventResponse{Event: s.event()}}, nil
}

func (*test308MutationAuthority) CloseMessageFrame(context.Context, *historyv1.CloseMessageFrameRequest) (*historyv1.CloseMessageFrameResponse, error) {
	return &historyv1.CloseMessageFrameResponse{}, nil
}

// Real Redis, two actual Chat HTTP/WS servers and a TLS-terminating reverse
// proxy. Only the future #309–#311 mutation handler is a fixture here. The
// independently tested History authority covers PostgreSQL projection/gating.
func TestGuardedMessageHiddenAcrossRedisReplicas(t *testing.T) {
	redisURL, redis := redisIntegrationClient(t)
	prefix := "chat308-" + newWSEventID()
	history, _ := setupRedisTestHistory(t)
	dir, install := guardedFixtureRoot(t)
	token := strings.Repeat("07", 32)
	frameConfig := frameguard.Config{Directory: dir, Installation: install, Token: token}
	mockWrites := &test308MutationAuthority{commandID: newWSEventID(), messageID: newWSEventID(), token: token}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	rpc := grpc.NewServer()
	historyv1.RegisterMessageEventServiceServer(rpc, mockWrites)
	go func() { _ = rpc.Serve(listener) }()
	t.Cleanup(rpc.Stop)
	cc, err := grpc.NewClient(listener.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cc.Close() })
	createReplica := func() (*wsEndpoint, *redisBroker, string, *httptest.Server) {
		t.Helper()
		cfg := testConfig(t)
		var ready atomic.Bool
		ready.Store(true)
		logger := newLogger(io.Discard, "chat", cfg.LogLevel)
		ws := newWSEndpoint(cfg, &ready, defaultWSTiming(), history, nil, logger)
		frameClient, err := openFrameClient(t.Context(), frameConfig, historyv1.NewMessageEventServiceClient(cc))
		if err != nil {
			t.Fatal(err)
		}
		ws.frames = frameClient
		broker, err := newRedisBroker(redisBrokerConfig{URL: redisURL, Prefix: prefix}, ws.hub, logger)
		if err != nil {
			t.Fatal(err)
		}
		ws.setRedisBroker(broker)
		server := httptest.NewUnstartedServer(newServiceHandler(logger, ws))
		server.Listener = wireListener{server.Listener}
		server.Start()
		backend, err := url.Parse(server.URL)
		if err != nil {
			t.Fatal(err)
		}
		ingress := httptest.NewTLSServer(httputil.NewSingleHostReverseProxy(backend))
		t.Cleanup(func() {
			ws.stopAccepting()
			ws.hub.forceClose()
			ingress.Close()
			server.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			if err := ws.wait(ctx); err != nil {
				t.Error(err)
			}
			frameClient.Close()
			if err := broker.Close(); err != nil {
				t.Error(err)
			}
		})
		waitRedisTest(t, "frame replica", func() bool { return redisTestHTTP(t, server.URL+"/readyz") == 200 })
		return ws, broker, server.URL, ingress
	}
	wsA, brokerA, urlA, _ := createReplica()
	wsB, _, urlB, ingressB := createReplica()
	alice, _ := dialTestUser(t, urlA, fanoutAlice)
	t.Cleanup(func() { _ = alice.Close() })
	dial := websocket.Dialer{HandshakeTimeout: time.Second, TLSClientConfig: ingressB.Client().Transport.(*http.Transport).TLSClientConfig}
	headers := testWSHeaders(signTestUserToken(t, fanoutAlice, time.Now().Add(time.Minute)))
	remote, _, err := dial.DialContext(t.Context(), "wss"+strings.TrimPrefix(ingressB.URL, "https")+"/ws", headers)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = remote.Close() })
	bob, _ := dialTestUser(t, urlB, fanoutBob)
	t.Cleanup(func() { _ = bob.Close() })
	waitForConnections(t, wsA, 1)
	waitForConnections(t, wsB, 2)
	waitRedisTestSubscribers(t, redis, brokerA.userChannel(fanoutAlice), 2)
	waitRedisTestSubscribers(t, redis, brokerA.userChannel(fanoutBob), 1)
	// Keep independent observers on actual Redis channels. Checking only Bob's
	// UI would miss a private signal sent to him but filtered by History.
	watch := redis.Subscribe(t.Context(), brokerA.userChannel(fanoutAlice), brokerA.userChannel(fanoutBob))
	defer func() { _ = watch.Close() }()
	for range 2 {
		if _, err := watch.Receive(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	sendHide := func(conn *websocket.Conn) string {
		t.Helper()
		id := newWSEventID()
		if err := conn.WriteJSON(newWSEnvelope(wsMutationHide, id, map[string]string{
			"chat_id": fanoutChat, "message_id": mockWrites.messageID, "command_id": mockWrites.commandID,
		})); err != nil {
			t.Fatal(err)
		}
		return id
	}
	sendHide(bob)
	reply := readRedisTestFrame(t, bob, time.Second)
	if reply.Type != "error" || !strings.Contains(string(reply.Payload), "forbidden") {
		t.Fatal(reply)
	}
	id := sendHide(alice)
	var out wsMutationAckPayload
	if got := readTestEvent(t, alice, wsMutationAck, &out); got != id || out.Seq != 2 || out.CommandID != mockWrites.commandID || out.Type != "message.hidden" {
		t.Fatal(got, out)
	}
	for _, conn := range []*websocket.Conn{alice, remote} {
		f := readRedisTestFrame(t, conn, time.Second)
		var got map[string]any
		if e := json.Unmarshal(f.Payload, &got); e != nil || len(got) != 4 || f.Type != "message.hidden" || got["message_id"] != mockWrites.messageID || got["seq"] != float64(2) {
			t.Fatal(f, e)
		}
	}
	eventCtx, cancel := context.WithTimeout(t.Context(), time.Second)
	evt, err := watch.ReceiveMessage(eventCtx)
	cancel()
	if err != nil {
		t.Fatal(err)
	}
	ref, ok := parseFrameNotice([]byte(evt.Payload))
	if !ok || ref.Seq != 2 || evt.Channel != brokerA.userChannel(fanoutAlice) {
		t.Fatal(evt)
	}
	if id := sendHide(alice); readTestEvent(t, alice, wsMutationAck, &out) != id || out.Seq != 2 {
		t.Fatal(out)
	}
	// Inject an old valid body message; guarded mixed rollout must not leak it.
	legacy, err := json.Marshal(newWSEnvelope("message.new", newWSEventID(), wsNewPayload{
		wsAckPayload: wsAckPayload{ChatID: fanoutChat, ClientMsgID: sendTestClientID, MessageID: newWSEventID(), Seq: 1, CreatedAt: time.Now().UTC()},
		SenderID:     fanoutAlice, Body: "must not be delivered",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if valid, expired := inspectRedisEvent(legacy, time.Now()); !valid || expired {
		t.Fatal("negative control must be a valid legacy publication")
	}
	if err := brokerA.Publish(t.Context(), []string{fanoutAlice, fanoutBob}, legacy); err != nil {
		t.Fatal(err)
	}
	assertRedisTestFence(t, wsA, fanoutAlice, alice, remote)
	assertRedisTestFence(t, wsA, fanoutBob, bob)
	if a, b := mockWrites.lookedUpAlice.Load(), mockWrites.lookedUpBob.Load(); a != 2 || b != 0 {
		t.Fatal("wrong gRPC projection targets", a, b)
	}
}

func TestFrameStartupDiscardsDefinitiveLegacyRejections(t *testing.T) {
	dir, install := guardedFixtureRoot(t)
	token := strings.Repeat("07", 32)
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	legacy := grpc.NewServer() // real transport, no MessageEventService
	defer legacy.Stop()
	go func() { _ = legacy.Serve(l) }()
	cc, err := grpc.NewClient(l.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cc.Close() }()
	rpc := historyv1.NewMessageEventServiceClient(cc)
	cfg := frameguard.Config{Directory: dir, Installation: install, Token: token}
	for range 5 {
		if f, e := openFrameClient(t.Context(), cfg, rpc); f != nil || e == nil || !strings.Contains(e.Error(), "registration not supported") {
			t.Fatal(f, e)
		}
	}
	assertOnlyAnchor := func() {
		t.Helper()
		files, e := os.ReadDir(dir)
		if e != nil || len(files) != 1 || files[0].Name() != frameguard.AnchorName {
			t.Fatalf("definitively rejected startups left files: %v, %v", files, e)
		}
	}
	assertOnlyAnchor()

	// Exercise cancellation after the provisional witness has been created,
	// but before invoking the RPC. A nil stub must never be reached.
	root, err := frameguard.Open(dir, install)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = root.Close() }()
	id := newWSEventID()
	owner, err := root.Create(id)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = owner.Close() }()
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	f := &frameClient{root: root, owner: owner, ownerID: id}
	if err := f.register(cancelled); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	assertOnlyAnchor()
}

func guardedFixtureRoot(t *testing.T) (string, string) {
	t.Helper()
	dir, install := t.TempDir(), newWSEventID()
	if err := os.WriteFile(filepath.Join(dir, frameguard.AnchorName), []byte(install+"\n"), 0400); err != nil {
		t.Fatal(err)
	}
	root, err := frameguard.Open(dir, install)
	if err == frameguard.ErrUnsupported {
		t.Skip("guarded integration requires a local ext4/XFS temporary directory")
	}
	if err != nil {
		t.Fatal(err)
	}
	if err := root.Close(); err != nil {
		t.Fatal(err)
	}
	return dir, install
}

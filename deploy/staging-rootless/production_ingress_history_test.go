package staging

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// Reuse the release regression's real Auth, History, PostgreSQL and Redis,
// but give the pinned production ingress its own DNS network and two Chat peers.
func TestProductionIngressRetriesChatWithoutHistory(t *testing.T) {
	project, origin := os.Getenv("STAGING_CHAT_E2E_PROJECT"), os.Getenv("STAGING_CHAT_E2E_ORIGIN")
	if origin == "" {
		t.Skip("run deploy/test-staging-release.py for the isolated release project")
	}
	if !regexp.MustCompile("^messenger36-stage-test[0-9a-f]{8}$").MatchString(project) {
		t.Fatal("expected an isolated release project")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	find := func(service string) string {
		t.Helper()
		names := strings.Fields(stagingDocker(t, ctx, "ps", "--filter", "label=com.docker.compose.project="+project,
			"--filter", "label=com.docker.compose.service="+service, "--format", "{{.Names}}"))
		if len(names) == 0 {
			t.Fatalf("no %s container in isolated project", service)
		}
		return names[0]
	}
	auth, history, healthy := find("auth"), find("history"), find("chat")
	redisNetwork := project + "_chat-redis"
	network := project + "-prod-ws"
	edge, degraded, privateTLS := network+"-ingress", network+"-degraded", network+"-private-tls"
	prodDir, err := filepath.Abs("../production")
	if err != nil {
		t.Fatal(err)
	}
	snippets := filepath.Join(filepath.Dir(prodDir), "nginx", "snippets")
	compose, err := os.ReadFile(filepath.Join(prodDir, "compose.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	match := regexp.MustCompile("(?m)^    image: (nginx:alpine@sha256:[a-f0-9]{64})$").FindSubmatch(compose)
	if len(match) != 2 {
		t.Fatal("pin the production Nginx image by digest")
	}
	stagingDocker(t, ctx, "network", "create", network)
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 20*time.Second)
		defer stop()
		docker := func(args ...string) { _ = exec.CommandContext(cleanup, "docker", args...).Run() }
		if t.Failed() {
			if data, err := exec.CommandContext(cleanup, "docker", "logs", "--tail", "20", edge).CombinedOutput(); err == nil {
				t.Logf("isolated production ingress:\n%s", data)
			}
		}
		docker("rm", "-f", privateTLS, edge, degraded)
		for _, name := range []string{healthy, auth, history} {
			docker("network", "disconnect", network, name)
		}
		docker("network", "rm", network)
	})
	for alias, name := range map[string]string{"auth": auth, "history": history, "chat": healthy} {
		stagingDocker(t, ctx, "network", "connect", "--alias", alias, network, name)
	}
	image := stagingDocker(t, ctx, "inspect", "--format", "{{.Image}}", healthy)
	stagingDocker(t, ctx, "run", "-d", "--name", edge, "--network", network, "--network-alias", "ingress",
		"--mount", "type=bind,src="+filepath.Join(prodDir, "nginx.conf")+",dst=/etc/nginx/nginx.conf,readonly",
		"--mount", "type=bind,src="+snippets+",dst=/etc/nginx/messenger/snippets,readonly", string(match[1]))
	// Exercise the exact localhost-only TLS bridge documented for the guarded
	// cutover. It does not depend on the fixture/public edge accepting traffic.
	cert := os.Getenv("SSL_CERT_FILE")
	if !filepath.IsAbs(cert) {
		t.Fatal("isolated release fixture must supply an absolute CA file")
	}
	key := filepath.Join(filepath.Dir(cert), "key.pem")
	stagingDocker(t, ctx, "run", "-d", "--name", privateTLS, "--network", network, "-p", "127.0.0.1::8443",
		"--mount", "type=bind,src="+filepath.Join(prodDir, "message-frame-probe-nginx.conf")+",dst=/etc/nginx/nginx.conf,readonly",
		"--mount", "type=bind,src="+cert+",dst=/probe/cert.pem,readonly",
		"--mount", "type=bind,src="+key+",dst=/probe/key.pem,readonly", string(match[1]))
	address := stagingDocker(t, ctx, "port", privateTLS, "8443")
	if host, _, err := net.SplitHostPort(address); err != nil || host != "127.0.0.1" {
		t.Fatalf("private probe not bound to IPv4 loopback: %q", address)
	}
	client := &http.Client{Timeout: 4 * time.Second}
	waitStagingCondition(t, 6*time.Second, "production Nginx available", func() bool {
		resp, err := client.Get("https://" + address + "/")
		if err != nil {
			return false
		}
		_ = resp.Body.Close()
		return resp.StatusCode == http.StatusNotFound
	})
	api := func(method, path, token string, want int, data, dest any) {
		t.Helper()
		payload, err := json.Marshal(data)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequestWithContext(ctx, method, "https://"+address+path, bytes.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = res.Body.Close() }()
		if res.StatusCode != want {
			t.Fatalf("%s %s returned %d, want %d", method, path, res.StatusCode, want)
		}
		if err := json.NewDecoder(res.Body).Decode(dest); err != nil {
			t.Fatal(err)
		}
	}
	users := make([]acceptanceUser, 2)
	for i := range users {
		credentials := map[string]string{"username": "prod_" + strings.ToLower(rand.Text()[:10]), "password": rand.Text()}
		api("POST", "/auth/register", "", http.StatusCreated, credentials, &users[i])
		api("POST", "/auth/login", "", http.StatusOK, credentials, &users[i])
	}
	var chat struct{ ID string }
	api("POST", "/chats/personal", users[0].Token, http.StatusCreated, map[string]string{"user_id": users[1].ID}, &chat)
	dial := func(token string) (*websocket.Conn, string) {
		t.Helper()
		dialer := websocket.Dialer{HandshakeTimeout: 5 * time.Second,
			Subprotocols: []string{"messenger.v1", "bearer." + token}}
		conn, resp, err := dialer.DialContext(ctx, "wss://"+address+"/ws", http.Header{"Origin": {origin}})
		if err != nil {
			if resp != nil {
				_ = resp.Body.Close()
				t.Fatalf("production Nginx returned %d instead of 101", resp.StatusCode)
			}
			t.Fatalf("production WebSocket upgrade: %v", err)
		}
		if id := resp.Header.Get("X-Request-ID"); id != "" {
			return conn, id
		}
		_ = conn.Close()
		t.Fatal("WebSocket 101 omitted request ID")
		return nil, ""
	}
	// Keep a connection open on the healthy peer so least_conn prefers the
	// degraded peer as its first choice once Docker DNS exposes both.
	held, _ := dial(users[1].Token)
	defer func() { _ = held.Close() }()
	if os.Getenv("STAGING_CHAT_E2E_JWT_SECRET") == "" {
		t.Fatal("isolated fixture needs the JWT signing key")
	}
	command := exec.CommandContext(ctx, "docker", "run", "-d", "--name", degraded, "--network", redisNetwork,
		"-e", "JWT_SECRET", "-e", "CHAT_BROKER=redis", "-e", "REDIS_URL=redis://redis:6379/0",
		"-e", "HISTORY_GRPC_ADDR=127.0.0.1:9090", "-e", "WS_ALLOWED_ORIGINS="+origin, image)
	command.Env = append(os.Environ(), "JWT_SECRET="+os.Getenv("STAGING_CHAT_E2E_JWT_SECRET"))
	if _, err := command.CombinedOutput(); err != nil {
		t.Fatalf("start the isolated degraded Chat: %v", err)
	}
	stagingDocker(t, ctx, "network", "connect", "--alias", "chat", network, degraded)
	peerAddress := func(name string) string {
		return stagingDocker(t, ctx, "inspect", "--format", fmt.Sprintf("{{(index .NetworkSettings.Networks %q).IPAddress}}", network), name) + ":8080"
	}
	goodPeer, badPeer := peerAddress(healthy), peerAddress(degraded)
	waitStagingCondition(t, 8*time.Second, "degraded Chat is running and Redis is ready", func() bool {
		metrics, err := exec.CommandContext(ctx, "docker", "exec", edge, "wget", "-qO-", "-T", "2",
			"http://"+badPeer+"/metrics").Output()
		return err == nil && strings.Contains(string(metrics), "\nchat_redis_broker_ready 1\n")
	})
	stagingDocker(t, ctx, "exec", edge, "wget", "-qO", "/dev/null", "http://"+badPeer+"/healthz")
	probe, _ := exec.CommandContext(ctx, "docker", "exec", edge, "wget", "-S", "-O", "/dev/null",
		"http://"+badPeer+"/readyz").CombinedOutput()
	if !strings.Contains(string(probe), "503 Service Unavailable") {
		t.Fatalf("expected the running peer to reject readiness, got %s", probe)
	}

	for attempt := 1; attempt <= 8; attempt++ {
		messageID := fmt.Sprintf("10000000-0000-4000-8000-%012d", attempt)
		body := fmt.Sprintf("History failover check %d", attempt)
		reply, requestID := dial(users[0].Token)
		func() {
			defer func() { _ = reply.Close() }()
			deadline := time.Now().Add(4 * time.Second)
			_ = reply.SetReadDeadline(deadline)
			_ = reply.SetWriteDeadline(deadline)
			if err := reply.WriteJSON(map[string]any{
				"type": "message.send", "id": fmt.Sprintf("20000000-0000-4000-8000-%012d", attempt),
				"ts":      time.Now().UTC().Format(time.RFC3339Nano),
				"payload": map[string]string{"chat_id": chat.ID, "client_msg_id": messageID, "body": body},
			}); err != nil {
				t.Fatal(err)
			}
			for {
				var event acceptanceEvent
				if err := reply.ReadJSON(&event); err != nil {
					t.Fatalf("no ACK after upgrade: %v", err)
				}
				if event.Type == "message.ack" && event.Payload.ClientID == messageID {
					if event.Payload.MessageID == "" || event.Payload.Seq <= 0 {
						t.Fatal("message.ack lacks a saved message ID or sequence")
					}
					break
				}
			}
		}()
		prefix := "chat_ws id=" + requestID + " status=101 "
		want := fmt.Sprintf("%supstream_status=\"503, 101\" upstream=\"%s, %s\"", prefix, badPeer, goodPeer)
		var logs string
		waitStagingCondition(t, 3*time.Second, "Nginx logged the completed upgrade", func() bool {
			logs = stagingDocker(t, ctx, "logs", edge)
			return strings.Contains(logs, prefix)
		})
		if strings.Contains(logs, want) {
			var page struct{ Messages []acceptanceMessage }
			api("GET", "/chats/"+chat.ID+"/messages", users[1].Token, http.StatusOK, nil, &page)
			for _, message := range page.Messages {
				if message.Body == body {
					t.Log("private loopback TLS bridge and pinned production ingress: WSS retried 503 -> 101, ACK and persisted History confirmed")
					return
				}
			}
			t.Fatal("ACKed message not persisted to History")
		}
		time.Sleep(450 * time.Millisecond)
	}
	t.Fatal("no authenticated upgrade showed the degraded peer returning 503 and the healthy peer returning 101")
}

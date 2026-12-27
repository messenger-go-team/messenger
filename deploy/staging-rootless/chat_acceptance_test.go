package staging

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type acceptanceUser struct {
	ID    string `json:"id"`
	Token string `json:"access_token"`
}

type acceptanceMessage struct {
	ID        string `json:"id"`
	MessageID string `json:"message_id"`
	ClientID  string `json:"client_msg_id"`
	Seq       int64  `json:"seq"`
	Body      string `json:"body"`
}

type acceptanceEvent struct {
	Type    string            `json:"type"`
	Payload acceptanceMessage `json:"payload"`
}

type acceptanceSocket struct {
	conn      *websocket.Conn
	requestID string
	events    chan acceptanceEvent
	closed    chan error
}

func TestChatReplicasThroughStagingIngress(t *testing.T) {
	origin := os.Getenv("STAGING_CHAT_E2E_ORIGIN")
	if origin == "" {
		t.Skip("run deploy/test-staging-release.py for the isolated staging setup")
	}
	project := os.Getenv("STAGING_CHAT_E2E_PROJECT")
	if !regexp.MustCompile("^messenger36-stage-test[0-9a-f]{8}$").MatchString(project) {
		t.Fatal("expected an isolated Compose project created by test-staging-release.py")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	edge := project + "-inner"
	if got := stagingDocker(t, ctx, "inspect", "--format",
		`{{index .Config.Labels "com.docker.compose.project"}}`, edge); got != project {
		t.Fatalf("container %s belongs to %q, expected %q", edge, got, project)
	}
	t.Cleanup(func() {
		if t.Failed() {
			logCtx, stop := context.WithTimeout(context.Background(), 5*time.Second)
			defer stop()
			if result, err := exec.CommandContext(logCtx, "docker", "logs", "--tail", "30", edge).CombinedOutput(); err == nil {
				t.Logf("isolated Nginx log:\n%s", result)
			}
		}
	})
	findContainers := func(service string, count int) []string {
		t.Helper()
		names := strings.Fields(stagingDocker(t, ctx, "ps", "--filter", "label=com.docker.compose.project="+project,
			"--filter", "label=com.docker.compose.service="+service, "--format", "{{.Names}}"))
		if len(names) != count {
			t.Fatalf("expected %d %s containers, got %v", count, service, names)
		}
		return names
	}
	replicas := findContainers("chat", 2)
	redis := findContainers("redis", 1)[0]
	postgres := findContainers("postgres", 1)[0]
	network := project + "_default"
	backendAddress := func(name string) string {
		template := fmt.Sprintf(`{{(index .NetworkSettings.Networks %q).IPAddress}}`, network)
		return stagingDocker(t, ctx, "inspect", "--format", template, name) + ":8080"
	}
	upstreams := []string{backendAddress(replicas[0]), backendAddress(replicas[1])}

	client := &http.Client{Timeout: 5 * time.Second}
	api := func(method, path, token string, status int, body, dest any) {
		t.Helper()
		content, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequestWithContext(ctx, method, origin+path, bytes.NewReader(content))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s %s failed: %v", method, path, err)
		}
		defer func() { _ = res.Body.Close() }()
		if res.StatusCode != status {
			t.Fatalf("%s %s returned %d, expected %d", method, path, res.StatusCode, status)
		}
		if err := json.NewDecoder(res.Body).Decode(dest); err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
	}

	users := make([]acceptanceUser, 2)
	for index := range users {
		name := "e2e_" + strings.ToLower(rand.Text()[:10])
		credentials := map[string]string{"username": name, "password": rand.Text()}
		api("POST", "/auth/register", "", http.StatusCreated, credentials, &users[index])
		api("POST", "/auth/login", "", http.StatusOK, credentials, &users[index])
		if users[index].ID == "" || users[index].Token == "" {
			t.Fatal("test account has no ID or access token")
		}
	}
	var chat struct {
		ID string `json:"id"`
	}
	api("POST", "/chats/personal", users[0].Token, http.StatusCreated,
		map[string]string{"user_id": users[1].ID}, &chat)
	a := connectStagingSocket(t, ctx, origin, users[0].Token)
	b := connectStagingSocket(t, ctx, origin, users[1].Token)
	for _, backend := range upstreams {
		waitStagingCondition(t, 8*time.Second, backend+" has one WSS client", func() bool {
			metrics := stagingDocker(t, ctx, "exec", edge, "wget", "-T", "2", "-qO-", "http://"+backend+"/metrics")
			return strings.Contains(metrics, "\nchat_active_websocket_connections 1\n")
		})
	}
	command := 0
	send := func(ws *acceptanceSocket, body string) acceptanceMessage {
		t.Helper()
		command++
		clientID := fmt.Sprintf("10000000-0000-4000-8000-%012d", command)
		envelopeID := fmt.Sprintf("20000000-0000-4000-8000-%012d", command)
		if err := ws.conn.WriteJSON(map[string]any{
			"type": "message.send", "id": envelopeID, "ts": time.Now().UTC().Format(time.RFC3339Nano),
			"payload": map[string]string{"chat_id": chat.ID, "client_msg_id": clientID, "body": body},
		}); err != nil {
			t.Fatal(err)
		}
		ack := ws.wait(t, "message.ack", clientID)
		if ack.MessageID == "" || ack.Seq <= 0 {
			t.Fatal("message.ack has no message ID or sequence number")
		}
		return ack
	}
	checkLive := func(ws *acceptanceSocket, ack acceptanceMessage, body string) {
		t.Helper()
		live := ws.wait(t, "message.new", ack.ClientID)
		if live.MessageID != ack.MessageID || live.Seq != ack.Seq || live.Body != body {
			t.Fatalf("message.new differs from ack: new=%+v ack=%+v", live, ack)
		}
	}
	checkLive(b, send(a, "A to B"), "A to B")
	last := send(b, "B to A")
	checkLive(a, last, "B to A")
	chatState := func() string {
		t.Helper()
		ids := strings.Fields(stagingDocker(t, ctx, "ps", "--filter",
			"label=com.docker.compose.project="+project, "--filter", "label=com.docker.compose.service=chat",
			"--format", "{{.ID}}"))
		if len(ids) != 2 {
			t.Fatalf("expected two running Chat replicas, got %v", ids)
		}
		sort.Strings(ids)
		lines := make([]string, 0, len(ids))
		for _, id := range ids {
			lines = append(lines, stagingDocker(t, ctx, "inspect", "--format",
				"{{.Id}} {{.State.StartedAt}}", id))
		}
		return strings.Join(lines, "\n")
	}
	state := os.Getenv("STAGING_CHAT_E2E_RELEASE_STATE")
	releaseScript := os.Getenv("STAGING_CHAT_E2E_RELEASE_SCRIPT")

	if os.Getenv("STAGING_CHAT_E2E_PRE_SWITCH_FAILURE") == "1" {
		sha, releasePath := os.Getenv("STAGING_CHAT_E2E_CANDIDATE_SHA"), os.Getenv("STAGING_CHAT_E2E_CANDIDATE_DIR")
		if state == "" || releaseScript == "" || sha == "" || releasePath == "" {
			t.Fatal("pre-switch failure test requires the release state, candidate and script")
		}
		before := chatState()
		command := exec.CommandContext(ctx, "bash", releaseScript, "deploy", sha, releasePath)
		output, err := command.CombinedOutput()
		t.Logf("pre-switch failed deploy output:\n%s", output)
		if err == nil || !strings.Contains(string(output), "fixture: failed candidate up before changing containers") {
			t.Fatalf("expected injected failure before the candidate changed services, error=%v", err)
		}
		if _, err := os.Stat(state + "/pending"); !os.IsNotExist(err) {
			t.Fatalf("automatic rollback left pending after pre-switch failure: %v", err)
		}
		if after := chatState(); after != before {
			t.Fatalf("pre-switch recovery restarted Chat containers:\nbefore:\n%s\nafter:\n%s", before, after)
		}
		last = send(a, "WSS stayed open through pre-switch recovery")
		checkLive(b, last, "WSS stayed open through pre-switch recovery")
		t.Log("pre-switch recovery preserved both Chat replicas and existing WSS")
	}

	if os.Getenv("STAGING_CHAT_E2E_PENDING_RECOVERY") == "1" {
		if state == "" || releaseScript == "" {
			t.Fatal("pending recovery test requires the isolated release state and script")
		}
		if _, err := os.Stat(state + "/pending"); err != nil {
			t.Fatalf("expected the injected incomplete rollback: %v", err)
		}
		before := chatState()
		command := exec.CommandContext(ctx, "bash", releaseScript, "rollback")
		output, err := command.CombinedOutput()
		t.Logf("pending rollback output:\n%s", output)
		if err != nil {
			t.Fatalf("pending rollback failed: %v", err)
		}
		if _, err := os.Stat(state + "/pending"); !os.IsNotExist(err) {
			t.Fatalf("pending rollback marker remains: %v", err)
		}
		if after := chatState(); after != before {
			t.Fatalf("pending recovery restarted Chat containers:\nbefore:\n%s\nafter:\n%s", before, after)
		}
		last = send(a, "WSS stayed open through pending rollback")
		checkLive(b, last, "WSS stayed open through pending rollback")
		t.Log("pending recovery cleared its marker without restarting either Chat replica; existing WSS exchanged a message")
	}

	stagingDocker(t, ctx, "stop", replicas[0])
	affected, survivor, user := a, b, users[0]
	var closed error
	select {
	case closed = <-a.closed:
	case closed = <-b.closed:
		affected, survivor, user = b, a, users[1]
	case <-ctx.Done():
		t.Fatal("neither WSS client saw a close after stopping the first replica")
	}
	var closeError *websocket.CloseError
	if !errors.As(closed, &closeError) || closeError.Code != websocket.CloseGoingAway {
		t.Fatalf("affected WSS close = %v, expected 1001", closed)
	}
	missed := send(survivor, "after replica stop")
	// The first upgrade can race with the Docker DNS update. The browser
	// retries failed upgrades with backoff, so verify recovery within a budget.
	reconnected := connectStagingSocket(t, ctx, origin, user.Token, time.Second, 2*time.Second, 4*time.Second)
	var history struct {
		Messages []acceptanceMessage `json:"messages"`
	}
	path := fmt.Sprintf("/chats/%s/messages?after_seq=%d", chat.ID, last.Seq)
	api("GET", path, user.Token, http.StatusOK, nil, &history)
	if len(history.Messages) != 1 || history.Messages[0].ID != missed.MessageID ||
		history.Messages[0].Seq != missed.Seq || history.Messages[0].Body != "after replica stop" {
		t.Fatalf("history after reconnect: got %+v, expected missed message %+v", history.Messages, missed)
	}
	checkLive(reconnected, send(survivor, "live after reconnect"), "live after reconnect")

	for _, ws := range []*acceptanceSocket{survivor, reconnected} {
		_ = ws.conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1000, ""), time.Now().Add(time.Second))
		select {
		case err := <-ws.closed:
			if !websocket.IsCloseError(err, websocket.CloseNormalClosure) {
				t.Fatalf("closing the test client: %v", err)
			}
		case <-ctx.Done():
			t.Fatal("server did not close the test WebSocket")
		}
	}
	waitStagingCondition(t, 8*time.Second, "three Nginx WSS upstream records", func() bool {
		logs := stagingDocker(t, ctx, "logs", edge)
		for index, ws := range []*acceptanceSocket{affected, survivor, reconnected} {
			backend := upstreams[1]
			if index == 0 {
				backend = upstreams[0]
			}
			prefix := "chat_ws id=" + ws.requestID + " status=101 upstream="
			// If Nginx tried a stale address, verify the selected peer (last).
			found := false
			for line := range strings.SplitSeq(logs, "\n") {
				if strings.HasPrefix(line, prefix) &&
					(strings.HasSuffix(line, `"`+backend+`"`) || strings.HasSuffix(line, ", "+backend+`"`)) {
					found = true
					break
				}
			}
			if !found {
				return false
			}
		}
		return true
	})
	t.Logf("two initial WSS peers %s and %s; close 1001, recovered seq=%d and resumed live delivery via %s",
		upstreams[0], upstreams[1], missed.Seq, upstreams[1])
	stagingDocker(t, ctx, "start", replicas[0])
	for _, name := range replicas {
		waitStagingHealth(t, ctx, name, "healthy")
	}
	stagingDocker(t, ctx, "stop", redis)
	for _, name := range replicas {
		waitStagingHealth(t, ctx, name, "unhealthy")
	}
	for _, name := range replicas {
		stagingDocker(t, ctx, "exec", edge, "wget", "-T", "2", "-qO", "/dev/null", "http://"+backendAddress(name)+"/healthz")
	}
	for _, route := range []string{"/me", "/chats", "/later"} {
		var body json.RawMessage
		api("GET", route, users[0].Token, http.StatusOK, nil, &body)
	}
	stagingDocker(t, ctx, "start", redis)
	// The next deploy checks Docker health, not just live Redis commands.
	waitStagingHealth(t, ctx, redis, "healthy")
	for _, name := range replicas {
		waitStagingHealth(t, ctx, name, "healthy")
	}
	t.Log("Redis outage failed both Chat readiness checks while liveness and Auth, History, Later remained available; both replicas recovered")
	stagingDocker(t, ctx, "exec", postgres, "psql", "-XAt", "-U", "postgres", "-d", "messenger_stage",
		"-v", "ON_ERROR_STOP=1", "-c", "DELETE FROM history.chats WHERE id='"+chat.ID+"'")
}

func connectStagingSocket(t *testing.T, ctx context.Context, origin, token string, retryDelays ...time.Duration) *acceptanceSocket {
	t.Helper()
	dialer := websocket.Dialer{
		HandshakeTimeout: 5 * time.Second,
		Subprotocols:     []string{"messenger.v1", "bearer." + token},
	}
	dialCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	var conn *websocket.Conn
	var response *http.Response
	for attempt := 0; ; attempt++ {
		var err error
		conn, response, err = dialer.DialContext(dialCtx, "wss"+strings.TrimPrefix(origin, "https")+"/ws",
			http.Header{"Origin": {origin}})
		if err == nil {
			break
		}
		if response == nil {
			t.Fatalf("WSS upgrade failed: %v", err)
		}
		_ = response.Body.Close()
		status := response.StatusCode
		if attempt == len(retryDelays) ||
			(status != http.StatusBadGateway && status != http.StatusServiceUnavailable && status != http.StatusGatewayTimeout) {
			t.Fatalf("WSS upgrade returned %d: %v", status, err)
		}
		t.Logf("WSS reconnect attempt %d returned %d, retrying after %s", attempt+1, status, retryDelays[attempt])
		timer := time.NewTimer(retryDelays[attempt])
		select {
		case <-timer.C:
		case <-dialCtx.Done():
			timer.Stop()
			t.Fatal("WSS reconnect exceeded its 12-second test budget")
		}
	}
	t.Cleanup(func() { _ = conn.Close() })
	ws := &acceptanceSocket{
		conn: conn, requestID: response.Header.Get("X-Request-ID"),
		events: make(chan acceptanceEvent, 32), closed: make(chan error, 1),
	}
	if conn.Subprotocol() != "messenger.v1" || ws.requestID == "" {
		t.Fatal("bad WSS protocol or missing request ID")
	}
	go func() {
		defer close(ws.events)
		for {
			var event acceptanceEvent
			if err := conn.ReadJSON(&event); err != nil {
				ws.closed <- err
				return
			}
			select {
			case ws.events <- event:
			case <-ctx.Done():
				return
			}
		}
	}()
	return ws
}

func (ws *acceptanceSocket) wait(t *testing.T, kind, clientID string) acceptanceMessage {
	t.Helper()
	timer := time.NewTimer(8 * time.Second)
	defer timer.Stop()
	for {
		select {
		case event, ok := <-ws.events:
			if !ok {
				t.Fatalf("WSS closed while waiting for %s", kind)
			}
			if event.Type == kind && event.Payload.ClientID == clientID {
				return event.Payload
			}
		case <-timer.C:
			t.Fatalf("missing %s for %s", kind, clientID)
		}
	}
}

func stagingDocker(t *testing.T, ctx context.Context, args ...string) string {
	t.Helper()
	result, err := exec.CommandContext(ctx, "docker", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("docker %v: %v\n%s", args, err, result)
	}
	return strings.TrimSpace(string(result))
}

func waitStagingHealth(t *testing.T, ctx context.Context, name, health string) {
	t.Helper()
	waitStagingCondition(t, 36*time.Second, name+" becomes "+health, func() bool {
		return stagingDocker(t, ctx, "inspect", "--format", "{{.State.Health.Status}}", name) == health
	})
}

func waitStagingCondition(t *testing.T, timeout time.Duration, description string, ready func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for !ready() {
		if time.Now().After(deadline) {
			t.Fatal(description)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

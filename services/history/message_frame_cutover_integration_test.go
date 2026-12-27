//go:build linux

package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/messenger-go-team/messenger/internal/frameguard"
	"github.com/redis/go-redis/v9"
)

type frameCutoverLine struct {
	Msg      string
	Error    string
	Addr     string
	HTTPAddr string `json:"http_addr"`
	GRPCAddr string `json:"grpc_addr"`
}

type frameCutoverProcess struct {
	binary string
	cmd    *exec.Cmd
	exit   chan struct{}
	result error // published by closing exit
	lines  chan frameCutoverLine
	stop   sync.Once
}

func startFrameCutoverProcess(t *testing.T, binary string, overrides map[string]string) *frameCutoverProcess {
	t.Helper()
	p := &frameCutoverProcess{binary: filepath.Base(binary), cmd: exec.CommandContext(t.Context(), binary), exit: make(chan struct{}), lines: make(chan frameCutoverLine, 1)}
	p.cmd.Env = guardedFixtureEnv(overrides)
	p.cmd.Stderr = io.Discard
	output, err := p.cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := p.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() {
		scanner := bufio.NewScanner(output)
		for scanner.Scan() {
			var line frameCutoverLine
			if json.Unmarshal(scanner.Bytes(), &line) == nil && (line.Msg == "server listening" || line.Msg == "servers listening" || line.Msg == "service stopped with error") {
				select {
				case p.lines <- line:
				default:
				}
			}
		}
		p.result = p.cmd.Wait()
		close(p.exit)
	}()
	t.Cleanup(func() {
		p.stop.Do(func() {
			_ = p.cmd.Process.Kill()
			<-p.exit
		})
	})
	return p
}

func (p *frameCutoverProcess) listening(t *testing.T) frameCutoverLine {
	t.Helper()
	select {
	case line := <-p.lines:
		if line.Addr != "" || line.HTTPAddr != "" {
			return line
		}
		t.Fatalf("%s did not listen: %s", p.binary, line.Msg)
	case <-p.exit:
		t.Fatalf("%s exited before listen: %v", p.binary, p.result)
	case <-time.After(8 * time.Second):
		t.Fatalf("%s did not start", p.binary)
	}
	return frameCutoverLine{}
}

func (p *frameCutoverProcess) refuse(t *testing.T, reason string) {
	t.Helper()
	select {
	case <-p.exit:
		if p.result == nil {
			t.Fatalf("%s unexpectedly exited successfully", p.binary)
		}
		select {
		case line := <-p.lines:
			if line.Addr != "" || line.HTTPAddr != "" || !strings.Contains(line.Error, reason) {
				t.Fatalf("%s did not refuse mismatched mode with %q: %+v", p.binary, reason, line)
			}
		default:
			t.Fatalf("%s failed without confirming mismatched mode: %v", p.binary, p.result)
		}
	case <-time.After(8 * time.Second):
		t.Fatalf("%s did not refuse mismatched mode", p.binary)
	}
}

func (p *frameCutoverProcess) shutdown(t *testing.T) {
	t.Helper()
	p.stop.Do(func() {
		if err := p.cmd.Process.Signal(syscall.SIGTERM); err != nil {
			t.Fatalf("%s signalled shutdown: %v", p.binary, err)
		}
		select {
		case <-p.exit:
			if p.result != nil {
				t.Fatalf("%s graceful shutdown: %v", p.binary, p.result)
			}
		case <-time.After(12 * time.Second):
			_ = p.cmd.Process.Kill()
			<-p.exit
			t.Fatalf("%s graceful shutdown did not finish", p.binary)
		}
	})
}

// Real binaries, Redis, TCP/WebSocket and PostgreSQL. There are no synthetic
// saves: the normal message.send/ACK and message.new paths must survive both
// complete pre-mutation transitions. The TLS clients trust a temporary
// loopback TLS relay; no public ingress is opened.
func TestFrameModeColdCutover(t *testing.T) {
	raw := os.Getenv("CHAT_TEST_REDIS_URL")
	if raw == "" {
		t.Skip("requires isolated CHAT_TEST_REDIS_URL")
	}
	options, err := redis.ParseURL(raw)
	if err != nil {
		t.Fatal(err)
	}
	kv := redis.NewClient(options)
	t.Cleanup(func() { _ = kv.Close() })
	db := historyDatabase(t)
	dsn, err := url.Parse(os.Getenv("HISTORY_TEST_DATABASE_URL"))
	if err != nil || dsn.Scheme == "" {
		t.Fatal("requires a PostgreSQL test URL")
	}
	var dbName string
	if err := db.QueryRowContext(t.Context(), "SELECT current_database()").Scan(&dbName); err != nil {
		t.Fatal(err)
	}
	dsn.Path = "/" + dbName
	for _, migration := range []string{"000002_later_entries", "000003_public_receipts", "000004_presence_delivery", "000007_web_push"} {
		applyHistoryMigration(t, db, migration)
	}
	applyHistoryMigration(t, db, "000014_message_frame_guards")
	applyHistoryMigration(t, db, "000015_personal_message_edit")
	applyHistoryMigration(t, db, groupLinksMigration)
	chat := messageChat(t, db, 0, userA, userB)
	dir, installation := t.TempDir(), messageKey(t)
	if err := os.WriteFile(filepath.Join(dir, frameguard.AnchorName), []byte(installation+"\n"), 0400); err != nil {
		t.Fatal(err)
	}
	root, err := frameguard.Open(dir, installation)
	if errors.Is(err, frameguard.ErrUnsupported) {
		t.Skip("requires local ext4/XFS")
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = root.Close() })

	binaries := t.TempDir() + "/"
	build := exec.CommandContext(t.Context(), "go", "build", "-o", binaries, "./services/history", "./services/chat")
	build.Dir = "../.."
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build Chat and History fixtures: %v: %s", err, out)
	}
	installMode := func(cfg map[string]string, guarded bool) map[string]string {
		cfg["MESSAGE_FRAME_ROOT"], cfg["MESSAGE_FRAME_INSTALLATION_ID"], cfg["MESSAGE_FRAME_TOKEN"] = "", "", ""
		if guarded {
			cfg["MESSAGE_FRAME_ROOT"], cfg["MESSAGE_FRAME_INSTALLATION_ID"], cfg["MESSAGE_FRAME_TOKEN"] = dir, installation, strings.Repeat("07", 32)
		}
		return cfg
	}
	historyConfig := func(guarded bool) map[string]string {
		return installMode(map[string]string{
			"HTTP_ADDR": "127.0.0.1:0", "GRPC_ADDR": "127.0.0.1:0",
			"JWT_SECRET": testSecret, "AUTH_INTERNAL_TOKEN": serviceSecret, "HISTORY_DATABASE_URL": dsn.String(),
			"HISTORY_ATTACHMENTS_DIR":     filepath.Join(dir, "attachments"),
			"HISTORY_WEBPUSH_PRIVATE_KEY": "", "HISTORY_WEBPUSH_SUBJECT": "",
		}, guarded)
	}
	const origin = "http://localhost:5173"
	prefix := "chat308-cutover-" + messageKey(t)
	chatConfig := func(historyAddr string, guarded bool) map[string]string {
		return installMode(map[string]string{
			"HTTP_ADDR": "127.0.0.1:0", "HISTORY_GRPC_ADDR": historyAddr, "JWT_SECRET": testSecret,
			"WS_ALLOWED_ORIGINS": origin, "CHAT_BROKER": "redis", "REDIS_URL": raw, "REDIS_CHANNEL_PREFIX": prefix,
		}, guarded)
	}
	wait := func(what string, check func() bool) {
		t.Helper()
		for until := time.Now().Add(8 * time.Second); time.Now().Before(until); time.Sleep(20 * time.Millisecond) {
			if check() {
				return
			}
		}
		t.Fatalf("not confirmed: %s", what)
	}
	probe := &http.Client{Timeout: time.Second}
	t.Cleanup(probe.CloseIdleConnections)
	httpStatus := func(addr string) int {
		res, err := probe.Get("http://" + addr + "/readyz")
		if err != nil {
			return 0
		}
		_ = res.Body.Close()
		return res.StatusCode
	}
	channel := func(user string) string { return prefix + ":user:" + user }
	checkSubscribers := func(count int64) {
		t.Helper()
		wait("expected Redis subscriber counts", func() bool {
			subs, err := kv.PubSubNumSub(t.Context(), channel(userA), channel(userB)).Result()
			return err == nil && subs[channel(userA)] == count && subs[channel(userB)] == count
		})
	}
	gate := func(enabled bool) error {
		_, err := db.ExecContext(t.Context(), "UPDATE history.message_frame_gate SET enabled=$1", enabled)
		return err
	}
	startHistory := func(guarded bool) (*frameCutoverProcess, frameCutoverLine) {
		t.Helper()
		process := startFrameCutoverProcess(t, binaries+"history", historyConfig(guarded))
		addrs := process.listening(t)
		wait("History readiness", func() bool { return httpStatus(addrs.HTTPAddr) == http.StatusOK })
		return process, addrs
	}
	dial := func(addr, user string) (*websocket.Conn, *http.Response, error) {
		t.Helper()
		d := websocket.Dialer{HandshakeTimeout: 3 * time.Second, Subprotocols: []string{"messenger.v1", "bearer." + historyJWT(t, user)}}
		return d.DialContext(t.Context(), "ws://"+addr+"/ws", http.Header{"Origin": []string{origin}})
	}
	roundTrip := func(sender, recipient *websocket.Conn, seq int) {
		t.Helper()
		id, key, body := messageKey(t), messageKey(t), "cutover "+messageKey(t)
		if err := sender.WriteJSON(map[string]any{
			"type": "message.send", "id": id, "ts": time.Now().UTC(),
			"payload": map[string]any{"chat_id": chat, "client_msg_id": key, "body": body},
		}); err != nil {
			t.Fatal(err)
		}
		read := func(c *websocket.Conn, kind string) publicFrame308 {
			t.Helper()
			if err := c.SetReadDeadline(time.Now().Add(3 * time.Second)); err != nil {
				t.Fatal(err)
			}
			for {
				var event publicFrame308
				if err := c.ReadJSON(&event); err != nil {
					t.Fatalf("read %s: %v", kind, err)
				}
				if event.Type == "error" {
					t.Fatalf("unexpected WebSocket error: %v", event.Payload)
				}
				if event.Type == kind && event.Payload["client_msg_id"] == key {
					return event
				}
			}
		}
		ack := read(sender, "message.ack")
		msg := read(recipient, "message.new")
		if ack.ID != id || msg.Payload["seq"] != float64(seq) || msg.Payload["message_id"] != ack.Payload["message_id"] ||
			msg.Payload["body"] != body || msg.Payload["chat_id"] != chat {
			t.Fatalf("correlated ACK and live delivery differ at seq %d", seq)
		}
		var stored int
		if err := db.QueryRowContext(t.Context(), "SELECT count(*) FROM history.messages WHERE chat_id=$1 AND client_msg_id=$2 AND seq=$3", chat, key, seq).Scan(&stored); err != nil || stored != 1 {
			t.Fatalf("saved message count %d at seq %d: %v", stored, seq, err)
		}
	}
	fleet := func(historyAddr string, guarded bool, sequence int) {
		t.Helper()
		checkSubscribers(0)
		left := startFrameCutoverProcess(t, binaries+"chat", chatConfig(historyAddr, guarded))
		right := startFrameCutoverProcess(t, binaries+"chat", chatConfig(historyAddr, guarded))
		connect := func(process *frameCutoverProcess, user string) *websocket.Conn {
			t.Helper()
			addr := process.listening(t).Addr
			wait("Chat readiness", func() bool { return httpStatus(addr) == http.StatusOK })
			destination, err := url.Parse("http://" + addr)
			if err != nil {
				t.Fatal(err)
			}
			relay := httptest.NewTLSServer(httputil.NewSingleHostReverseProxy(destination))
			t.Cleanup(relay.Close)
			tlsClient := relay.Client().Transport.(*http.Transport).TLSClientConfig
			d := websocket.Dialer{
				HandshakeTimeout: 3 * time.Second, TLSClientConfig: tlsClient,
				Subprotocols: []string{"messenger.v1", "bearer." + historyJWT(t, user)},
			}
			c, r, e := d.DialContext(t.Context(), "wss"+strings.TrimPrefix(relay.URL, "https")+"/ws",
				http.Header{"Origin": []string{origin}})
			if e != nil {
				if r != nil {
					_ = r.Body.Close()
				}
				t.Fatal(e)
			}
			t.Cleanup(func() { _ = c.Close() })
			return c
		}
		a, b := connect(left, userA), connect(right, userB)
		checkSubscribers(1)
		roundTrip(a, b, sequence)
		roundTrip(b, a, sequence+1)
		if guarded {
			if err := gate(false); err == nil {
				t.Fatal("SQL gate disabled with live registered owners")
			}
		}
		// Stop both real processes while sockets are still connected.
		// This proves old writers are gone, not just unavailable at ingress.
		left.shutdown(t)
		right.shutdown(t)
		_ = a.Close()
		_ = b.Close()
		checkSubscribers(0)
	}

	startFrameCutoverProcess(t, binaries+"history", historyConfig(true)).refuse(t, "guarded message frame store unavailable")
	h, addr := startHistory(false)
	startFrameCutoverProcess(t, binaries+"chat", chatConfig(addr.GRPCAddr, true)).refuse(t, "guarded frame owner registration")
	fleet(addr.GRPCAddr, false, 1)
	h.shutdown(t)
	if err := gate(true); err != nil {
		t.Fatal(err)
	}
	startFrameCutoverProcess(t, binaries+"history", historyConfig(false)).refuse(t, "cannot confirm legacy message transport mode")
	h, addr = startHistory(true)
	wrong := startFrameCutoverProcess(t, binaries+"chat", chatConfig(addr.GRPCAddr, false))
	wrongAddr := wrong.listening(t).Addr
	if got := httpStatus(wrongAddr); got != http.StatusServiceUnavailable {
		t.Fatalf("legacy Chat /readyz against guarded History = %d, want 503", got)
	}
	c, r, err := dial(wrongAddr, userA)
	if c != nil {
		_ = c.Close()
	}
	if r != nil {
		_ = r.Body.Close()
	}
	if err == nil || r == nil || r.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("legacy Chat accepted WS with guarded History: %v", err)
	}
	wrong.shutdown(t)
	fleet(addr.GRPCAddr, true, 3)
	wait("retirement of both owners with the original History alive", func() bool {
		var count int
		return db.QueryRowContext(t.Context(), "SELECT count(*) FROM history.message_frame_owners WHERE retired").Scan(&count) == nil && count == 2
	})
	h.shutdown(t)
	if err := gate(false); err != nil {
		t.Fatal(err)
	}
	h, addr = startHistory(false)
	fleet(addr.GRPCAddr, false, 5)
	h.shutdown(t)
	var open int
	if err := db.QueryRowContext(t.Context(), "SELECT count(*) FROM history.message_frame_lanes WHERE chat_id IS NOT NULL").Scan(&open); err != nil || open != 0 {
		t.Fatalf("unexpected remaining grants: %d, %v", open, err)
	}
}

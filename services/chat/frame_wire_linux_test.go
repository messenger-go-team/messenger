//go:build linux

package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestEncodeGuardedFrameWireLimits(t *testing.T) {
	for _, n := range []int{125, 126, 65535, 65536} {
		data := append(append([]byte{'"'}, bytes.Repeat([]byte{'a'}, n-2)...), '"')
		wire, ok := encodeTextFrame(data)
		if !ok || wire[0] != 0x81 {
			t.Fatalf("%d: invalid frame", n)
		}
		header := 2
		got := uint64(wire[1])
		if got == 126 {
			header = 4
			got = uint64(binary.BigEndian.Uint16(wire[2:4]))
		}
		if got == 127 {
			header = 10
			got = binary.BigEndian.Uint64(wire[2:10])
		}
		if got != uint64(n) || !bytes.Equal(wire[header:], data) {
			t.Fatalf("bad length for %d", n)
		}
	}
	if _, ok := encodeTextFrame(bytes.Repeat([]byte{'a'}, 65537)); ok {
		t.Fatal("accepted oversized data")
	}
	if _, ok := encodeTextFrame([]byte{0xff}); ok {
		t.Fatal("accepted invalid UTF-8")
	}
}

func TestGuardedWireGorillaControlAndTerminal(t *testing.T) {
	type socketPair struct {
		w  *wireConn
		ws *websocket.Conn
	}
	for _, test := range []struct {
		name          string
		protocolError bool
	}{{"received_close", false}, {"automatic_protocol_error", true}} {
		t.Run(test.name, func(t *testing.T) {
			published := make(chan socketPair, 1)
			end := make(chan struct{})
			t.Cleanup(func() { close(end) })
			upgrader := websocket.Upgrader{}
			server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer func() { _ = conn.Close() }()
				wire := conn.NetConn().(*wireConn)
				wire.upgraded.Store(true)
				published <- socketPair{wire, conn}
				for {
					if _, _, err := conn.ReadMessage(); err != nil {
						break
					}
				}
				<-end // keep descriptor open after automatic Close for the negative test
			}))
			server.Listener = wireListener{server.Listener}
			server.Start()
			// CloseClientConnections is safe while the hijacked handler waits;
			// the defer ordering nevertheless unblocks it before server.Close.
			defer server.Close()
			c, _, err := websocket.DefaultDialer.DialContext(t.Context(), "ws"+strings.TrimPrefix(server.URL, "http"), nil)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = c.Close() }()
			_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
			p := <-published
			if err := p.w.writeText([]byte("ordinary"), time.Now().Add(time.Second)); err != nil {
				t.Fatal(err)
			}
			frame, _ := encodeTextFrame([]byte("strict"))
			if sent, err := p.w.tryText(frame, func() bool { return true }); !sent || err != nil {
				t.Fatal(sent, err)
			}
			pong := false
			c.SetPongHandler(func(text string) error { pong = text == "control"; return nil })
			if err := c.WriteControl(websocket.PingMessage, []byte("control"), time.Now().Add(time.Second)); err != nil {
				t.Fatal(err)
			}
			// Confirm that the server reader handled the ping, before writing the last text.
			deadline := time.Now().Add(time.Second)
			for time.Now().Before(deadline) {
				if err := p.w.writeText([]byte("ping carrier"), time.Now().Add(time.Second)); err != nil {
					t.Fatal(err)
				}
				_, b, err := c.ReadMessage()
				if err != nil {
					t.Fatal(err)
				}
				if pong {
					if bytes.Equal(b, []byte("ordinary")) || bytes.Equal(b, []byte("strict")) {
						continue
					}
					break
				}
				time.Sleep(time.Millisecond)
			}
			if !pong {
				t.Fatal("automatic pong lost")
			}
			if test.protocolError {
				// Gorilla must reject a deliberately malformed client control
				// frame without allowing a server data frame after Close.
				if _, err := c.NetConn().Write([]byte{0x89, 0}); err != nil {
					t.Fatal(err)
				}
			} else if err := c.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1000, ""), time.Now().Add(time.Second)); err != nil {
				t.Fatal(err)
			}
			for {
				_, _, err := c.ReadMessage()
				if err != nil {
					var closeError *websocket.CloseError
					if !errors.As(err, &closeError) {
						t.Fatalf("expected peer close, got %v", err)
					}
					break
				}
			}
			if sent, err := p.w.tryText(frame, func() bool { return true }); sent || err != nil {
				t.Fatalf("sent after Close: %v %v", sent, err)
			}
		})
	}
}

type writeSignalConn struct {
	net.Conn
	entered chan struct{}
}

func (c writeSignalConn) Write(b []byte) (int, error) { close(c.entered); return c.Conn.Write(b) }

func TestGuardedWireCloseInterruptsNormalWrite(t *testing.T) {
	a, b := net.Pipe()
	defer func() { _ = a.Close() }()
	defer func() { _ = b.Close() }()
	entered := make(chan struct{})
	w := &wireConn{Conn: writeSignalConn{Conn: a, entered: entered}}
	w.upgraded.Store(true)
	done := make(chan error, 1)
	go func() { done <- w.writeText([]byte("ordinary"), time.Now().Add(10*time.Second)) }()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("no write")
	}
	frame, _ := encodeTextFrame([]byte("strict"))
	if sent, err := w.tryText(frame, func() bool { return true }); sent || err != nil {
		t.Fatal(sent, err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if !errors.Is(err, io.ErrClosedPipe) {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("Close blocked behind write mutex")
	}
}

func TestGuardedWireZeroAndPartialDoNotContinue(t *testing.T) {
	for _, fill := range []bool{false, true} {
		t.Run(fmt.Sprintf("full_queue=%v", fill), func(t *testing.T) {
			l, e := net.ListenTCP("tcp", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
			if e != nil {
				t.Fatal(e)
			}
			defer func() { _ = l.Close() }()
			peer, e := net.DialTCP("tcp", nil, l.Addr().(*net.TCPAddr))
			if e != nil {
				t.Fatal(e)
			}
			defer func() { _ = peer.Close() }()
			s, e := l.AcceptTCP()
			if e != nil {
				t.Fatal(e)
			}
			defer func() { _ = s.Close() }()
			if e := s.SetNoDelay(true); e != nil {
				t.Fatal(e)
			}
			if e := s.SetWriteBuffer(1024); e != nil {
				t.Fatal(e)
			}
			if e := peer.SetReadBuffer(1024); e != nil {
				t.Fatal(e)
			}
			w := &wireConn{Conn: s}
			w.upgraded.Store(true)
			frame, _ := encodeTextFrame(bytes.Repeat([]byte{'x'}, 65536))
			if sent, err := w.tryText(frame, func() bool { return false }); sent || err != nil {
				t.Fatal("canceled session reached TCP", sent, err)
			}
			if fill {
				for i := 0; i < 32; i++ {
					_, busy, e := tryWireTCP(s, frame)
					if e != nil {
						t.Fatal(e)
					}
					if busy {
						break
					}
					if i == 31 {
						t.Fatal("did not fill send queue")
					}
				}
				sent, e := w.tryText(frame, func() bool { return true })
				if sent || e != nil || w.terminal.Load() {
					t.Fatal("EAGAIN must drop without making socket terminal", sent, e)
				}
				return
			}
			sent, e := w.tryText(frame, func() bool { return true })
			if sent || !errors.Is(e, io.ErrShortWrite) || !w.terminal.Load() {
				t.Fatal("partial frame not closed", sent, e)
			}
			if sent, e := w.tryText(frame, func() bool { return true }); sent || e != nil {
				t.Fatal("closed writer resumed", sent, e)
			}
			if err := peer.SetReadDeadline(time.Now().Add(4 * time.Second)); err != nil {
				t.Fatal(err)
			}
			b, e := io.ReadAll(peer)
			if e != nil || len(b) == 0 || len(b) >= len(frame) || !bytes.Equal(b, frame[:len(b)]) {
				t.Fatal("expected only the first prefix, no tail/new frame", len(b), e)
			}
		})
	}
}

func TestGuardedWireNativeCloseOrdersWithFinalAttempt(t *testing.T) {
	l, err := net.ListenTCP("tcp", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = l.Close() }()
	peer, err := net.DialTCP("tcp", nil, l.Addr().(*net.TCPAddr))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = peer.Close() }()
	raw, err := l.AcceptTCP()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = raw.Close() }()
	wire := &wireConn{Conn: raw}
	wire.upgraded.Store(true)
	frame, _ := encodeTextFrame([]byte("exactly one admitted frame"))
	// A terminal transition in progress must not make an admission wait.
	wire.finalMu.Lock()
	bypassed := make(chan bool, 1)
	go func() {
		sent, err := wire.tryText(frame, func() bool { return true })
		bypassed <- !sent && err == nil
	}()
	select {
	case dropped := <-bypassed:
		wire.finalMu.Unlock()
		if !dropped {
			t.Fatal("terminal transition did not drop the contender")
		}
	case <-time.After(time.Second):
		wire.finalMu.Unlock()
		t.Fatal("final writer waited for native Close")
	}

	beforeSyscall, resume := make(chan struct{}), make(chan struct{})
	resumed := false
	defer func() {
		if !resumed {
			close(resume)
		}
	}()
	result := make(chan error, 1)
	go func() {
		sent, err := wire.tryText(frame, func() bool { close(beforeSyscall); <-resume; return true })
		if err == nil && !sent {
			err = errors.New("admitted handoff unexpectedly dropped")
		}
		result <- err
	}()
	<-beforeSyscall
	closing, closed := make(chan struct{}), make(chan error, 1)
	go func() { close(closing); closed <- wire.Close() }()
	<-closing
	select {
	case err := <-closed:
		t.Fatalf("Close crossed the in-progress final attempt: %v", err)
	case <-time.After(25 * time.Millisecond):
	}
	if wire.terminal.Load() {
		t.Fatal("terminal transition did not wait for final attempt")
	}
	close(resume)
	resumed = true
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-closed:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("native close blocked after final attempt")
	}
	if sent, err := wire.tryText(frame, func() bool { return true }); sent || err != nil {
		t.Fatal("started a frame after native close", sent, err)
	}
	if err := peer.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(peer)
	if err != nil || !bytes.Equal(got, frame) {
		t.Fatal("peer did not receive exactly the pre-close handoff", got, err)
	}
}

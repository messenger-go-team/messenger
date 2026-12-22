package main

import (
	"encoding/binary"
	"errors"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
)

// wireConn owns the outbound WS state in guarded mode. Gorilla still handles
// the upgrade and *all reads*, and is allowed to write control frames only
// once the handshake completes. In particular its automatic protocol-error,
// ping, and close writes pass through this same terminal-state gate.
type wireConn struct {
	net.Conn
	mu       sync.Mutex
	finalMu  sync.Mutex // native Close vs final nonblocking send; not held by ordinary writes
	upgraded atomic.Bool
	terminal atomic.Bool
}

type wireListener struct{ net.Listener }

func (l wireListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	if _, ok := c.(*net.TCPConn); !ok {
		_ = c.Close()
		return nil, errors.New("guarded frame transport requires TCP")
	}
	return &wireConn{Conn: c}, nil
}

func (w *wireConn) Close() error {
	// Do not take mu: an ordinary writer may be blocked in Conn.Write.
	w.finalMu.Lock()
	defer w.finalMu.Unlock()
	return w.closeFinalLocked()
}

func (w *wireConn) closeFinalLocked() error {
	w.terminal.Store(true)
	return w.Conn.Close()
}

func controlFrame(b []byte) (byte, bool) {
	if len(b) < 2 || b[1] > 125 || len(b) != int(b[1])+2 {
		return 0, false
	}
	switch b[0] {
	case 0x88, 0x89, 0x8a:
		return b[0] & 15, true
	default:
		return 0, false
	}
}

func (w *wireConn) Write(b []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.terminal.Load() {
		return 0, net.ErrClosed
	}
	closing := false
	if w.upgraded.Load() {
		kind, ok := controlFrame(b)
		if !ok {
			_ = w.Close()
			return 0, errors.New("unexpected guarded websocket output")
		}
		closing = kind == websocket.CloseMessage
		if closing {
			// Publish terminal state before starting even an automatic close.
			w.terminal.Store(true)
		}
	}
	n, err := w.Conn.Write(b)
	if n != len(b) && err == nil {
		err = io.ErrShortWrite
	}
	if err != nil {
		_ = w.Close()
	}
	return n, err
}

// One FIN, unmasked text frame. This server does not negotiate compression.
func encodeTextFrame(data []byte) ([]byte, bool) {
	if len(data) > wsMaxMessageBytes || !utf8.Valid(data) {
		return nil, false
	}
	var header [10]byte
	header[0] = 0x81
	length := 2
	switch {
	case len(data) <= 125:
		header[1] = byte(len(data))
	case len(data) <= 65535:
		header[1] = 126
		binary.BigEndian.PutUint16(header[2:4], uint16(len(data)))
		length = 4
	default:
		header[1] = 127
		binary.BigEndian.PutUint64(header[2:10], uint64(len(data)))
		length = 10
	}
	frame := make([]byte, length+len(data))
	copy(frame, header[:length])
	copy(frame[length:], data)
	return frame, true
}

func (w *wireConn) writeText(data []byte, deadline time.Time) error {
	frame, ok := encodeTextFrame(data)
	if !ok {
		return errors.New("invalid guarded text frame")
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.upgraded.Load() || w.terminal.Load() {
		return net.ErrClosed
	}
	if err := w.Conn.SetWriteDeadline(deadline); err != nil {
		_ = w.Close()
		return err
	}
	n, err := w.Conn.Write(frame)
	if n != len(frame) && err == nil {
		err = io.ErrShortWrite
	}
	if err != nil {
		_ = w.Close()
	}
	return err
}

// The predicate checks session/cancellation at the beginning of the final
// attempt, serialized with the transport's terminal transitions. No goroutine
// or internal queue retains these bytes. An outstanding database grant stays
// open even if the process is paused between this check and the syscall.
func (w *wireConn) tryText(frame []byte, admitted func() bool) (bool, error) {
	if !w.mu.TryLock() {
		return false, nil
	}
	defer w.mu.Unlock()
	if !w.finalMu.TryLock() {
		return false, nil
	}
	defer w.finalMu.Unlock()
	if !w.upgraded.Load() || w.terminal.Load() || !admitted() {
		return false, nil
	}
	n, busy, err := tryWireTCP(w.Conn, frame)
	if busy && n == 0 && err == nil {
		return false, nil
	}
	if n != len(frame) && err == nil {
		err = io.ErrShortWrite
	}
	if err != nil {
		// The syscall is over, including RawConn.Control: Close here cannot
		// contend with this operation's descriptor reference. Never send a tail.
		_ = w.closeFinalLocked()
		return false, err
	}
	return true, nil
}

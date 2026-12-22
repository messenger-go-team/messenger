//go:build linux

package main

import (
	"errors"
	"net"

	"golang.org/x/sys/unix"
)

const frameWireSupported = true

func tryWireTCP(conn net.Conn, frame []byte) (n int, busy bool, err error) {
	tcp, ok := conn.(*net.TCPConn)
	if !ok {
		return 0, false, errors.New("guarded frame transport requires TCP")
	}
	raw, err := tcp.SyscallConn()
	if err != nil {
		return 0, false, err
	}
	var sendErr error
	if err := raw.Control(func(fd uintptr) {
		n, sendErr = unix.SendmsgN(int(fd), frame, nil, nil, unix.MSG_DONTWAIT|unix.MSG_NOSIGNAL)
	}); err != nil {
		return n, false, err
	}
	if n <= 0 && (errors.Is(sendErr, unix.EAGAIN) || errors.Is(sendErr, unix.EWOULDBLOCK) || errors.Is(sendErr, unix.EINTR)) {
		return 0, true, nil
	}
	return n, false, sendErr
}

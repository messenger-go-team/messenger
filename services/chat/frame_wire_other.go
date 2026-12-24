//go:build !linux

package main

import (
	"errors"
	"net"
)

const frameWireSupported = false

func tryWireTCP(net.Conn, []byte) (int, bool, error) {
	return 0, false, errors.New("guarded frame transport requires Linux")
}

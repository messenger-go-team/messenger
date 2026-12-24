// Package frameguard holds the local, kernel-owned lifetime witness for a
// Chat process. A successful database grant is never revoked on a timeout.
package frameguard

import (
	"encoding/hex"
	"errors"
	"strings"
)

const AnchorName = "installation-id"

var ErrUnsupported = errors.New("frame guard requires a local Linux lock mount")
var ErrIdentity = errors.New("frame guard mount or owner identity differs")

type Identity struct {
	Installation string
	Boot         string
	Device       int64
	Inode        int64
}

func CanonicalUUID(s string) bool {
	if len(s) != 36 || s == "00000000-0000-0000-0000-000000000000" || strings.ToLower(s) != s {
		return false
	}
	for i, b := range []byte(s) {
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if b != '-' {
				return false
			}
		} else if !strings.ContainsRune("0123456789abcdef", rune(b)) {
			return false
		}
	}
	return true
}

// A deployment provides a dedicated 256-bit hex credential, never a JWT key
// or a browser credential. It is not put in protocol payloads or logs.
func ValidServiceToken(s string) bool {
	if len(s) != 64 || strings.ToLower(s) != s {
		return false
	}
	b, err := hex.DecodeString(s)
	if err != nil {
		return false
	}
	var any byte
	for _, v := range b {
		any |= v
	}
	return any != 0
}

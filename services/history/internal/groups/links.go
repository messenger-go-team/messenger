package groups

import (
	"context"
	"encoding/base64"
	"errors"
)

const LinkTokenBytes = 32

var (
	ErrLinkRevision = errors.New("group link revision conflict")
	ErrJoinStale    = errors.New("group join membership ended")
)

// ParseLinkToken accepts only the canonical unpadded base64url spelling.
func ParseLinkToken(value string) ([]byte, bool) {
	if len(value) != base64.RawURLEncoding.EncodedLen(LinkTokenBytes) {
		return nil, false
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(value)
	return raw, err == nil && len(raw) == LinkTokenBytes && base64.RawURLEncoding.EncodeToString(raw) == value
}

type LinkResolution struct {
	ID     string `json:"id"`
	Type   string `json:"type"`
	Title  string `json:"title"`
	Viewer string `json:"viewer"`
}

type Link struct {
	URL      string `json:"url"`
	Revision string `json:"revision"`
}

type LinkState struct {
	Link *Link `json:"link"`
}

type LinkRepository interface {
	ResolveGroupLink(ctx context.Context, user string, token []byte) (LinkResolution, error)
	GetGroupLink(ctx context.Context, user, chat string) (LinkState, error)
	RotateGroupLink(ctx context.Context, user, chat string, expected *string) (LinkState, error)
	JoinGroupLink(ctx context.Context, user, chat, key string, token []byte) (Item, bool, error)
}

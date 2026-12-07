package reading

import (
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
)

// MaxSearchQuery bounds one search query in Unicode code points.
const MaxSearchQuery = 256

// SearchQuery is one page of a substring search inside a single chat.
// After is an exclusive seq cursor; nil starts from the oldest match.
type SearchQuery struct {
	Text  string
	After *int64
	Limit int
}

// SearchPage is an ordered page of matches. NextAfterSeq is the seq of the
// last returned message and the cursor for the next page. HasMore reports
// whether more matches exist beyond this page.
type SearchPage struct {
	Messages     []Message `json:"messages"`
	NextAfterSeq *int64    `json:"next_after_seq"`
	HasMore      bool      `json:"has_more"`
}

// Validate rejects malformed text, cursors and page sizes. Empty and
// whitespace-only queries are invalid; the text length is bounded in code
// points, not bytes.
func (q SearchQuery) Validate() error {
	if q.Limit < 1 || q.Limit > 100 {
		return chats.ErrInvalid
	}
	if !utf8.ValidString(q.Text) || strings.IndexByte(q.Text, 0) >= 0 {
		return chats.ErrInvalid
	}
	n := utf8.RuneCountInString(q.Text)
	if n < 1 || n > MaxSearchQuery {
		return chats.ErrInvalid
	}
	if strings.TrimFunc(q.Text, unicode.IsSpace) == "" {
		return chats.ErrInvalid
	}
	if q.After != nil && (*q.After < 0 || *q.After > messages.MaxSeq) {
		return chats.ErrInvalid
	}
	return nil
}

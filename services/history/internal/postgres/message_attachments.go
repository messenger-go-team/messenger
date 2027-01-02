package postgres

import (
	"encoding/json"
	"fmt"

	"github.com/messenger-go-team/messenger/pkg/messageattachments"
)

// messageAttachmentsSQL is evaluated in the message query's snapshot. The
// partial index on (message_id, position) serves each ordered lookup.
// Match the chat as well as the message ID, including data imported outside
// the normal Attach path, which already enforces this invariant.
const messageAttachmentsSQL = `(SELECT json_agg(json_build_object(
 'id', a.id, 'file_name', a.filename, 'media_type', a.content_type, 'size_bytes', a.size_bytes,
 'has_thumbnail', a.thumbnail_data IS NOT NULL
 ) ORDER BY a.position) FROM history.attachments a WHERE a.message_id=m.id AND a.chat_id=m.chat_id)`

type attachmentList []messageattachments.Metadata

func (a *attachmentList) Scan(src any) error {
	switch value := src.(type) {
	case []byte:
		return json.Unmarshal(value, a)
	case string:
		return json.Unmarshal([]byte(value), a)
	case nil:
		*a = nil
		return nil
	default:
		return fmt.Errorf("unexpected attachment list SQL type %T", src)
	}
}

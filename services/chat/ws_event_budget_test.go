package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/messenger-go-team/messenger/pkg/messageattachments"
)

func TestMessageNewWireBudget(t *testing.T) {
	// Use the real Chat envelope. Conservatively combine the longest MIME
	// with a thumbnail flag, whether or not that MIME has thumbnails today.
	var longest string
	for _, mime := range messageattachments.AllowedMediaTypes() {
		if len(mime) > len(longest) {
			longest = mime
		}
	}
	files := make([]messageattachments.Metadata, messageattachments.MaxCount)
	for i := range files {
		files[i] = messageattachments.Metadata{
			ID:       fmt.Sprintf("70000000-0000-4000-8000-%012d", i+1),
			FileName: strings.Repeat("&", 255), MediaType: longest,
			SizeBytes: wsMaxMessageSeq, HasThumbnail: true,
		}
	}
	ts := time.Date(9999, 12, 31, 23, 59, 59, 999999999, time.UTC)
	payload := wsNewPayload{
		wsAckPayload: wsAckPayload{
			ChatID: "20000000-0000-4000-8000-000000000001", ClientMsgID: sendTestClientID,
			MessageID: sendTestMessageID, Seq: wsMaxMessageSeq, CreatedAt: ts,
		},
		SenderID: "60000000-0000-4000-8000-000000000001",
		Body:     strings.Repeat("📎", 4096), Attachments: files,
	}
	event := newWSEnvelope("message.new", newWSEventID(), payload)
	event.TS = ts
	raw, err := json.Marshal(event)
	if err != nil {
		t.Fatal(err)
	}
	// encoding/json emits astral code points in UTF-8. Exercise the longer
	// equivalent JSON form as well, through the broker's actual byte guard.
	escaped := bytes.ReplaceAll(raw, []byte("📎"), []byte(`\ud83d\udcce`))
	const ceiling = 64 * 1024
	if len(escaped) > ceiling {
		t.Fatalf("escaped message.new: %d bytes, limit %d", len(escaped), ceiling)
	}
	boundary := append(escaped, bytes.Repeat([]byte(" "), ceiling-len(escaped))...)
	for _, wire := range [][]byte{raw, boundary} {
		if valid, _ := inspectRedisEvent(wire, ts); !valid {
			t.Fatalf("rejected message.new with %d bytes", len(wire))
		}
	}
	if valid, _ := inspectRedisEvent(append(boundary, ' '), ts); valid {
		t.Fatal("accepted a valid JSON envelope one byte over 64 KiB")
	}
}

// Package messageattachments defines the metadata exposed with a saved message.
package messageattachments

// MaxCount bounds both the gRPC request and the size of the WebSocket event.
const MaxCount = 9

// IsAllowedMediaType matches AttachmentMediaType in OpenAPI. This also keeps
// every saved attachment within the WebSocket event's metadata size budget.
func IsAllowedMediaType(mediaType string) bool {
	switch mediaType {
	case "image/jpeg", "image/png", "image/webp", "application/pdf", "text/plain":
		return true
	default:
		return false
	}
}

type Metadata struct {
	ID        string `json:"id"`
	FileName  string `json:"file_name"`
	MediaType string `json:"media_type"`
	SizeBytes int64  `json:"size_bytes"`
}

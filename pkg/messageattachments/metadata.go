// Package messageattachments defines the metadata exposed with a saved message.
package messageattachments

import "slices"

// MaxCount bounds both the gRPC request and the size of the WebSocket event.
const MaxCount = 9

// allowedMediaTypes matches AttachmentMediaType in OpenAPI. This also keeps
// every saved attachment within the WebSocket event's metadata size budget.
var allowedMediaTypes = []string{"image/jpeg", "image/png", "image/webp", "application/pdf", "text/plain"}

func AllowedMediaTypes() []string {
	return slices.Clone(allowedMediaTypes)
}

func IsAllowedMediaType(mediaType string) bool {
	return slices.Contains(allowedMediaTypes, mediaType)
}

type Metadata struct {
	ID           string `json:"id"`
	FileName     string `json:"file_name"`
	MediaType    string `json:"media_type"`
	SizeBytes    int64  `json:"size_bytes"`
	HasThumbnail bool   `json:"has_thumbnail,omitempty"`
}

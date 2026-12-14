package main

import (
	"fmt"
	"strconv"
)

const (
	defaultAttachmentFileBytes    = 10 << 20
	defaultAttachmentMessageBytes = 30 << 20
	maxJSONInteger                = 9007199254740991
)

type attachmentLimits struct {
	UploadsEnabled     bool     `json:"uploads_enabled"`
	MaxFilesPerMessage int      `json:"max_files_per_message"`
	MaxFileBytes       int64    `json:"max_file_bytes"`
	MaxMessageBytes    int64    `json:"max_message_bytes"`
	AllowedMediaTypes  []string `json:"allowed_media_types"`
}

func loadAttachmentLimits(value func(string, string) string) (attachmentLimits, error) {
	out := attachmentLimits{AllowedMediaTypes: []string{
		"image/jpeg", "image/png", "image/webp", "application/pdf", "text/plain",
	}}
	var err error
	out.UploadsEnabled, err = strconv.ParseBool(value("HISTORY_ATTACHMENTS_UPLOADS_ENABLED", "true"))
	if err != nil {
		return attachmentLimits{}, fmt.Errorf("invalid HISTORY_ATTACHMENTS_UPLOADS_ENABLED")
	}
	out.MaxFilesPerMessage, err = strconv.Atoi(value("HISTORY_ATTACHMENTS_MAX_FILES_PER_MESSAGE", "3"))
	if err != nil || out.MaxFilesPerMessage < 1 || out.MaxFilesPerMessage > 9 {
		return attachmentLimits{}, fmt.Errorf("invalid HISTORY_ATTACHMENTS_MAX_FILES_PER_MESSAGE")
	}
	out.MaxFileBytes, err = strconv.ParseInt(value("HISTORY_ATTACHMENTS_MAX_FILE_BYTES", strconv.Itoa(defaultAttachmentFileBytes)), 10, 64)
	if err != nil || out.MaxFileBytes < 1 || out.MaxFileBytes > maxJSONInteger {
		return attachmentLimits{}, fmt.Errorf("invalid HISTORY_ATTACHMENTS_MAX_FILE_BYTES")
	}
	out.MaxMessageBytes, err = strconv.ParseInt(value("HISTORY_ATTACHMENTS_MAX_MESSAGE_BYTES", strconv.Itoa(defaultAttachmentMessageBytes)), 10, 64)
	if err != nil || out.MaxMessageBytes < 1 || out.MaxMessageBytes > maxJSONInteger {
		return attachmentLimits{}, fmt.Errorf("invalid HISTORY_ATTACHMENTS_MAX_MESSAGE_BYTES")
	}
	return out, nil
}

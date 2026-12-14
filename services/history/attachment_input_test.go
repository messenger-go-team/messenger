package main

import (
	"io"
	"mime"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAttachmentFilename(t *testing.T) {
	for _, name := range []string{"отчёт.TXT", strings.Repeat("a", 251) + ".txt", "foo quote \".pdf"} {
		if !validAttachmentName(name) {
			t.Errorf("valid filename rejected: %q", name)
		}
		disposition := attachmentDisposition(name)
		media, params, err := mime.ParseMediaType(disposition)
		if err != nil || media != "attachment" || params["filename"] != name || !strings.Contains(disposition, "filename*=UTF-8''") {
			t.Errorf("unexpected disposition %q: parsed %q, err=%v", disposition, params["filename"], err)
		}
		for _, r := range disposition {
			if r < 32 || r > 126 {
				t.Errorf("unsafe header %q", disposition)
			}
		}
	}
	for _, name := range []string{"", strings.Repeat("а", 126) + ".txt", "../file.txt", "a\\file.txt", "a\r\n.txt", "a\x7f.txt", "a\u009f.txt", "a\xff.txt"} {
		if validAttachmentName(name) {
			t.Errorf("invalid filename accepted: %q", name)
		}
	}
}

func TestAttachmentSignaturesAndSplitUTF8(t *testing.T) {
	for _, tc := range []struct {
		name, bytes, want string
	}{
		{"f.JpG", "\xff\xd8\xff", "image/jpeg"},
		{"f.PNG", "\x89PNG\r\n\x1a\n", "image/png"},
		{"f.WebP", "RIFF\x00\x00\x00\x00WEBPVP8 ", "image/webp"},
		{"f.PDF", "%PDF-1.0", "application/pdf"},
		{"f.TXT", "текст", "text/plain"},
		{"f.jpg", "%PDF-1.0", ""},
		{"f.txt", "%PDF-1.0", ""},
		{"f.html", "<html>", ""},
	} {
		if got := attachmentMediaType(tc.name, []byte(tc.bytes)); got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
	payload := []byte(strings.Repeat("я😀", 200))
	body, media := attachmentTestBody(t, "кириллица.txt", payload, false)
	req := httptest.NewRequest("POST", "/", body)
	req.Header.Set("Content-Type", media)
	_, _, input, err := readAttachmentPart(httptest.NewRecorder(), req, defaultAttachmentFileBytes)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = input.Close() }()
	p := make([]byte, 1)
	for i, want := range payload {
		if n, err := input.Read(p); n != 1 || err != nil || p[0] != want {
			t.Fatalf("byte %d: n=%d, value=%x, err=%v", i, n, p[0], err)
		}
	}
	if n, err := input.Read(p); n != 0 || err != io.EOF {
		t.Fatalf("read at end: n=%d, err=%v", n, err)
	}
}

func TestAttachmentIndependentLimits(t *testing.T) {
	env := map[string]string{
		"HISTORY_ATTACHMENTS_UPLOADS_ENABLED":       "false",
		"HISTORY_ATTACHMENTS_MAX_FILES_PER_MESSAGE": "9",
		"HISTORY_ATTACHMENTS_MAX_FILE_BYTES":        "7",
		"HISTORY_ATTACHMENTS_MAX_MESSAGE_BYTES":     "3",
	}
	load := func() (attachmentLimits, error) {
		return loadAttachmentLimits(func(k, def string) string {
			if value, ok := env[k]; ok {
				return value
			}
			return def
		})
	}
	got, err := load()
	if err != nil || got.UploadsEnabled || got.MaxFilesPerMessage != 9 || got.MaxFileBytes != 7 || got.MaxMessageBytes != 3 {
		t.Fatalf("limits %+v: %v", got, err)
	}
	env["HISTORY_ATTACHMENTS_MAX_FILES_PER_MESSAGE"] = "10"
	if _, err := load(); err == nil {
		t.Fatal("configured more than nine files")
	}
}

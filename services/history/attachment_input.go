package main

import (
	"bufio"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"path"
	"strings"
	"unicode/utf8"
)

var (
	errAttachmentUpload = errors.New("invalid attachment upload")
	errAttachmentType   = errors.New("unsupported attachment type")
)

// Limit the multipart envelope separately without counting its headers or
// boundaries against the file limit. Do not rely on Content-Length.
const attachmentEnvelopeAllowance = 64 << 10

func readAttachmentPart(w http.ResponseWriter, r *http.Request, maxFileBytes int64) (name, kind string, input io.ReadCloser, err error) {
	media, _, parseErr := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if parseErr != nil || media != "multipart/form-data" {
		return "", "", nil, errAttachmentUpload
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxFileBytes+attachmentEnvelopeAllowance)
	form, err := r.MultipartReader()
	if err != nil {
		return "", "", nil, errAttachmentUpload
	}
	part, err := form.NextRawPart()
	if err != nil {
		return "", "", nil, attachmentMultipartError(err)
	}
	// Part.FileName strips path separators. Validate the original name instead.
	disposition, fields, err := mime.ParseMediaType(part.Header.Get("Content-Disposition"))
	name = fields["filename"]
	if err != nil || disposition != "form-data" || fields["name"] != "file" || !validAttachmentName(name) {
		return "", "", nil, errAttachmentUpload
	}
	reader := bufio.NewReader(part)
	preview, err := reader.Peek(512)
	if err != nil && err != io.EOF {
		return "", "", nil, attachmentMultipartError(err)
	}
	if len(preview) == 0 {
		return "", "", nil, errAttachmentUpload
	}
	kind = attachmentMediaType(name, preview)
	if kind == "" {
		return "", "", nil, errAttachmentType
	}
	return name, kind, &attachmentInput{reader: reader, form: form, body: r.Body, text: kind == "text/plain"}, nil
}

func validAttachmentName(name string) bool {
	if len(name) == 0 || len(name) > 255 || !utf8.ValidString(name) {
		return false
	}
	for _, r := range name {
		if r <= 0x1f || (r >= 0x7f && r <= 0x9f) || r == '/' || r == '\\' {
			return false
		}
	}
	return true
}

func attachmentMediaType(name string, preview []byte) string {
	want := ""
	switch strings.ToLower(path.Ext(name)) {
	case ".jpg", ".jpeg":
		want = "image/jpeg"
	case ".png":
		want = "image/png"
	case ".webp":
		want = "image/webp"
	case ".pdf":
		want = "application/pdf"
	case ".txt":
		want = "text/plain"
	}
	actual := http.DetectContentType(preview)
	if want == "text/plain" {
		switch actual {
		case "image/jpeg", "image/png", "image/webp", "application/pdf":
			return ""
		}
		// UTF-8/NUL validation is streaming and checks every byte. The
		// generic HTTP sniffer is not the definition of allowed plaintext.
		return want
	}
	if want != "" && actual == want {
		return want
	}
	return ""
}

func attachmentMultipartError(err error) error {
	var large *http.MaxBytesError
	if errors.As(err, &large) {
		return err
	}
	return errAttachmentUpload
}

type attachmentInput struct {
	reader *bufio.Reader
	form   *multipart.Reader
	body   io.Closer
	text   bool
	tail   [utf8.UTFMax]byte
	nTail  int
	end    error
}

func (in *attachmentInput) Close() error { return in.body.Close() }

func (in *attachmentInput) Read(p []byte) (int, error) {
	if in.end != nil {
		return 0, in.end
	}
	n, err := in.reader.Read(p)
	if in.text && (!in.validUTF8(p[:n]) || (err == io.EOF && in.nTail != 0)) {
		in.end = errAttachmentType
		return n, in.end
	}
	if err != nil {
		in.end = attachmentMultipartError(err)
		if err == io.EOF {
			// This validation must happen before the Store considers the
			// upload complete; a second part rolls back the partial file.
			_, nextErr := in.form.NextRawPart()
			if nextErr == io.EOF {
				in.end = io.EOF
			} else {
				in.end = attachmentMultipartError(nextErr)
			}
		}
		return n, in.end
	}
	return n, nil
}

func (in *attachmentInput) validUTF8(p []byte) bool {
	if in.nTail != 0 {
		for len(p) > 0 && !utf8.FullRune(in.tail[:in.nTail]) {
			in.tail[in.nTail] = p[0]
			in.nTail++
			p = p[1:]
		}
		if !utf8.FullRune(in.tail[:in.nTail]) {
			return true
		}
		r, n := utf8.DecodeRune(in.tail[:in.nTail])
		if r == 0 || n != in.nTail {
			return false
		}
		in.nTail = 0
	}
	for len(p) != 0 {
		if !utf8.FullRune(p) {
			in.nTail = copy(in.tail[:], p)
			return true
		}
		r, n := utf8.DecodeRune(p)
		if r == 0 || (r == utf8.RuneError && n == 1) {
			return false
		}
		p = p[n:]
	}
	return true
}

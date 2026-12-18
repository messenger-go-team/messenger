package main

import (
	"context"
	"errors"
	"io"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/attachments"
	"github.com/messenger-go-team/messenger/services/history/internal/chats"
)

const (
	attachmentUploadReadTimeout     = 2 * time.Minute
	attachmentUploadResponseTimeout = 15 * time.Second
)

var (
	errAttachmentPath     = errors.New("invalid attachment path")
	errAttachmentDisabled = errors.New("new attachment uploads are disabled")
	errAttachmentMissing  = errors.New("attachment not found")
)

type attachmentStore interface {
	CheckUpload(context.Context, string, string) error
	AcquireUploadWriter(context.Context) (*attachments.UploadWriter, error)
	OpenDownload(context.Context, string, string, string) (attachments.Metadata, io.ReadCloser, error)
	GetThumbnail(context.Context, string, string, string) (string, []byte, error)
}

type attachmentHTTP struct {
	store  attachmentStore
	limits attachmentLimits
}

type attachmentResponse struct {
	ID           string `json:"id"`
	FileName     string `json:"file_name"`
	MediaType    string `json:"media_type"`
	Size         int64  `json:"size_bytes"`
	HasThumbnail bool   `json:"has_thumbnail,omitempty"`
}

type attachmentUploadResponse struct {
	Attachment attachmentResponse `json:"attachment"`
	ExpiresAt  time.Time          `json:"expires_at"`
}

func attachmentRoutes(register func(string, http.Handler), store attachmentStore, limits attachmentLimits, verifier *jwtauth.Verifier) {
	api := attachmentHTTP{store: store, limits: limits}
	handle := func(pattern string, fn func(http.ResponseWriter, *http.Request, string) error) {
		register(pattern, verifier.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			identity, _ := jwtauth.FromContext(r.Context())
			if err := fn(w, r, identity.UserID); err != nil && r.Context().Err() == nil {
				writeAttachmentError(w, r, err)
			}
		})))
	}
	handle("GET /attachments/limits", func(w http.ResponseWriter, _ *http.Request, _ string) error {
		writeChatJSON(w, http.StatusOK, api.limits)
		return nil
	})
	handle("POST /chats/{chat_id}/attachments", api.upload)
	handle("GET /chats/{chat_id}/attachments/{attachment_id}", api.download)
	handle("GET /chats/{chat_id}/attachments/{attachment_id}/thumbnail", api.thumbnail)
}

// Replace the ordinary History deadlines only on this authenticated route.
// The response deadline leaves room to finish storage and send JSON after reading.
func attachmentUploadDeadline(w http.ResponseWriter) (time.Time, error) {
	controller := http.NewResponseController(w)
	readUntil := time.Now().Add(attachmentUploadReadTimeout)
	writeUntil := readUntil.Add(attachmentUploadResponseTimeout)
	// Some in-process writers (such as httptest.ResponseRecorder) have no connection.
	if err := controller.SetReadDeadline(readUntil); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return time.Time{}, err
	}
	if err := controller.SetWriteDeadline(writeUntil); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return time.Time{}, err
	}
	return writeUntil, nil
}

func (api attachmentHTTP) upload(w http.ResponseWriter, r *http.Request, user string) error {
	chat, err := chats.NormalizeID(r.PathValue("chat_id"))
	if err != nil {
		return errAttachmentUpload
	}
	if err = api.store.CheckUpload(r.Context(), chat, user); err != nil {
		return err
	}
	if !api.limits.UploadsEnabled {
		return errAttachmentDisabled
	}
	// Read just the multipart headers and the type preview under the ordinary
	// deadline. A client that hasn't begun the file can't occupy a writer.
	name, kind, input, err := readAttachmentPart(w, r, api.limits.MaxFileBytes)
	if err != nil {
		return err
	}
	writer, err := api.store.AcquireUploadWriter(r.Context())
	if err != nil {
		return err
	}
	defer func() { _ = writer.Close() }()
	deadline, err := attachmentUploadDeadline(w)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithDeadline(r.Context(), deadline)
	defer cancel()
	r = r.WithContext(ctx)
	reserve := api.limits.MaxFileBytes
	if r.ContentLength > 0 {
		// The entire HTTP body includes the file and its multipart framing, so
		// a known length is an upper bound, not a trusted file size.
		reserve = min(reserve, r.ContentLength)
	}
	// The store owns input (including cancellation) and checks actual bytes
	// one past the reservation rather than accepting a declared file size.
	meta, err := writer.Upload(ctx, chat, user, name, kind, reserve, input)
	if err != nil {
		return err
	}
	writeChatJSON(w, http.StatusCreated, attachmentUploadResponse{
		Attachment: attachmentResponse{ID: meta.ID, FileName: meta.Filename, MediaType: meta.ContentType, Size: meta.Size, HasThumbnail: meta.HasThumbnail},
		ExpiresAt:  meta.ExpiresAt.UTC(),
	})
	return nil
}

func (api attachmentHTTP) download(w http.ResponseWriter, r *http.Request, user string) error {
	chat, chatErr := chats.NormalizeID(r.PathValue("chat_id"))
	id, idErr := chats.NormalizeID(r.PathValue("attachment_id"))
	if chatErr != nil || idErr != nil {
		return errAttachmentPath
	}
	meta, data, err := api.store.OpenDownload(r.Context(), chat, user, id)
	if errors.Is(err, chats.ErrNotFound) {
		return errAttachmentMissing
	}
	if err != nil {
		return err
	}
	defer func() { _ = data.Close() }()
	header := w.Header()
	header.Set("Content-Disposition", attachmentDisposition(meta.Filename))
	header.Set("Content-Type", "application/octet-stream")
	header.Set("X-Content-Type-Options", "nosniff")
	header.Set("Content-Length", strconv.FormatInt(meta.Size, 10))
	w.WriteHeader(http.StatusOK)
	if _, err := io.CopyN(w, data, meta.Size); err != nil {
		// Once headers are committed only an aborted response accurately
		// reports a partially written download.
		panic(http.ErrAbortHandler)
	}
	return nil
}

func (api attachmentHTTP) thumbnail(w http.ResponseWriter, r *http.Request, user string) error {
	chat, chatErr := chats.NormalizeID(r.PathValue("chat_id"))
	id, idErr := chats.NormalizeID(r.PathValue("attachment_id"))
	if chatErr != nil || idErr != nil {
		return errAttachmentPath
	}
	kind, data, err := api.store.GetThumbnail(r.Context(), chat, user, id)
	if errors.Is(err, chats.ErrNotFound) {
		return errAttachmentMissing
	}
	if err != nil {
		return err
	}
	header := w.Header()
	header.Set("Content-Type", kind)
	header.Set("Content-Disposition", "inline")
	header.Set("X-Content-Type-Options", "nosniff")
	header.Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	if _, err := w.Write(data); err != nil {
		panic(http.ErrAbortHandler)
	}
	return nil
}

func attachmentDisposition(name string) string {
	if !validAttachmentName(name) {
		name = "file"
	}
	fallback := name
	for _, r := range name {
		if r > 0x7e {
			fallback = "file"
			switch ext := strings.ToLower(path.Ext(name)); ext {
			case ".jpg", ".jpeg", ".png", ".webp", ".pdf", ".txt":
				fallback += ext
			}
			break
		}
	}
	var encoded strings.Builder
	const hex = "0123456789ABCDEF"
	for _, b := range []byte(name) {
		switch {
		case b >= 'a' && b <= 'z', b >= 'A' && b <= 'Z', b >= '0' && b <= '9',
			b == '.', b == '-', b == '_', b == '~':
			encoded.WriteByte(b)
		default:
			encoded.WriteByte('%')
			encoded.WriteByte(hex[b>>4])
			encoded.WriteByte(hex[b&0xf])
		}
	}
	return mime.FormatMediaType("attachment", map[string]string{"filename": fallback}) +
		"; filename*=UTF-8''" + encoded.String()
}

func writeAttachmentError(w http.ResponseWriter, r *http.Request, err error) {
	status, code, message := http.StatusServiceUnavailable, "service_unavailable", "Сервис временно недоступен."
	var envelope *http.MaxBytesError
	switch {
	case errors.Is(err, attachments.ErrUploadBusy):
		code, message = "attachment_upload_busy", "Все слоты загрузки заняты. Повторите попытку позже."
		w.Header().Set("Retry-After", "1")
		if r.ProtoMajor == 1 {
			// A rejected reader did not consume the body; do not make HTTP/1
			// drain it before sending the retryable response.
			w.Header().Set("Connection", "close")
		}
	case errors.Is(err, errAttachmentDisabled):
		code, message = "attachment_uploads_disabled", "Загрузка новых файлов временно отключена."
	case errors.Is(err, attachments.ErrQuota):
		status, code, message = 507, "attachment_storage_exhausted", "Недостаточно места для загрузки файла."
	case errors.Is(err, attachments.ErrTooLarge), errors.As(err, &envelope):
		status, code, message = 413, "attachment_too_large", "Файл превышает максимальный размер."
	case errors.Is(err, errAttachmentType):
		status, code, message = 415, "unsupported_attachment_type", "Формат файла не поддерживается."
	case errors.Is(err, errAttachmentUpload), errors.Is(err, chats.ErrInvalid):
		status, code, message = 422, "invalid_attachment_upload", "Требуется один непустой файл с допустимым именем."
	case errors.Is(err, errAttachmentPath):
		status, code, message = 422, "invalid_attachment_path", "Некорректный идентификатор чата или вложения."
	case errors.Is(err, errAttachmentMissing):
		status, code, message = 404, "attachment_not_found", "Вложение не найдено."
	case errors.Is(err, chats.ErrForbidden):
		status, code, message = 403, "chat_membership_required", "Доступ разрешён только участникам чата."
	case errors.Is(err, chats.ErrNotFound):
		status, code, message = 404, "not_found", "Запрошенный чат не найден."
	default:
		loggerFromContext(r.Context()).ErrorContext(r.Context(), "attachment operation failed")
	}
	writeChatJSON(w, status, map[string]string{"code": code, "message": message, "request_id": w.Header().Get("X-Request-ID")})
}

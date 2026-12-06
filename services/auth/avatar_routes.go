package main

import (
	"context"
	"errors"
	"io"
	"mime"
	"net/http"

	"github.com/messenger-go-team/messenger/services/auth/internal/auth"
)

type avatarRepository interface {
	ReplaceAvatar(context.Context, string, auth.Avatar) (string, error)
}

type avatarAPI struct {
	repo  avatarRepository
	slots chan struct{}
}

func newAvatarHandler(repo avatarRepository) http.Handler {
	api := avatarAPI{repo: repo, slots: make(chan struct{}, 4)}
	return http.HandlerFunc(api.replace)
}

func (api avatarAPI) replace(w http.ResponseWriter, r *http.Request) {
	contentType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || contentType != auth.AvatarJPEG && contentType != auth.AvatarPNG {
		writeAvatarError(w, r, http.StatusUnsupportedMediaType, "unsupported_media_type", "Загрузите JPEG или PNG.")
		return
	}
	if r.ContentLength > auth.MaxAvatarBytes {
		writeAvatarTooLarge(w, r)
		return
	}

	// Uploaded bytes and decoded images are bounded independently of ordinary
	// Auth operations. Do not start unbounded decode work or queue requests.
	select {
	case api.slots <- struct{}{}:
		defer func() { <-api.slots }()
	default:
		writeAvatarError(w, r, http.StatusServiceUnavailable, "avatar_upload_busy", "Сервис загрузки занят. Повторите попытку.")
		return
	}

	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, auth.MaxAvatarBytes))
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		writeAvatarTooLarge(w, r)
		return
	}
	if err != nil {
		writeAuthError(w, r, &auth.ValidationError{
			Details: []auth.FieldError{{Field: "body", Reason: "Не удалось прочитать запрос."}},
		})
		return
	}

	avatar, err := auth.NormalizeAvatar(contentType, raw)
	if err != nil {
		writeAuthError(w, r, err)
		return
	}

	version, err := api.repo.ReplaceAvatar(r.Context(), identityID(r), avatar)
	if err != nil {
		writeAuthError(w, r, err)
		return
	}
	writeJSON(w, r, http.StatusOK, map[string]string{"avatar_version": version})
}

func writeAvatarTooLarge(w http.ResponseWriter, r *http.Request) {
	writeAvatarError(w, r, http.StatusRequestEntityTooLarge, "payload_too_large", "Размер файла превышает 2 МиБ.")
}

func writeAvatarError(w http.ResponseWriter, r *http.Request, status int, code, message string) {
	writeJSON(w, r, status, map[string]string{
		"code": code, "message": message, "request_id": w.Header().Get("X-Request-ID"),
	})
}

package main

import (
	"context"
	"errors"
	"io"
	"mime"
	"net/http"
	"strconv"
	"time"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/auth/internal/auth"
)

type avatarRepository interface {
	ReplaceAvatar(context.Context, string, auth.Avatar) (string, error)
	DeleteAvatar(context.Context, string) error
}

type avatarAPI struct {
	repo  avatarRepository
	slots chan struct{}
}

func registerAvatarRoutes(mux *http.ServeMux, verifier *jwtauth.Verifier, repo interface {
	avatarRepository
	avatarReader
}) {
	mux.Handle("PUT /me/avatar", verifier.Middleware(newAvatarHandler(repo)))
	mux.Handle("DELETE /me/avatar", verifier.Middleware(newAvatarDeleteHandler(repo)))
	mux.Handle("GET /users/{user_id}/avatar", verifier.Middleware(newAvatarReadHandler(repo)))
}

func newAvatarHandler(repo avatarRepository) http.Handler {
	api := avatarAPI{repo: repo, slots: make(chan struct{}, 4)}
	return http.HandlerFunc(api.replace)
}

func newAvatarDeleteHandler(repo avatarRepository) http.Handler {
	api := avatarAPI{repo: repo}
	return http.HandlerFunc(api.remove)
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

func (api avatarAPI) remove(w http.ResponseWriter, r *http.Request) {
	err := api.repo.DeleteAvatar(r.Context(), identityID(r))
	if errors.Is(err, auth.ErrAvatarNotFound) {
		writeAvatarError(w, r, http.StatusNotFound, "avatar_not_found", "Фото пользователя не найдено.")
		return
	}
	if err != nil {
		writeAuthError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func writeAvatarTooLarge(w http.ResponseWriter, r *http.Request) {
	writeAvatarError(w, r, http.StatusRequestEntityTooLarge, "payload_too_large", "Размер файла превышает 2 МиБ.")
}

func writeAvatarError(w http.ResponseWriter, r *http.Request, status int, code, message string) {
	writeJSON(w, r, status, map[string]string{
		"code": code, "message": message, "request_id": w.Header().Get("X-Request-ID"),
	})
}

type avatarReader interface {
	ReadAvatar(ctx context.Context, viewer, owner string) (auth.Avatar, string, error)
}

func newAvatarReadHandler(repo avatarReader) http.Handler {
	// Bound both active transfers and the waiting queue. A screen can burst
	// several requests without exhausting Auth's shared pool.
	admitted := make(chan struct{}, 32)
	slots := make(chan struct{}, 8)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		owner, err := auth.NormalizeUserID(r.PathValue("user_id"))
		if err != nil {
			writeAuthError(w, r, &auth.ValidationError{
				Details: []auth.FieldError{{Field: "user_id", Reason: "Ожидается UUID пользователя."}},
			})
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if avatarReadStopped(ctx, w, r) {
			return
		}
		select {
		case admitted <- struct{}{}:
			defer func() { <-admitted }()
		default:
			writeAvatarReadBusy(w, r)
			return
		}

		wait := time.NewTimer(250 * time.Millisecond)
		defer wait.Stop()
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		case <-ctx.Done():
			avatarReadStopped(ctx, w, r)
			return
		case <-wait.C:
			writeAvatarReadBusy(w, r)
			return
		}
		if avatarReadStopped(ctx, w, r) {
			return
		}
		avatar, version, err := repo.ReadAvatar(ctx, identityID(r), owner)
		if avatarReadStopped(ctx, w, r) {
			return
		}
		if errors.Is(err, auth.ErrAvatarNotFound) {
			writeAvatarError(w, r, http.StatusNotFound, "avatar_not_found", "Фото пользователя не найдено.")
			return
		}
		if err != nil {
			writeAuthError(w, r, err)
			return
		}

		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Content-Type", avatar.ContentType)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Length", strconv.Itoa(len(avatar.Content)))
		w.Header().Set("Avatar-Version", version)
		if _, err := w.Write(avatar.Content); err != nil {
			loggerFromContext(r.Context()).DebugContext(r.Context(), "write avatar response failed", "error", err)
		}
	})
}

func avatarReadStopped(ctx context.Context, w http.ResponseWriter, r *http.Request) bool {
	switch ctx.Err() {
	case context.DeadlineExceeded:
		if r.Context().Err() != context.Canceled {
			writeAvatarReadBusy(w, r)
		}
	case context.Canceled:
	default:
		return false
	}
	return true
}

func writeAvatarReadBusy(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Retry-After", "1")
	writeAvatarError(w, r, http.StatusServiceUnavailable, "avatar_read_busy", "Сервис выдачи фото занят. Повторите попытку.")
}

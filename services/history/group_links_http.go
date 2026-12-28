package main

import (
	"context"
	"encoding/json/jsontext"
	json "encoding/json/v2"
	"errors"
	"mime"
	"net/http"
	"strings"
	"time"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"github.com/messenger-go-team/messenger/services/history/internal/groups"
)

// The JWT middleware writes its own Cache-Control. Enforce the contract even
// on its early 401; subsequent handlers cannot accidentally loosen it.
type groupLinkResponseWriter struct{ http.ResponseWriter }

func (w groupLinkResponseWriter) WriteHeader(status int) {
	w.Header().Set("Cache-Control", "private, no-store")
	w.ResponseWriter.WriteHeader(status)
}
func (w groupLinkResponseWriter) Write(data []byte) (int, error) {
	w.Header().Set("Cache-Control", "private, no-store")
	return w.ResponseWriter.Write(data)
}
func (w groupLinkResponseWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

type groupLinkAction func(context.Context, http.ResponseWriter, *http.Request, string, string)

func groupLinkHandler(routes *historyHTTPRoutes, verifier *jwtauth.Verifier, invalidChat func(http.ResponseWriter)) func(string, bool, groupLinkAction) {
	return func(pattern string, withChat bool, action groupLinkAction) {
		protected := verifier.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			chat := ""
			if withChat {
				var err error
				chat, err = chats.NormalizeID(r.PathValue("chat_id"))
				if err != nil {
					invalidChat(w)
					return
				}
			}
			viewer, _ := jwtauth.FromContext(r.Context())
			ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
			defer cancel()
			action(ctx, w, r, viewer.UserID, chat)
		}))
		routes.handle(pattern, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "private, no-store")
			protected.ServeHTTP(groupLinkResponseWriter{w}, r)
		}))
	}
}

func groupLinkRoutes(routes *historyHTTPRoutes, repo groups.LinkRepository, verifier *jwtauth.Verifier) {
	handle := groupLinkHandler(routes, verifier, func(w http.ResponseWriter) {
		writeGroupError(w, 422, "invalid_group_id", "Передайте корректный идентификатор группы.")
	})
	handle("GET /groups/link", false, func(ctx context.Context, w http.ResponseWriter, r *http.Request, user, _ string) {
		token, ok := groupLinkToken(r)
		if !ok {
			writeLinkError(w, r, groups.ErrNotFound)
			return
		}
		result, err := repo.ResolveGroupLink(ctx, user, token)
		if err != nil {
			writeLinkError(w, r, err)
			return
		}
		writeChatJSON(w, 200, result)
	})
	handle("GET /groups/{chat_id}/link", true, func(ctx context.Context, w http.ResponseWriter, r *http.Request, user, chat string) {
		result, err := repo.GetGroupLink(ctx, user, chat)
		if err != nil {
			writeLinkError(w, r, err)
			return
		}
		writeChatJSON(w, 200, result)
	})
	handle("POST /groups/{chat_id}/link", true, func(ctx context.Context, w http.ResponseWriter, r *http.Request, user, chat string) {
		expected, ok := readLinkRevision(w, r)
		if !ok {
			writeGroupError(w, 422, "invalid_group_link_request", "Передайте ожидаемую ревизию ссылки.")
			return
		}
		result, err := repo.RotateGroupLink(ctx, user, chat, expected)
		if err != nil {
			writeLinkError(w, r, err)
			return
		}
		writeChatJSON(w, 200, result)
	})
	handle("POST /groups/{chat_id}/join", true, func(ctx context.Context, w http.ResponseWriter, r *http.Request, user, chat string) {
		keys := r.Header.Values("Idempotency-Key")
		if len(keys) != 1 || !inviteKeyPattern.MatchString(keys[0]) {
			writeGroupError(w, 422, "invalid_idempotency_key", "Передайте один ключ UUID v4.")
			return
		}
		token, ok := groupLinkToken(r)
		if !ok {
			writeLinkError(w, r, groups.ErrNotFound)
			return
		}
		item, created, err := repo.JoinGroupLink(ctx, user, chat, strings.ToLower(keys[0]), token)
		if err != nil {
			writeLinkError(w, r, err)
			return
		}
		status := http.StatusOK
		if created {
			status = http.StatusCreated
		}
		writeChatJSON(w, status, item)
	})
}
func groupLinkToken(r *http.Request) ([]byte, bool) {
	values := r.Header.Values("X-Group-Link")
	if len(values) != 1 {
		return nil, false
	}
	return groups.ParseLinkToken(values[0])
}
func readLinkRevision(w http.ResponseWriter, r *http.Request) (*string, bool) {
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" {
		return nil, false
	}
	// The raw field distinguishes explicit null from an absent field.
	var req struct {
		Expected jsontext.Value `json:"expected_revision"`
	}
	if json.UnmarshalRead(http.MaxBytesReader(w, r.Body, 1<<20), &req, json.RejectUnknownMembers(true)) != nil || len(req.Expected) == 0 {
		return nil, false
	}
	if req.Expected.Kind() == 'n' {
		return nil, true
	}
	if req.Expected.Kind() != '"' {
		return nil, false
	}
	var revision string
	if json.Unmarshal(req.Expected, &revision) != nil {
		return nil, false
	}
	normalized, err := chats.NormalizeID(revision)
	if err != nil {
		return nil, false
	}
	return &normalized, true
}
func writeLinkError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, groups.ErrNotFound):
		writeGroupError(w, 404, "group_not_found", "Группа недоступна.")
	case errors.Is(err, groups.ErrOwnerRequired):
		writeGroupError(w, 403, "group_owner_required", "Действие доступно только владельцу группы.")
	case errors.Is(err, groups.ErrTypeConflict):
		writeGroupError(w, 409, "group_type_conflict", "Маршрут предназначен для открытой группы.")
	case errors.Is(err, groups.ErrLinkRevision):
		writeGroupError(w, 409, "group_link_revision_conflict", "Ссылка изменилась.")
	case errors.Is(err, groups.ErrJoinStale):
		writeGroupError(w, 409, "group_join_stale", "Период участия завершён.")
	default:
		groupUnavailable(w, r)
	}
}

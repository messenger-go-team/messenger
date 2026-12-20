package main

import (
	"context"
	json "encoding/json/v2"
	"errors"
	"mime"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"github.com/messenger-go-team/messenger/services/history/internal/groups"
)

const (
	groupMembersPath      = "/chats/groups/{chat_id}/members"
	groupMemberPeriodPath = groupMembersPath + "/{membership_id}"
)

var inviteKeyPattern = regexp.MustCompile(`^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-4[0-9A-Fa-f]{3}-[89ABab][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12}$`)
var inviteUsernamePattern = regexp.MustCompile(`^[A-Za-z0-9_]{3,32}$`)

func groupMembershipRoutes(routes *historyHTTPRoutes, service groups.MembershipService, verifier *jwtauth.Verifier) {
	handle := func(pattern string, action func(context.Context, http.ResponseWriter, *http.Request, string, string)) {
		routes.handleMembership(pattern, verifier.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			chat, err := chats.NormalizeID(r.PathValue("chat_id"))
			if err != nil {
				writeGroupError(w, 422, "invalid_group_id", "Передайте корректный идентификатор группы.")
				return
			}
			viewer, _ := jwtauth.FromContext(r.Context())
			ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
			defer cancel()
			action(ctx, w, r, viewer.UserID, chat)
		})))
	}

	handle("GET "+groupMembersPath, func(ctx context.Context, w http.ResponseWriter, r *http.Request, viewer, chat string) {
		members, err := service.List(ctx, viewer, chat)
		if err != nil {
			writeMembershipResult(w, r, err)
			return
		}
		writeChatJSON(w, http.StatusOK, members)
	})
	handle("POST "+groupMembersPath, func(ctx context.Context, w http.ResponseWriter, r *http.Request, viewer, chat string) {
		keys := r.Header.Values("Idempotency-Key")
		if len(keys) != 1 || !inviteKeyPattern.MatchString(keys[0]) {
			writeGroupError(w, 422, "invalid_idempotency_key", "Передайте один ключ UUID v4.")
			return
		}
		var req struct {
			Username *string `json:"username"`
		}
		media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || media != "application/json" ||
			json.UnmarshalRead(http.MaxBytesReader(w, r.Body, 1<<20), &req, json.RejectUnknownMembers(true)) != nil ||
			req.Username == nil {
			writeGroupError(w, 422, "invalid_group_request", "Проверьте структуру запроса.")
			return
		}
		if !inviteUsernamePattern.MatchString(*req.Username) {
			writeGroupError(w, 422, "invalid_group_username", "Проверьте формат username.")
			return
		}
		err = service.Add(ctx, viewer, chat, strings.ToLower(keys[0]), strings.ToLower(*req.Username))
		writeMembershipResult(w, r, err)
	})
	handle("DELETE "+groupMemberPeriodPath, func(ctx context.Context, w http.ResponseWriter, r *http.Request, viewer, chat string) {
		membership, err := chats.NormalizeID(r.PathValue("membership_id"))
		if err != nil {
			writeGroupError(w, 422, "invalid_membership_id", "Передайте корректный идентификатор периода.")
			return
		}
		writeMembershipResult(w, r, service.End(ctx, viewer, chat, membership))
	})
}

func writeMembershipResult(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case err == nil:
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
	case errors.Is(err, groups.ErrNotFound):
		writeGroupError(w, 404, "group_not_found", "Группа или период участия недоступны.")
	case errors.Is(err, groups.ErrOwnerRequired):
		writeGroupError(w, 403, "group_owner_required", "Действие доступно только владельцу группы.")
	case errors.Is(err, groups.ErrTypeConflict):
		writeGroupError(w, 409, "group_type_conflict", "Маршрут предназначен для закрытой группы.")
	case errors.Is(err, groups.ErrKeyConflict):
		writeGroupError(w, 409, "idempotency_conflict", "Ключ уже использован для другой команды.")
	case errors.Is(err, groups.ErrUserNotFound):
		writeGroupError(w, 422, "group_user_not_found", "Пользователь не найден.")
	case errors.Is(err, groups.ErrOwnerExitPending):
		writeGroupError(w, 503, "service_unavailable", "Выход владельца пока недоступен.")
	default:
		groupUnavailable(w, r)
	}
}

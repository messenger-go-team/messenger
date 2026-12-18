package main

import (
	"context"
	json "encoding/json/v2"
	"errors"
	"mime"
	"net/http"
	"time"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/groups"
)

func groupRoutes(routes *historyHTTPRoutes, service groups.Service, verifier *jwtauth.Verifier) {
	routes.handle("POST /chats/groups", verifier.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		req, ok := readCreateGroup(w, r)
		if !ok {
			writeGroupError(w, 422, "invalid_group_request", "Проверьте структуру запроса.")
			return
		}
		viewer, _ := jwtauth.FromContext(r.Context())
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()
		item, err := service.Create(ctx, viewer.UserID, *req.Type, *req.Title)
		switch {
		case errors.Is(err, groups.ErrType):
			writeGroupError(w, 422, "invalid_group_type", "Выберите открытый или закрытый тип.")
		case errors.Is(err, groups.ErrTitle):
			writeGroupError(w, 422, "invalid_group_title", "Укажите допустимое название группы.")
		case err != nil:
			groupUnavailable(w, r)
		default:
			writeChatJSON(w, http.StatusCreated, item)
		}
	})))
	routes.handle("GET /chats/groups", verifier.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		viewer, _ := jwtauth.FromContext(r.Context())
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()
		items, err := service.List(ctx, viewer.UserID)
		if err != nil {
			groupUnavailable(w, r)
			return
		}
		writeChatJSON(w, http.StatusOK, struct {
			Groups []groups.Item `json:"groups"`
		}{Groups: items})
	})))
}

type createGroupRequest struct {
	Type  *string `json:"type"`
	Title *string `json:"title"`
}

func readCreateGroup(w http.ResponseWriter, r *http.Request) (createGroupRequest, bool) {
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" {
		return createGroupRequest{}, false
	}
	// json/v2 rejects invalid Unicode, duplicates, and mismatched field names.
	// Pointers distinguish a missing or null field from an empty string.
	var req createGroupRequest
	err = json.UnmarshalRead(http.MaxBytesReader(w, r.Body, 1<<20), &req, json.RejectUnknownMembers(true))
	return req, err == nil && req.Type != nil && req.Title != nil
}

func groupUnavailable(w http.ResponseWriter, r *http.Request) {
	loggerFromContext(r.Context()).ErrorContext(r.Context(), "group operation failed")
	writeGroupError(w, http.StatusServiceUnavailable, "service_unavailable", "Сервис временно недоступен.")
}

func writeGroupError(w http.ResponseWriter, status int, code, message string) {
	writeChatJSON(w, status, map[string]string{
		"code": code, "message": message, "request_id": w.Header().Get("X-Request-ID"),
	})
}

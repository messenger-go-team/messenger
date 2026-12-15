package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"github.com/messenger-go-team/messenger/services/history/internal/push"
)

func pushRoutes(register func(string, http.Handler), svc *push.Service, verifier *jwtauth.Verifier, publicKey string) {
	h := verifier.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		id, _ := jwtauth.FromContext(r.Context())
		if r.URL.RawQuery != "" {
			writeChatError(w, r, chats.ErrInvalid)
			return
		}
		if r.Method == http.MethodGet || r.Method == http.MethodHead {
			hashes := []string{}
			if publicKey != "" && id.SessionID != "" {
				ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
				defer cancel()
				var err error
				hashes, err = svc.EndpointHashes(ctx, id.UserID, id.SessionID)
				if err != nil {
					writeChatError(w, r, chats.ErrUnavailable)
					return
				}
			}
			writeChatJSON(w, http.StatusOK, map[string]any{"enabled": publicKey != "", "public_key": publicKey, "endpoint_hashes": hashes})
			return
		}
		if id.SessionID == "" {
			writeChatError(w, r, chats.ErrIdentity)
			return
		}
		if publicKey == "" && r.Method != http.MethodDelete {
			writeChatError(w, r, chats.ErrUnavailable)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 4096)
		names := []string{"endpoint"}
		if r.Method == http.MethodPut {
			names = append(names, "keys")
		}
		fields, err := readLaterFields(w, r, names...)
		var sub push.Subscription
		if err != nil || json.Unmarshal(fields["endpoint"], &sub.Endpoint) != nil || !push.ValidEndpoint(sub.Endpoint) {
			writeChatError(w, r, chats.ErrInvalid)
			return
		}
		ctx, stop := context.WithTimeout(r.Context(), 5*time.Second)
		defer stop()
		if r.Method == http.MethodDelete {
			err = svc.Unsubscribe(ctx, id.UserID, id.SessionID, sub.Endpoint)
		} else {
			if json.Unmarshal(fields["keys"], &sub.Keys) != nil || !push.Valid(sub) {
				writeChatError(w, r, chats.ErrInvalid)
				return
			}
			err = svc.Subscribe(ctx, id.UserID, id.SessionID, sub)
		}
		switch {
		case errors.Is(err, push.ErrConflict):
			writeChatJSON(w, http.StatusConflict, map[string]string{"code": "subscription_conflict", "message": "Подписка недоступна.", "request_id": w.Header().Get("X-Request-ID")})
		case errors.Is(err, push.ErrSession):
			writeChatError(w, r, chats.ErrIdentity)
		case err != nil:
			writeChatError(w, r, chats.ErrUnavailable)
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	for _, method := range []string{"GET", "PUT", "DELETE"} {
		register(method+" /notifications/push", h)
	}
}

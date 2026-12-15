package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
)

type pushSessions interface {
	PushSessionActive(context.Context, string, string) (bool, error)
}

var pushUUID = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

// Private service-to-service endpoint. The URL and logs must not include
// account or session IDs. Only a definitive 204 authorizes a push.
func pushSessionHandler(repo pushSessions, secret string) http.Handler {
	return internalAuthorization(secret, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			User    string `json:"user_id"`
			Session string `json:"session_id"`
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512))
		dec.DisallowUnknownFields()
		if dec.Decode(&body) != nil || dec.Decode(new(any)) != io.EOF || !pushUUID.MatchString(body.User) || !pushUUID.MatchString(body.Session) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		ok, err := repo.PushSessionActive(r.Context(), body.User, body.Session)
		switch {
		case err != nil:
			w.WriteHeader(http.StatusServiceUnavailable)
		case !ok:
			w.WriteHeader(http.StatusGone)
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	}))
}

package main

import (
	"bytes"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/auth/internal/auth"
)

const maxPrivacyBody = 4096

func registerPrivacyRoutes(mux *http.ServeMux, service *auth.Privacy, verifier *jwtauth.Verifier, secret string) {
	mux.Handle("GET /auth/privacy/incoming-messages", verifier.PrivateMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		policy, err := service.IncomingMessagePolicy(r.Context(), identityID(r))
		if err != nil {
			writeAuthError(w, r, err)
			return
		}
		writeJSON(w, r, http.StatusOK, policy)
	})))
	mux.Handle("PUT /auth/privacy/incoming-messages", verifier.PrivateMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fields, err := readPrivacyFields(r, "mode")
		if err != nil {
			writeAuthError(w, r, err)
			return
		}
		policy, err := service.ReplaceIncomingMessagePolicy(r.Context(), identityID(r), auth.IncomingMessageMode(fields["mode"]))
		if err != nil {
			writeAuthError(w, r, err)
			return
		}
		writeJSON(w, r, http.StatusOK, policy)
	})))
	mux.Handle("POST /internal/dm-policy/check", internalAuthorizationWithCache(secret, "private, no-store", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fields, err := readPrivacyFields(r, "sender_id", "recipient_id")
		if err != nil {
			writeAuthError(w, r, err)
			return
		}
		decision, err := service.CheckDirectMessage(r.Context(), auth.DirectMessagePair{SenderID: fields["sender_id"], RecipientID: fields["recipient_id"]})
		if err != nil {
			writeAuthError(w, r, err)
			return
		}
		writeJSON(w, r, http.StatusOK, decision)
	})))
}

// These contracts accept an exact object of strings. Decoded names are unique,
// so e.g. "mode" and "m\u006fde" cannot choose different policies.
func readPrivacyFields(r *http.Request, names ...string) (map[string]string, error) {
	invalid := &auth.ValidationError{Details: []auth.FieldError{{Field: "body", Reason: "Некорректный JSON запроса."}}}
	values := r.Header.Values("Content-Type")
	if len(values) != 1 {
		return nil, invalid
	}
	mediaType, params, err := mime.ParseMediaType(values[0])
	if err != nil || mediaType != "application/json" || (len(params) != 0 && (len(params) != 1 || !strings.EqualFold(params["charset"], "utf-8"))) {
		return nil, invalid
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxPrivacyBody+1))
	if err != nil || len(body) > maxPrivacyBody || !utf8.Valid(body) {
		return nil, invalid
	}
	d := json.NewDecoder(bytes.NewReader(body))
	token, err := d.Token()
	if err != nil || token != json.Delim('{') {
		return nil, invalid
	}
	fields := make(map[string]string, len(names))
	for d.More() {
		key, err := d.Token()
		name, ok := key.(string)
		if err != nil || !ok {
			return nil, invalid
		}
		allowed := false
		for _, n := range names {
			if n == name {
				allowed = true
				break
			}
		}
		if _, exists := fields[name]; !allowed || exists {
			return nil, invalid
		}
		var raw json.RawMessage
		if err := d.Decode(&raw); err != nil || len(raw) == 0 || raw[0] != '"' || !validSurrogateEscapes(raw) {
			return nil, invalid
		}
		var value string
		if err := json.Unmarshal(raw, &value); err != nil {
			return nil, invalid
		}
		fields[name] = value
	}
	if token, err := d.Token(); err != nil || token != json.Delim('}') {
		return nil, invalid
	}
	if _, err := d.Token(); err != io.EOF || len(fields) != len(names) {
		return nil, invalid
	}
	return fields, nil
}

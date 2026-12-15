package main

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"
)

type sessionLookup bool

func (s sessionLookup) PushSessionActive(context.Context, string, string) (bool, error) {
	return bool(s), nil
}
func TestPushSessionRequiresInternalCredentials(t *testing.T) {
	const secret = "testing-internal-credential-32-bytes"
	const body = `{"user_id":"874049be-7386-4681-907a-c9b657c53dce","session_id":"edc65902-b968-435e-ad83-c37c1a17f411"}`
	for _, tc := range []struct {
		active           bool
		credential, body string
		status           int
	}{{true, "", body, 401}, {true, secret, "{}", 400}, {true, secret, body, 204}, {false, secret, body, 410}} {
		r := httptest.NewRequest("POST", "/internal/push-session", strings.NewReader(tc.body))
		r.Header.Set("Authorization", "Bearer "+tc.credential)
		w := httptest.NewRecorder()
		pushSessionHandler(sessionLookup(tc.active), secret).ServeHTTP(w, r)
		if w.Code != tc.status || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal(w.Code)
		}
	}
}

package authclient

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestCheckPushSession(t *testing.T) {
	for _, status := range []int{204, 410, 404, 302, 500} {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != "POST" || r.URL.RequestURI() != "/internal/push-session" || r.Header.Get("Authorization") != "Bearer test" {
				t.Error("wrong internal request")
			}
			w.WriteHeader(status)
		}))
		active, err := New(s.URL, "test").PushSessionActive(t.Context(), "user", "session")
		s.Close()
		if active != (status == 204) || (err != nil) != (status != 204 && status != 410) {
			t.Fatal("misinterpreted session status", status)
		}
	}
}

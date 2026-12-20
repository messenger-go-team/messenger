package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/groups"
)

type testGroupsRepo struct {
	create func(user, kind, title string) (groups.Item, error)
	list   func(user string) ([]groups.Item, error)
}

func (s testGroupsRepo) CreateGroup(_ context.Context, user, kind, title string) (groups.Item, error) {
	return s.create(user, kind, title)
}

func (s testGroupsRepo) ListGroups(_ context.Context, user string) ([]groups.Item, error) {
	return s.list(user)
}

func TestGroupRequestValidation(t *testing.T) {
	verifier, err := jwtauth.New(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	routes := newHistoryHTTPRoutes()
	groupRoutes(routes, groups.Service{Repo: testGroupsRepo{
		create: func(_, _, _ string) (groups.Item, error) {
			t.Fatal("invalid request reached storage")
			return groups.Item{}, nil
		},
		list: func(_ string) ([]groups.Item, error) { t.Fatal("invalid request reached storage"); return nil, nil },
	}}, verifier)
	token := "Bearer " + historyJWT(t, userA)
	cases := []struct {
		name, auth, method, media, body string
		status                          int
		code                            string
	}{
		{"unauthorized before malformed JSON", "", "POST", "text/plain", "not json", 401, "unauthorized"},
		{"unauthorized list", "Bearer invalid", "GET", "", "", 401, "unauthorized"},
		{"missing media", token, "POST", "", `{"type":"open","title":"OK"}`, 422, "invalid_group_request"},
		{"bad JSON", token, "POST", "application/json", `{"type":"closed","title"`, 422, "invalid_group_request"},
		{"trailing JSON", token, "POST", "application/json", `{"type":"closed","title":"OK"} {}`, 422, "invalid_group_request"},
		{"array", token, "POST", "application/json", `[]`, 422, "invalid_group_request"},
		{"wrong case field", token, "POST", "application/json", `{"Type":"closed","title":"OK"}`, 422, "invalid_group_request"},
		{"missing title before type", token, "POST", "application/json", `{"type":"bad"}`, 422, "invalid_group_request"},
		{"extra owner before type", token, "POST", "application/json", `{"type":"bad","title":"","owner_id":"ignored"}`, 422, "invalid_group_request"},
		{"duplicate key", token, "POST", "application/json", `{"type":"closed","t\u0079pe":"open","title":"OK"}`, 422, "invalid_group_request"},
		{"null string", token, "POST", "application/json", `{"type":"closed","title":null}`, 422, "invalid_group_request"},
		{"non-string", token, "POST", "application/json", `{"type":3,"title":"OK"}`, 422, "invalid_group_request"},
		{"lone surrogate", token, "POST", "application/json", `{"type":"open","title":"bad\uD800"}`, 422, "invalid_group_request"},
		{"invalid UTF-8", token, "POST", "application/json", "{\"type\":\"open\",\"title\":\"" + string([]byte{0xff}) + "\"}", 422, "invalid_group_request"},
		{"body cap", token, "POST", "application/json", strings.Repeat(" ", 1<<20) + `{"type":"open","title":"OK"}`, 422, "invalid_group_request"},
		{"type before title", token, "POST", "application/json", `{"type":"personal","title":""}`, 422, "invalid_group_type"},
		{"case-sensitive type", token, "POST", "application/json", `{"type":"Open","title":"OK"}`, 422, "invalid_group_type"},
		{"whitespace-only title", token, "POST", "application/json", `{"type":"closed","title":" \u0085\u3000"}`, 422, "invalid_group_title"},
		{"title with NUL", token, "POST", "application/json", `{"type":"closed","title":"a\u0000b"}`, 422, "invalid_group_title"},
		{"title too long", token, "POST", "application/json", `{"type":"closed","title":"` + strings.Repeat("😀", 101) + ` "}`, 422, "invalid_group_title"},
	}
	for _, tt := range cases {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequest(tt.method, "/chats/groups", strings.NewReader(tt.body))
			req.Header.Set("Authorization", tt.auth)
			req.Header.Set("Content-Type", tt.media)
			w := httptest.NewRecorder()
			routes.mux.ServeHTTP(w, req)
			assertGroupHTTP(t, w.Code, w.Result().Header, w.Body.Bytes(), tt.status, tt.code)
		})
	}
}

func TestGroupDependencyFailure(t *testing.T) {
	verifier, err := jwtauth.New(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	failure := errors.New("private database diagnostics")
	routes := newHistoryHTTPRoutes()
	groupRoutes(routes, groups.Service{Repo: testGroupsRepo{
		create: func(user, kind, title string) (groups.Item, error) {
			if user != userA || kind != "open" || title != "\ufeff"+strings.Repeat("😀", 99) {
				t.Fatal(user, kind, title)
			}
			return groups.Item{}, failure
		},
		list: func(user string) ([]groups.Item, error) {
			if user != userA {
				t.Fatal(user)
			}
			return nil, failure
		},
	}}, verifier)
	for _, method := range []string{"GET", "POST"} {
		req := httptest.NewRequest(method, "/chats/groups", strings.NewReader(
			`{"type":"open","title":"\u0085\uFEFF`+strings.Repeat(`\uD83D\uDE00`, 99)+` \u3000"}`))
		req.Header.Set("Authorization", "Bearer "+historyJWT(t, userA))
		req.Header.Set("Content-Type", "application/json; charset=utf-8")
		w := httptest.NewRecorder()
		routes.mux.ServeHTTP(w, req)
		assertGroupHTTP(t, w.Code, w.Result().Header, w.Body.Bytes(), 503, "service_unavailable")
		if strings.Contains(w.Body.String(), failure.Error()) {
			t.Fatal("raw storage error returned")
		}
	}
}

func assertGroupHTTP(t *testing.T, status int, headers http.Header, data []byte, want int, code string) {
	t.Helper()
	if status != want || headers.Get("Cache-Control") != "no-store" || headers.Get("Content-Type") != "application/json" {
		t.Fatalf("group response = %d %v %s; want HTTP %d application/json no-store", status, headers, data, want)
	}
	if status == 401 && headers.Get("WWW-Authenticate") != "Bearer" {
		t.Fatal("missing Bearer challenge", headers)
	}
	if code != "" {
		var body struct {
			Code    string
			Message string
		}
		if err := json.Unmarshal(data, &body); err != nil || body.Code != code || body.Message == "" {
			t.Fatalf("group error %s (%v); want %s", data, err, code)
		}
	}
}

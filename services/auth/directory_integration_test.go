package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/auth/internal/auth"
	"github.com/messenger-go-team/messenger/services/auth/internal/postgres"
)

func directoryTestJWT(t *testing.T, secret, id string, expires time.Time) string {
	t.Helper()
	raw, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.RegisteredClaims{Subject: id, IssuedAt: jwt.NewNumericDate(time.Now().Add(-time.Second)), ExpiresAt: jwt.NewNumericDate(expires)}).SignedString([]byte(secret))
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestDirectoryIntegration(t *testing.T) {
	db := authTestDatabase(t)
	repo := postgres.New(db)
	seed := func(name string) auth.User {
		t.Helper()
		user, err := repo.CreateUser(context.Background(), name, "fixture-password-hash-not-for-login")
		if err != nil {
			t.Fatal(err)
		}
		return user
	}
	alice, bob, zed := seed("Alice_1"), seed("bob_2"), seed("Zed_1")
	literal := seed("A_b")
	seed("Acb")
	for i := range 25 {
		seed(fmt.Sprintf("Limit%02d", i))
	}
	const secret = "directory-integration-shared-secret-32-bytes"
	verifier, err := jwtauth.New(secret)
	if err != nil {
		t.Fatal(err)
	}
	sessions, err := auth.NewService(repo, secret)
	if err != nil {
		t.Fatal(err)
	}
	var ready atomic.Bool
	ready.Store(true)
	handler := newAuthHandler(&ready, newLogger(io.Discard, "auth", slog.LevelInfo), sessions, repo.CheckReady, newDirectoryHandler(auth.NewDirectory(repo), verifier))
	server := httptest.NewTLSServer(handler)
	t.Cleanup(server.Close)
	client := server.Client()
	client.Timeout = 15 * time.Second
	aliceJWT := directoryTestJWT(t, secret, alice.ID, time.Now().Add(time.Minute))
	bobJWT := directoryTestJWT(t, secret, bob.ID, time.Now().Add(time.Minute))
	request := func(method, path, token, body string) (int, http.Header, []byte) {
		t.Helper()
		req, err := http.NewRequest(method, server.URL+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		req.Header.Set("Content-Type", "application/json")
		response, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(response.Body)
		_ = response.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		return response.StatusCode, response.Header, data
	}
	status := func(method, path, token, body string, want int) []byte {
		t.Helper()
		code, headers, data := request(method, path, token, body)
		if code != want {
			t.Fatalf("%s %s status=%d want=%d body=%s", method, path, code, want, data)
		}
		cache := headers.Get("Cache-Control")
		contacts := path == "/contacts" || strings.HasPrefix(path, "/contacts?") || strings.HasPrefix(path, "/contacts/")
		if headers.Get("X-Request-ID") == "" ||
			(contacts && want != 401 && cache != "private, no-store") ||
			(contacts && want == 401 && cache != "private, no-store" && cache != "no-store") ||
			(!contacts && cache != "no-store") {
			t.Fatalf("unexpected %s response headers: %v", path, headers)
		}
		if want == 204 && len(data) != 0 {
			t.Fatal("204 response must be empty")
		}
		if strings.Contains(string(data), "fixture-password-hash-not-for-login") || strings.Contains(string(data), "password_hash") {
			t.Fatal("private profile field leaked")
		}
		return data
	}
	summaries := func(data []byte, key string) []auth.UserSummary {
		t.Helper()
		var decoded map[string]json.RawMessage
		if err := json.Unmarshal(data, &decoded); err != nil {
			t.Fatal(err)
		}
		if len(decoded) != 1 || string(decoded[key]) == "null" {
			t.Fatal("response list must be an array", string(data))
		}
		var items []auth.UserSummary
		if err := json.Unmarshal(decoded[key], &items); err != nil {
			t.Fatal(err)
		}
		var fields []map[string]any
		_ = json.Unmarshal(decoded[key], &fields)
		for _, entry := range fields {
			if _, exists := entry["avatar_version"]; len(entry) != 3 || !exists {
				t.Fatal("unexpected summary fields")
			}
		}
		return items
	}
	t.Run("JWT required on every protected route", func(t *testing.T) {
		routes := []struct{ method, path string }{{"GET", "/me"}, {"GET", "/users/search?prefix=a"}, {"GET", "/contacts"}, {"PUT", "/contacts/" + bob.ID}, {"DELETE", "/contacts/" + bob.ID}}
		invalid := []string{"", "invalid", directoryTestJWT(t, "different-secret-at-least-32-bytes", alice.ID, time.Now().Add(time.Minute)), directoryTestJWT(t, secret, alice.ID, time.Now().Add(-time.Second))}
		for _, route := range routes {
			for _, token := range invalid {
				status(route.method, route.path, token, "", 401)
			}
		}
		req, _ := http.NewRequest("GET", server.URL+"/me?access_token="+url.QueryEscape(aliceJWT), nil)
		req.AddCookie(&http.Cookie{Name: "access_token", Value: aliceJWT})
		response, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
		if response.StatusCode != 401 {
			t.Fatal("access credentials accepted outside Authorization")
		}
	})
	t.Run("public profile and public auth stay separate", func(t *testing.T) {
		data := status("GET", "/me", aliceJWT, "", 200)
		var user auth.User
		var fields map[string]any
		_ = json.Unmarshal(data, &user)
		_ = json.Unmarshal(data, &fields)
		if value, exists := fields["avatar_version"]; user.ID != alice.ID || user.Username != alice.Username ||
			user.CreatedAt.IsZero() || len(fields) != 4 || !exists || value != nil {
			t.Fatal("incorrect profile", string(data))
		}
		status("POST", "/auth/register", "", `{"username":"Public_1","password":"public-password"}`, 201)
	})
	t.Run("avatar version is visible in profile, search and contacts", func(t *testing.T) {
		status("PUT", "/contacts/"+bob.ID, aliceJWT, "", 204)
		defer status("DELETE", "/contacts/"+bob.ID, aliceJWT, "", 204)
		content := avatarRaster(t, auth.AvatarPNG, 1, 1)
		version, err := repo.ReplaceAvatar(t.Context(), bob.ID, auth.Avatar{ContentType: auth.AvatarPNG, Content: content})
		if err != nil {
			t.Fatal(err)
		}
		var user auth.User
		data := status("GET", "/me", bobJWT, "", 200)
		if err := json.Unmarshal(data, &user); err != nil || user.AvatarVersion == nil || *user.AvatarVersion != version {
			t.Fatalf("profile avatar version mismatch: %s (%v)", data, err)
		}
		for _, route := range []struct{ path, key string }{{"/users/search?prefix=BOB", "users"}, {"/contacts", "contacts"}} {
			items := summaries(status("GET", route.path, aliceJWT, "", 200), route.key)
			if len(items) != 1 || items[0].ID != bob.ID || items[0].AvatarVersion == nil || *items[0].AvatarVersion != version {
				t.Fatalf("avatar version mismatch in %s: %+v", route.path, items)
			}
		}
	})
	t.Run("prefix search literal underscore and limit", func(t *testing.T) {
		got := summaries(status("GET", "/users/search?prefix=BOB", aliceJWT, "", 200), "users")
		if len(got) != 1 || got[0].ID != bob.ID || got[0].Username != bob.Username {
			t.Fatal("case-insensitive search failed")
		}
		got = summaries(status("GET", "/users/search?prefix=a_", aliceJWT, "", 200), "users")
		if len(got) != 1 || got[0].ID != literal.ID {
			t.Fatal("underscore treated as SQL wildcard")
		}
		got = summaries(status("GET", "/users/search?prefix=LIMIT", aliceJWT, "", 200), "users")
		if len(got) != 20 || got[0].Username != "Limit00" || got[19].Username != "Limit19" {
			t.Fatal("incorrect search limit/order")
		}
		got = summaries(status("GET", "/users/search?prefix=no_match", aliceJWT, "", 200), "users")
		if len(got) != 0 {
			t.Fatal("empty search must return []")
		}
		for _, query := range []string{"", "prefix=", "prefix=a&prefix=b", "prefix=" + strings.Repeat("a", 33), "prefix=" + url.QueryEscape("али"), "prefix=ali%25", "prefix=a-b", "prefix=%ZZ", "prefix=a;prefix=b"} {
			status("GET", "/users/search?"+query, aliceJWT, "", 422)
		}
	})
	t.Run("directed owned sorted contacts and idempotent writes", func(t *testing.T) {
		if got := summaries(status("GET", "/contacts", aliceJWT, "", 200), "contacts"); len(got) != 0 {
			t.Fatal("new list is not empty")
		}
		status("PUT", "/contacts/"+zed.ID, aliceJWT, "", 204)
		status("PUT", "/contacts/"+strings.ToUpper(bob.ID), aliceJWT, `{"user_id":"`+bob.ID+`"}`, 204)
		status("PUT", "/contacts/"+bob.ID, aliceJWT, "", 204)
		got := summaries(status("GET", "/contacts?user_id="+bob.ID, aliceJWT, "", 200), "contacts")
		if len(got) != 2 || got[0].Username != "bob_2" || got[1].Username != "Zed_1" {
			t.Fatal("wrong sorting/spelling/owner")
		}
		if got := summaries(status("GET", "/contacts", bobJWT, "", 200), "contacts"); len(got) != 0 {
			t.Fatal("reverse contact was created")
		}
		status("PUT", "/contacts/"+strings.ToUpper(alice.ID), aliceJWT, "", 422)
		status("DELETE", "/contacts/"+alice.ID, aliceJWT, "", 204)
		status("PUT", "/contacts/00000000-0000-0000-0000-000000000000", aliceJWT, "", 404)
		status("DELETE", "/contacts/00000000-0000-0000-0000-000000000000", aliceJWT, "", 204)
		for _, raw := range []string{"not-a-uuid", strings.ReplaceAll(bob.ID, "-", ""), bob.ID + "x"} {
			status("PUT", "/contacts/"+raw, aliceJWT, "", 422)
			status("DELETE", "/contacts/"+raw, aliceJWT, "", 422)
		}
		status("DELETE", "/contacts/"+bob.ID, bobJWT, "", 204)
		if got := summaries(status("GET", "/contacts", aliceJWT, "", 200), "contacts"); len(got) != 2 {
			t.Fatal("other owner removed contact")
		}
		status("DELETE", "/contacts/"+zed.ID, aliceJWT, "", 204)
		status("DELETE", "/contacts/"+zed.ID, aliceJWT, "", 204)
	})
	t.Run("contact origins are opt-in and explicit PUT promotes without rewriting a repeat", func(t *testing.T) {
		peer := seed("Origin_1")
		// Simulates existing auto data, not an enabled auto-add operation.
		if _, err := db.Exec(`INSERT INTO auth.contacts(user_id, contact_id, origin, created_at)
            VALUES($1,$2,'auto','2026-01-02T03:04:05Z'),($2,$1,'manual','2026-01-02T03:04:05Z')`, bob.ID, peer.ID); err != nil {
			t.Fatal(err)
		}
		const query = "/contacts?include_origin=true"
		type wire struct {
			Contacts []auth.Contact `json:"contacts"`
			Marked   bool           `json:"origins_included"`
		}
		expanded := func(path, token string, want []auth.ContactOrigin) {
			t.Helper()
			data := status("GET", path, token, "", 200)
			var body wire
			var keys map[string]json.RawMessage
			if err := json.Unmarshal(data, &body); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(data, &keys); err != nil {
				t.Fatal(err)
			}
			if !body.Marked || body.Contacts == nil || len(body.Contacts) != len(want) || len(keys) != 2 {
				t.Fatalf("wrong expanded projection: %s", data)
			}
			for i, origin := range want {
				if body.Contacts[i].Origin != origin || body.Contacts[i].ID != peer.ID {
					t.Fatalf("wrong contact: %s", data)
				}
			}
		}
		emptyJWT := directoryTestJWT(t, secret, zed.ID, time.Now().Add(time.Minute))
		expanded(query+"&user_id="+bob.ID, emptyJWT, nil)
		expanded("/contacts?%69nclude_origin=tr%75e", bobJWT, []auth.ContactOrigin{auth.ContactAuto})
		got := summaries(status("GET", "/contacts?legacy=%ZZ", bobJWT, "", 200), "contacts")
		if len(got) != 1 || got[0].ID != peer.ID {
			t.Fatalf("legacy projection changed: %v", got)
		}
		for _, malformed := range []string{"include_origin", "include_origin=", "include_origin=TRUE",
			"include_origin=false", "include_origin=%ZZ", "include_origin=true&%69nclude_origin=true"} {
			data := status("GET", "/contacts?"+malformed, bobJWT, "", 422)
			if !strings.Contains(string(data), `"code":"validation_error"`) ||
				!strings.Contains(string(data), `"field":"include_origin"`) {
				t.Fatalf("wrong validation field: %s", data)
			}
		}
		status("GET", query, "", "", 401)
		status("PUT", "/contacts/"+peer.ID, bobJWT, `{"origin":"auto","user_id":"`+alice.ID+`"}`, 204)
		expanded(query, bobJWT, []auth.ContactOrigin{auth.ContactManual})
		inspect := func() (string, bool) {
			t.Helper()
			var version string
			var preserved bool
			if err := db.QueryRow(`SELECT xmin::text, created_at='2026-01-02T03:04:05Z'
                FROM auth.contacts WHERE user_id=$1 AND contact_id=$2`, bob.ID, peer.ID).Scan(&version, &preserved); err != nil {
				t.Fatal(err)
			}
			return version, preserved
		}
		before, preserved := inspect()
		status("PUT", "/contacts/"+peer.ID, bobJWT, "", 204)
		after, stillPreserved := inspect()
		if !preserved || !stillPreserved || before != after {
			t.Fatal("promotion or retry changed creation time or rewrote manual")
		}
		status("DELETE", "/contacts/"+peer.ID, aliceJWT, "", 204) // wrong owner
		expanded(query, bobJWT, []auth.ContactOrigin{auth.ContactManual})
		status("DELETE", "/contacts/"+peer.ID, bobJWT, "", 204)
		status("DELETE", "/contacts/"+peer.ID, bobJWT, "", 204)
		expanded(query, bobJWT, nil)
		peerJWT := directoryTestJWT(t, secret, peer.ID, time.Now().Add(time.Minute))
		reverse := summaries(status("GET", "/contacts", peerJWT, "", 200), "contacts")
		if len(reverse) != 1 || reverse[0].ID != bob.ID {
			t.Fatal("deletion changed reverse contact")
		}
		if _, err := db.Exec(`UPDATE auth.contacts SET origin='auto' WHERE user_id=$1 AND contact_id=$2`,
			peer.ID, bob.ID); err != nil {
			t.Fatal(err)
		}
		status("DELETE", "/contacts/"+bob.ID, peerJWT, "", 204)
		if got := summaries(status("GET", "/contacts", peerJWT, "", 200), "contacts"); len(got) != 0 {
			t.Fatal("auto contact was not deleted")
		}
	})
	t.Run("storage failure preserves the contact response contract", func(t *testing.T) {
		// Move only this fixture's table out of the way; the real handlers
		// must hide the PostgreSQL error without reporting success.
		if _, err := db.Exec(`ALTER TABLE auth.contacts RENAME TO contacts_fixture_unavailable`); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if _, err := db.Exec(`ALTER TABLE auth.contacts_fixture_unavailable RENAME TO contacts`); err != nil {
				t.Error(err)
			}
		})
		for _, tc := range []struct{ method, path string }{
			{"GET", "/contacts?include_origin=true"},
			{"GET", "/contacts"},
			{"PUT", "/contacts/" + bob.ID},
			{"DELETE", "/contacts/" + bob.ID},
		} {
			data := status(tc.method, tc.path, aliceJWT, "", 500)
			var body map[string]any
			if err := json.Unmarshal(data, &body); err != nil || len(body) != 3 ||
				body["code"] != "internal_error" || body["message"] != "Внутренняя ошибка сервера." ||
				body["request_id"] == "" || body["request_id"] == nil {
				t.Fatalf("unexpected failure for %s %s: %s (%v)", tc.method, tc.path, data, err)
			}
		}
	})
	t.Run("concurrent puts create one directed row", func(t *testing.T) {
		start := make(chan struct{})
		results := make(chan int, 12)
		for range 12 {
			go func() {
				<-start
				req, _ := http.NewRequest("PUT", server.URL+"/contacts/"+zed.ID, nil)
				req.Header.Set("Authorization", "Bearer "+aliceJWT)
				response, err := client.Do(req)
				if err != nil {
					results <- 0
					return
				}
				_ = response.Body.Close()
				results <- response.StatusCode
			}()
		}
		close(start)
		for range 12 {
			if code := <-results; code != 204 {
				t.Fatalf("concurrent PUT status %d", code)
			}
		}
		var count int
		if err := db.QueryRow(`SELECT count(*) FROM auth.contacts WHERE user_id=$1 AND contact_id=$2`, alice.ID, zed.ID).Scan(&count); err != nil || count != 1 {
			t.Fatal("duplicate contact rows", err)
		}
	})
	t.Run("delete contact preserves history and membership", func(t *testing.T) {
		migration, err := os.ReadFile("../history/migrations/000001_initial_schema.up.sql")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(string(migration)); err != nil {
			t.Fatal(err)
		}
		var chat string
		if err := db.QueryRow(`INSERT INTO history.chats(type,last_seq) VALUES('personal',1) RETURNING id`).Scan(&chat); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO history.chat_members(chat_id,user_id,role) VALUES($1,$2,'member'),($1,$3,'member')`, chat, alice.ID, bob.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO history.messages(chat_id,seq,sender_id,client_msg_id,body) VALUES($1,1,$2,gen_random_uuid(),'keep history')`, chat, alice.ID); err != nil {
			t.Fatal(err)
		}
		status("DELETE", "/contacts/"+bob.ID, aliceJWT, "", 204)
		var members, messages, last, read int
		if err := db.QueryRow(`SELECT (SELECT count(*) FROM history.chat_members WHERE chat_id=$1),(SELECT count(*) FROM history.messages WHERE chat_id=$1),last_seq,(SELECT sum(last_read_seq) FROM history.chat_members WHERE chat_id=$1) FROM history.chats WHERE id=$1`, chat).Scan(&members, &messages, &last, &read); err != nil || members != 2 || messages != 1 || last != 1 || read != 0 {
			t.Fatal("contact delete changed History", err)
		}
	})
	t.Run("deleted identity cannot use the directory", func(t *testing.T) {
		deleted := seed("Deleted_1")
		token := directoryTestJWT(t, secret, deleted.ID, time.Now().Add(time.Minute))
		if _, err := db.Exec(`DELETE FROM auth.users WHERE id=$1`, deleted.ID); err != nil {
			t.Fatal(err)
		}
		status("GET", "/me", token, "", 401)
		status("GET", "/contacts", token, "", 401)
		status("GET", "/users/search?prefix=a", token, "", 401)
		status("PUT", "/contacts/"+bob.ID, token, "", 401)
		status("DELETE", "/contacts/"+bob.ID, token, "", 401)
	})
}

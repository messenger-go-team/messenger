package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lib/pq"
	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/auth/internal/auth"
	"github.com/messenger-go-team/messenger/services/auth/internal/postgres"
)

type privacyRoundTripper func(*http.Request) (*http.Response, error)

func (fn privacyRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return fn(r) }

func testPrivacyRuntimeRole(t *testing.T, db *sql.DB) (*sql.DB, string) {
	t.Helper()
	var name string
	if err := db.QueryRow("SELECT current_database()").Scan(&name); err != nil {
		t.Fatal(err)
	}
	role := fmt.Sprintf("auth324_test_%d", time.Now().UnixNano())
	quoted := pq.QuoteIdentifier(role)
	exec := func(q string) {
		t.Helper()
		if _, err := db.Exec(q); err != nil {
			t.Fatal(q, err)
		}
	}
	exec("CREATE ROLE " + quoted + " LOGIN PASSWORD 'auth324-synthetic-test'")
	t.Cleanup(func() {
		if _, err := db.Exec("DROP OWNED BY " + quoted); err != nil {
			t.Error(err)
		}
		if _, err := db.Exec("DROP ROLE " + quoted); err != nil {
			t.Error(err)
		}
	})
	for _, grant := range []string{
		"GRANT USAGE ON SCHEMA auth TO ",
		"GRANT SELECT ON auth.users,auth.contacts,auth.user_avatars,auth.refresh_tokens,auth.dm_policy_activation,auth.contact_revisions TO ",
		"GRANT INSERT ON auth.users,auth.contacts,auth.refresh_tokens,auth.user_avatars,auth.contact_revisions TO ",
		"GRANT UPDATE (origin) ON auth.contacts TO ",
		"GRANT UPDATE ON auth.refresh_tokens TO ",
		"GRANT UPDATE (version,content_type,content) ON auth.user_avatars TO ",
		"GRANT DELETE ON auth.user_avatars TO ",
		"GRANT DELETE ON auth.contacts TO ",
		"GRANT UPDATE (incoming_message_mode) ON auth.users TO ",
		"GRANT UPDATE (revision) ON auth.contact_revisions TO ",
		"GRANT EXECUTE ON FUNCTION auth.lock_dm_contact_writer(uuid) TO ",
	} {
		exec(grant + quoted)
	}
	u, err := url.Parse(os.Getenv("AUTH_TEST_DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + name
	u.User = url.UserPassword(role, "auth324-synthetic-test")
	runtime, err := sql.Open("pgx", u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = runtime.Close() })
	if err := runtime.PingContext(t.Context()); err != nil {
		t.Fatal(err)
	}
	return runtime, quoted
}

func TestIncomingMessagePolicyIntegration(t *testing.T) {
	db := authTestDatabase(t)
	runtime, role := testPrivacyRuntimeRole(t, db)
	repo := postgres.New(runtime)
	const secret = "privacy-integration-jwt-secret-long-enough"
	const internalToken = "integration-internal-token-long-enough"
	const password = "privacy324-synthetic-password"
	service, err := auth.NewService(repo, secret)
	if err != nil {
		t.Fatal(err)
	}
	seed := func(name string) auth.User {
		t.Helper()
		u, err := service.Register(t.Context(), name, password)
		if err != nil {
			t.Fatal(err)
		}
		return u
	}
	alice, bob, carol, dan := seed("Alice324"), seed("Bob324"), seed("Carol324"), seed("Dan324")
	empty := seed("NoContact324")
	missing := "10000000-0000-4000-8000-000000000099"
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.Exec(q, args...); err != nil {
			t.Fatal(q, err)
		}
	}
	exec("INSERT INTO auth.contacts(user_id,contact_id,origin) VALUES ($1,$2,'manual'),($2,$3,'manual'),($2,$4,'auto')", alice.ID, bob.ID, carol.ID, dan.ID)
	verifier, err := jwtauth.New(secret)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	registerPrivacyRoutes(mux, auth.NewPrivacy(repo), verifier, internalToken)
	mux.Handle("/", newDirectoryHandler(auth.NewDirectory(repo), verifier))
	var ready atomic.Bool
	ready.Store(true)
	server := httptest.NewTLSServer(newAuthHandler(&ready, newLogger(io.Discard, "auth", slog.LevelInfo), service, repo.CheckReady, mux))
	t.Cleanup(server.Close)
	newClient := func() *http.Client {
		t.Helper()
		jar, err := cookiejar.New(nil)
		if err != nil {
			t.Fatal(err)
		}
		transport := server.Client().Transport.(*http.Transport).Clone()
		t.Cleanup(transport.CloseIdleConnections)
		return &http.Client{Transport: transport, Timeout: 12 * time.Second, Jar: jar}
	}
	client, client2, aliceClient := newClient(), newClient(), newClient()
	const settings = "/auth/privacy/incoming-messages"
	const check = "/internal/dm-policy/check"
	request := func(client *http.Client, method, path, credential, body, media string) (int, string, string, error) {
		req, err := http.NewRequest(method, server.URL+path, strings.NewReader(body))
		if err != nil {
			return 0, "", "", err
		}
		if credential != "" {
			req.Header.Set("Authorization", "Bearer "+credential)
		}
		if media != "" {
			req.Header.Set("Content-Type", media)
		}
		response, err := client.Do(req)
		if err != nil {
			return 0, "", "", err
		}
		defer func() { _ = response.Body.Close() }()
		raw, err := io.ReadAll(response.Body)
		return response.StatusCode, response.Header.Get("Cache-Control"), strings.TrimSpace(string(raw)), err
	}
	login := func(device *http.Client, user auth.User) (string, jwtauth.Identity) {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"username": user.Username, "password": password})
		status, _, data, err := request(device, "POST", "/auth/login", "", string(body), "application/json")
		if err != nil || status != 200 {
			t.Fatalf("real login returned %d: %s (%v)", status, data, err)
		}
		var token auth.AccessToken
		if err := json.Unmarshal([]byte(data), &token); err != nil {
			t.Fatal(err)
		}
		identity, err := verifier.Verify(token.AccessToken)
		if err != nil || identity.UserID != user.ID || identity.SessionID == "" {
			t.Fatalf("missing actual session: %+v %v", identity, err)
		}
		return token.AccessToken, identity
	}
	aliceJWT, _ := login(aliceClient, alice)
	bobJWT, bob1Identity := login(client, bob)
	bob2JWT, bob2Identity := login(client2, bob)
	if bobJWT == bob2JWT || bob1Identity.SessionID == bob2Identity.SessionID {
		t.Fatal("devices must be distinct authenticated sessions")
	}
	call := func(method, path, credential, body, media string) (int, string, string, error) {
		device := client
		if credential == bob2JWT {
			device = client2
		}
		if credential == aliceJWT {
			device = aliceClient
		}
		return request(device, method, path, credential, body, media)
	}
	status := func(method, path, credential, body string, want int) string {
		t.Helper()
		code, cache, data, err := call(method, path, credential, body, "application/json")
		if err != nil || code != want {
			t.Fatalf("%s %s => %d (%v), want %d: %s", method, path, code, err, want, data)
		}
		if (path == settings || path == check) && cache != "private, no-store" {
			t.Fatal("privacy cache", cache)
		}
		return data
	}
	pair := func(sender, recipient string) string {
		data, _ := json.Marshal(auth.DirectMessagePair{SenderID: sender, RecipientID: recipient})
		return string(data)
	}
	decision := func(sender, recipient, want string) {
		t.Helper()
		got := status("POST", check, internalToken, pair(sender, recipient), 200)
		if got != want {
			t.Fatalf("decision %s != %s", got, want)
		}
	}
	hint := func(rev int) string {
		return fmt.Sprintf(`{"decision":"allow","post_commit_contact":{"contact_revision":"v1_%d"}}`, rev)
	}
	setMode := func(jwt, mode string) {
		t.Helper()
		body := fmt.Sprintf(`{"mode":%q}`, mode)
		if got := status("PUT", settings, jwt, body, 200); got != body {
			t.Fatalf("mode %s != %s", got, body)
		}
	}
	count := func(q string, args ...any) int {
		t.Helper()
		var n int
		if err := db.QueryRow(q, args...).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	revision := func(owner, contact string) int {
		return count("SELECT coalesce((SELECT revision FROM auth.contact_revisions WHERE user_id=$1 AND contact_id=$2),0)", owner, contact)
	}
	t.Run("disabled and authorized exact routes", func(t *testing.T) {
		status("GET", "/readyz", "", "", 200)
		status("GET", settings, bobJWT, "", 503)
		status("PUT", settings, bobJWT, `{"mode":"manual_contacts"}`, 503)
		status("POST", check, internalToken, pair(alice.ID, bob.ID), 503)
		status("GET", settings, "", "", 401)
		status("GET", settings, internalToken, "", 401)
		status("POST", check, aliceJWT, "broken", 401)
		status("POST", check, "", "broken", 401)
		status("PUT", settings, "", "broken", 401)
		status("PUT", "/contacts/"+dan.ID, aliceJWT, "", 204)
		if revision(alice.ID, dan.ID) != 0 {
			t.Fatal("before activation revision created")
		}
		status("DELETE", "/contacts/"+dan.ID, aliceJWT, "", 204)
	})
	t.Run("legacy transaction fences activation", func(t *testing.T) {
		legacy, err := runtime.BeginTx(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = legacy.Rollback() }()
		if _, err := legacy.Exec("DELETE FROM auth.contacts WHERE user_id=$1 AND contact_id=$2", alice.ID, dan.ID); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		started := make(chan struct{})
		done := make(chan error, 1)
		go func() {
			close(started)
			_, err := db.ExecContext(ctx, "UPDATE auth.dm_policy_activation SET enabled=true")
			done <- err
		}()
		<-started
		// Positive control: the attempted activation is genuinely waiting on a lock.
		wait := time.Now().Add(2 * time.Second)
		for count("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND query='UPDATE auth.dm_policy_activation SET enabled=true' AND wait_event_type='Lock'") == 0 {
			select {
			case err := <-done:
				t.Fatalf("activation did not wait: %v", err)
			default:
			}
			if time.Now().After(wait) {
				t.Fatal("activation did not enter lock wait")
			}
			time.Sleep(10 * time.Millisecond)
		}
		if err := legacy.Commit(); err != nil {
			t.Fatal(err)
		}
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		for _, q := range []string{
			"DELETE FROM auth.contacts WHERE user_id=$1 AND contact_id=$2",
			"INSERT INTO auth.contacts(user_id,contact_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
		} {
			if _, err := runtime.Exec(q, alice.ID, dan.ID); err == nil || !strings.Contains(err.Error(), "P0277") {
				t.Fatalf("legacy write did not fail closed: %v", err)
			}
		}
	})
	t.Run("mode and strict input", func(t *testing.T) {
		if got := status("GET", settings, bobJWT, "", 200); got != `{"mode":"all"}` {
			t.Fatal(got)
		}
		setMode(bobJWT, "manual_contacts")
		if got := status("GET", settings, bob2JWT, "", 200); got != `{"mode":"manual_contacts"}` {
			t.Fatal(got)
		}
		if got := status("GET", settings, aliceJWT, "", 200); got != `{"mode":"all"}` {
			t.Fatal(got)
		}
		for _, body := range []string{`{}`, `null`, `[]`, `{"mode":"all","mode":"manual_contacts"}`, `{"mode":"all","m\u006fde":"manual_contacts"}`, `{"mode":null}`, `{"mode":"all","owner_id":"x"}`, `{"mode":"ALL"}`, `{"mode":"all"} {}`, `{"mode":"\uD800"}`, strings.Repeat(" ", maxPrivacyBody+1), string([]byte{0xff})} {
			status("PUT", settings, bobJWT, body, 422)
		}
		for _, media := range []string{"application/json; charset=utf-8", "application/json; charset=UTF-8", "application/json; charset=UtF-8"} {
			code, cache, data, err := call("PUT", settings, bobJWT, `{"mode":"manual_contacts"}`, media)
			if err != nil || code != 200 || cache != "private, no-store" || data != `{"mode":"manual_contacts"}` {
				t.Fatalf("valid UTF-8 media %s PUT: %d %v %s", media, code, err, data)
			}
			code, cache, data, err = call("POST", check, internalToken, pair(alice.ID, bob.ID), media)
			if err != nil || code != 200 || cache != "private, no-store" || data != `{"decision":"deny"}` {
				t.Fatalf("valid UTF-8 media %s internal POST: %d %v %s", media, code, err, data)
			}
		}
		for _, media := range []string{"", "text/plain", "application/json; charset=iso-8859-1"} {
			code, _, data, err := call("PUT", settings, bobJWT, `{"mode":"all"}`, media)
			if err != nil || code != 422 {
				t.Fatalf("media %q => %d %v %s", media, code, err, data)
			}
		}
		for _, body := range []string{pair(alice.ID, strings.ToUpper(alice.ID)), pair("not-id", bob.ID), `{"sender_id":"x","recipient_id":"y","already_in_chat":true}`} {
			status("POST", check, internalToken, body, 422)
		}
		if got := status("GET", settings, bobJWT, "", 200); got != `{"mode":"manual_contacts"}` {
			t.Fatal("invalid request changed mode", got)
		}
		for _, route := range []string{"/me", "/contacts", "/contacts?include_origin=true"} {
			if got := status("GET", route, bobJWT, "", 200); strings.Contains(got, "incoming_message_mode") || strings.Contains(got, "contact_revision") {
				t.Fatal("legacy DTO changed", route, got)
			}
		}
	})
	t.Run("two real sessions overlapping mode writes and lost response", func(t *testing.T) {
		if count("SELECT count(*) FROM auth.refresh_tokens WHERE user_id=$1 AND revoked_at IS NULL AND session_id IN ($2,$3)", bob.ID, bob1Identity.SessionID, bob2Identity.SessionID) != 2 {
			t.Fatal("missing separate persisted sessions")
		}
		setMode(bobJWT, "manual_contacts")
		held, err := db.BeginTx(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = held.Rollback() }()
		if _, err := held.Exec("SELECT id FROM auth.users WHERE id=$1 FOR NO KEY UPDATE", bob.ID); err != nil {
			t.Fatal(err)
		}
		// First response is genuinely generated by the server, then discarded
		// at the HTTP transport. Neither a lost response nor an old PUT
		// result can be treated as the current UI value.
		lostErr := errors.New("synthetic response lost")
		lostTransport := privacyRoundTripper(func(req *http.Request) (*http.Response, error) {
			response, err := client.Transport.RoundTrip(req)
			if err != nil {
				return nil, err
			}
			defer func() { _ = response.Body.Close() }()
			if response.StatusCode != 200 {
				return nil, fmt.Errorf("server failed before response loss: %d", response.StatusCode)
			}
			body, err := io.ReadAll(response.Body)
			if err != nil || strings.TrimSpace(string(body)) != `{"mode":"all"}` {
				return nil, fmt.Errorf("first PUT did not commit: %s (%v)", body, err)
			}
			return nil, lostErr
		})
		lostClient := &http.Client{Transport: lostTransport, Timeout: 12 * time.Second}
		first, second := make(chan error, 1), make(chan error, 1)
		waiters := func(n int) {
			t.Helper()
			deadline := time.Now().Add(4 * time.Second)
			for count("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND query='SELECT auth.lock_dm_contact_writer($1)' AND wait_event_type='Lock'") < n {
				if time.Now().After(deadline) {
					t.Fatalf("expected %d actual queued requests", n)
				}
				time.Sleep(10 * time.Millisecond)
			}
		}
		go func() {
			_, _, _, err := request(lostClient, "PUT", settings, bobJWT, `{"mode":"all"}`, "application/json")
			if !errors.Is(err, lostErr) {
				first <- fmt.Errorf("lost response control: %v", err)
				return
			}
			first <- nil
		}()
		waiters(1)
		go func() {
			code, cache, data, err := call("PUT", settings, bob2JWT, `{"mode":"manual_contacts"}`, "application/json")
			if err == nil && (code != 200 || cache != "private, no-store" || data != `{"mode":"manual_contacts"}`) {
				err = fmt.Errorf("second PUT %d: %s", code, data)
			}
			second <- err
		}()
		waiters(2)
		if err := held.Commit(); err != nil {
			t.Fatal(err)
		}
		if err := <-first; err != nil {
			t.Fatal(err)
		}
		if err := <-second; err != nil {
			t.Fatal(err)
		}
		for _, jwt := range []string{bobJWT, bob2JWT} {
			if got := status("GET", settings, jwt, "", 200); got != `{"mode":"manual_contacts"}` {
				t.Fatal("fresh GET did not reflect the last committed opposite PUT", got)
			}
		}
	})
	t.Run("directed decision matrix and neutral denials", func(t *testing.T) {
		const deny = `{"decision":"deny"}`
		const allow = `{"decision":"allow"}`
		setMode(bobJWT, "manual_contacts")
		decision(alice.ID, bob.ID, deny) // reversed contact is insufficient
		decision(carol.ID, bob.ID, allow)
		decision(dan.ID, bob.ID, deny) // auto is insufficient
		decision(missing, bob.ID, deny)
		decision(alice.ID, missing, deny)
		setMode(bobJWT, "all")
		decision(strings.ToUpper(alice.ID), bob.ID, hint(0))
		decision(carol.ID, bob.ID, allow)
		decision(dan.ID, bob.ID, allow)
		decision(missing, bob.ID, deny)
		decision(alice.ID, missing, deny)
		decision(bob.ID, alice.ID, allow)
		if count("SELECT count(*) FROM auth.contact_revisions") != 0 {
			t.Fatal("read mutated revisions")
		}
	})
	t.Run("revision and idempotent writes", func(t *testing.T) {
		path := "/contacts/" + alice.ID
		for i := 1; i <= 2; i++ {
			status("DELETE", path, bobJWT, "", 204)
			decision(alice.ID, bob.ID, hint(i))
		}
		status("PUT", path, bobJWT, "", 204)
		decision(alice.ID, bob.ID, `{"decision":"allow"}`)
		status("PUT", path, bob2JWT, "", 204)
		if revision(bob.ID, alice.ID) != 3 {
			t.Fatal("retry changed revision")
		}
		status("DELETE", path, bob2JWT, "", 204)
		decision(alice.ID, bob.ID, hint(4))
		var original time.Time
		if err := db.QueryRow("SELECT created_at FROM auth.contacts WHERE user_id=$1 AND contact_id=$2", bob.ID, dan.ID).Scan(&original); err != nil {
			t.Fatal(err)
		}
		status("PUT", "/contacts/"+dan.ID, bobJWT, "", 204)
		if revision(bob.ID, dan.ID) != 1 || count("SELECT count(*) FROM auth.contacts WHERE user_id=$1 AND contact_id=$2 AND origin='manual' AND created_at=$3", bob.ID, dan.ID, original) != 1 {
			t.Fatal("promotion lost data")
		}
		status("DELETE", "/contacts/"+missing, bobJWT, "", 204)
		status("DELETE", "/contacts/"+bob.ID, bobJWT, "", 204)
		if revision(bob.ID, missing) != 0 || revision(alice.ID, bob.ID) != 0 {
			t.Fatal("unrelated revision")
		}
		// Repeated DELETE concurrently must count each accepted request, even absent.
		done := make(chan error, 12)
		for i := 0; i < 12; i++ {
			jwt := bobJWT
			if i%2 == 1 {
				jwt = bob2JWT
			}
			go func() {
				code, _, data, err := call("DELETE", path, jwt, "", "application/json")
				if err == nil && code != 204 {
					err = fmt.Errorf("delete %d: %s", code, data)
				}
				done <- err
			}()
		}
		for i := 0; i < 12; i++ {
			if err := <-done; err != nil {
				t.Fatal(err)
			}
		}
		decision(alice.ID, bob.ID, hint(16))
	})
	t.Run("one committed snapshot across contact and revision", func(t *testing.T) {
		writer, err := runtime.BeginTx(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = writer.Rollback() }()
		if _, err := writer.Exec("SELECT auth.lock_dm_contact_writer($1)", bob.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := writer.Exec("INSERT INTO auth.contacts(user_id,contact_id) VALUES($1,$2)", bob.ID, alice.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := writer.Exec("UPDATE auth.contact_revisions SET revision=revision+1 WHERE user_id=$1 AND contact_id=$2", bob.ID, alice.ID); err != nil {
			t.Fatal(err)
		}
		decision(alice.ID, bob.ID, hint(16)) // invisible uncommitted pair
		if err := writer.Commit(); err != nil {
			t.Fatal(err)
		}
		decision(alice.ID, bob.ID, `{"decision":"allow"}`)
		status("DELETE", "/contacts/"+alice.ID, bobJWT, "", 204)
		decision(alice.ID, bob.ID, hint(18))
	})
	t.Run("atomic failure and grants", func(t *testing.T) {
		for _, q := range []string{"UPDATE auth.dm_policy_activation SET enabled=false", "DELETE FROM auth.contact_revisions", "UPDATE auth.users SET username='unauthorized'"} {
			if _, err := runtime.Exec(q); err == nil {
				t.Fatal("excess runtime grant", q)
			}
		}
		exec("REVOKE UPDATE (revision) ON auth.contact_revisions FROM " + role)
		status("PUT", "/contacts/"+alice.ID, bobJWT, "", 500)
		if count("SELECT count(*) FROM auth.contacts WHERE user_id=$1 AND contact_id=$2", bob.ID, alice.ID) != 0 {
			t.Fatal("partial contact write committed")
		}
		decision(alice.ID, bob.ID, hint(18))
		exec("GRANT UPDATE (revision) ON auth.contact_revisions TO " + role)
		status("PUT", "/contacts/"+alice.ID, bobJWT, "", 204)
		if revision(bob.ID, alice.ID) != 19 {
			t.Fatal("recovered increment")
		}
		exec("REVOKE SELECT ON auth.contact_revisions FROM " + role)
		status("POST", check, internalToken, pair(alice.ID, bob.ID), 503)
		exec("GRANT SELECT ON auth.contact_revisions TO " + role)
		decision(alice.ID, bob.ID, `{"decision":"allow"}`)
	})
	t.Run("account lifecycle cascades and nested guard", func(t *testing.T) {
		// Direct legacy writes cannot masquerade as cascades; the app role
		// cannot delete parent accounts or install new triggers.
		if _, err := runtime.Exec("DELETE FROM auth.users WHERE id=$1", alice.ID); err == nil {
			t.Fatal("runtime can delete account")
		}
		if _, err := runtime.Exec("CREATE TRIGGER fake_delete BEFORE DELETE ON auth.contacts FOR EACH ROW EXECUTE FUNCTION auth.guard_dm_contact_write()"); err == nil {
			t.Fatal("runtime can install trigger")
		}
		if _, err := runtime.Exec("DELETE FROM auth.contacts WHERE user_id=$1 AND contact_id=$2", alice.ID, bob.ID); err == nil || !strings.Contains(err.Error(), "P0277") {
			t.Fatal("legacy direct row deletion bypassed guard", err)
		}

		// Negative control for the nested exception: a synthetic trigger
		// invokes DELETE on a contact with both live parents. Nesting does
		// not turn this into an FK cleanup.
		exec(`CREATE FUNCTION auth.test_nested_delete() RETURNS trigger LANGUAGE plpgsql
		AS $$ BEGIN DELETE FROM auth.contacts WHERE user_id=NEW.id; RETURN NEW; END $$`)
		exec("CREATE TRIGGER test_nested_delete AFTER UPDATE OF incoming_message_mode ON auth.users FOR EACH ROW EXECUTE FUNCTION auth.test_nested_delete()")
		setMode(bobJWT, "all") // already all, does not fire trigger
		status("PUT", settings, bobJWT, `{"mode":"manual_contacts"}`, 503)
		if count("SELECT count(*) FROM auth.contacts WHERE user_id=$1 AND contact_id=$2", bob.ID, alice.ID) != 1 {
			t.Fatal("forged nested DELETE removed live contact")
		}
		if got := status("GET", settings, bobJWT, "", 200); got != `{"mode":"all"}` {
			t.Fatal("mode write did not roll back")
		}
		exec("DROP TRIGGER test_nested_delete ON auth.users")
		exec("DROP FUNCTION auth.test_nested_delete()")

		// Persist revisions in both directions. Keep another pair to prove
		// cascading cleanup is scoped to the deleted account.
		status("DELETE", "/contacts/"+bob.ID, aliceJWT, "", 204)
		status("PUT", "/contacts/"+bob.ID, aliceJWT, "", 204)
		beforeContacts := count("SELECT count(*) FROM auth.contacts WHERE user_id=$1 OR contact_id=$1", alice.ID)
		beforeRevs := count("SELECT count(*) FROM auth.contact_revisions WHERE user_id=$1 OR contact_id=$1", alice.ID)
		beforeSessions := count("SELECT count(*) FROM auth.refresh_tokens WHERE user_id=$1", alice.ID)
		if beforeContacts != 2 || beforeRevs != 2 || beforeSessions == 0 {
			t.Fatal("missing positive cascade fixture", beforeContacts, beforeRevs, beforeSessions)
		}
		tx, err := db.BeginTx(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback() }()
		if _, err := tx.Exec("DELETE FROM auth.users WHERE id=$1", alice.ID); err != nil {
			t.Fatal("account cascade", err)
		}
		for _, table := range []string{"contacts", "contact_revisions"} {
			var n int
			if err := tx.QueryRow("SELECT count(*) FROM auth."+table+" WHERE user_id=$1 OR contact_id=$1", alice.ID).Scan(&n); err != nil || n != 0 {
				t.Fatal("cascade not atomic", table, n, err)
			}
		}
		if err := tx.Rollback(); err != nil {
			t.Fatal(err)
		}
		if count("SELECT count(*) FROM auth.contacts WHERE user_id=$1 OR contact_id=$1", alice.ID) != beforeContacts || count("SELECT count(*) FROM auth.contact_revisions WHERE user_id=$1 OR contact_id=$1", alice.ID) != beforeRevs {
			t.Fatal("rollback lost account pair data")
		}
		exec("DELETE FROM auth.users WHERE id=$1", alice.ID)
		exec("DELETE FROM auth.users WHERE id=$1", empty.ID)
		exec("DELETE FROM auth.users WHERE id=$1", missing)
		for _, id := range []string{alice.ID, empty.ID, missing} {
			if count("SELECT count(*) FROM auth.users WHERE id=$1", id) != 0 {
				t.Fatal("account remains", id)
			}
			if count("SELECT count(*) FROM auth.contacts WHERE user_id=$1 OR contact_id=$1", id) != 0 || count("SELECT count(*) FROM auth.contact_revisions WHERE user_id=$1 OR contact_id=$1", id) != 0 {
				t.Fatal("orphaned directed records", id)
			}
			decision(id, bob.ID, `{"decision":"deny"}`)
			decision(bob.ID, id, `{"decision":"deny"}`)
		}
		if count("SELECT count(*) FROM auth.refresh_tokens WHERE user_id=$1", alice.ID) != 0 {
			t.Fatal("account session not removed")
		}
		if identity, err := verifier.Verify(aliceJWT); err != nil || identity.UserID != alice.ID {
			t.Fatalf("deleted account fixture needs a still-valid access JWT: %v", err)
		}
		status("GET", settings, aliceJWT, "", 401)
		status("PUT", settings, "invalid-jwt", "{", 401)
		status("PUT", settings, aliceJWT, "{", 422)
		status("PUT", settings, aliceJWT, `{"mode":"unsupported"}`, 422)
		status("PUT", settings, aliceJWT, `{"mode":"all"}`, 401)
		if revision(bob.ID, dan.ID) != 1 {
			t.Fatal("cascade damaged unrelated revision")
		}
	})
}

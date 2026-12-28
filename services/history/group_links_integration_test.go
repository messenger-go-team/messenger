package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"github.com/messenger-go-team/messenger/services/history/internal/groups"
	"github.com/messenger-go-team/messenger/services/history/internal/later"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

const groupLinksMigration = "000016_group_links"

func groupLinkDatabase(t *testing.T) *sql.DB {
	t.Helper()
	db := historyDatabase(t)
	applyHistoryMigration(t, db, "000014_message_frame_guards")
	applyHistoryMigration(t, db, "000015_personal_message_edit")
	applyHistoryMigration(t, db, groupLinksMigration)
	return db
}

type groupLinkLog struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *groupLinkLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *groupLinkLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

type groupLinkReplica struct {
	groupsFixture
	repo *postgres.Repository
	role string
	log  *groupLinkLog
}

func newGroupLinkReplica(t *testing.T, db *sql.DB) groupLinkReplica {
	t.Helper()
	runtime, role := groupRuntime(t, db)
	groupExec(t, db, "GRANT SELECT, INSERT ON history.group_join_commands TO "+role+
		"; GRANT SELECT, INSERT, UPDATE (token, revision) ON history.group_links TO "+role)
	repo := &postgres.Repository{DB: runtime}
	verifier, err := jwtauth.New(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	users := testGroupUsers{}
	routes := chatRoutes(&chats.Service{Repo: repo, Users: users}, verifier, &reading.Service{Repo: repo, Users: users},
		&later.Service{Repo: &postgres.LaterRepository{DB: runtime}})
	groupRoutes(routes, groups.Service{Repo: repo}, verifier)
	groupMembershipRoutes(routes, groups.MembershipService{Repo: repo, Users: users}, verifier)
	groupLinkRoutes(routes, repo, verifier)
	groupReadRoutes(routes, repo, verifier)
	var ready atomic.Bool
	ready.Store(true)
	log := new(groupLinkLog)
	server := httptest.NewServer(newServiceHandlerWithReadiness(&ready, newLogger(log, "history", 0), routes, repo.GroupLinksReady))
	t.Cleanup(server.Close)
	return groupLinkReplica{groupsFixture{db: db, web: server}, repo, role, log}
}

func (f groupLinkReplica) request(t *testing.T, method, path, user, body, key string, tokens ...string) *http.Request {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), method, f.web.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if user != "" {
		req.Header.Set("Authorization", "Bearer "+historyJWT(t, user))
	}
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	for _, token := range tokens {
		req.Header.Add("X-Group-Link", token)
	}
	return req
}

type groupLinkReply struct {
	status int
	cache  []string
	body   []byte
	err    error
}

func (f groupLinkReplica) send(req *http.Request) groupLinkReply {
	response, err := f.web.Client().Do(req)
	if err != nil {
		return groupLinkReply{err: err}
	}
	defer func() { _ = response.Body.Close() }()
	p, err := io.ReadAll(response.Body)
	return groupLinkReply{response.StatusCode, response.Header.Values("Cache-Control"), p, err}
}

func checkGroupLinkResponse(t *testing.T, result groupLinkReply, status int, code string) []byte {
	t.Helper()
	if result.err != nil || result.status != status || len(result.cache) != 1 || result.cache[0] != "private, no-store" {
		t.Fatalf("group link response = %d cache=%v error=%v; want %d and private, no-store", result.status, result.cache, result.err, status)
	}
	if code != "" {
		var raw struct{ Code string }
		if err := json.Unmarshal(result.body, &raw); err != nil || raw.Code != code {
			t.Fatalf("error %q (parse %v); want %q", raw.Code, err, code)
		}
	}
	return result.body
}

func (f groupLinkReplica) action(t *testing.T, method, path, user, body, key string, status int, code string, tokens ...string) []byte {
	t.Helper()
	return checkGroupLinkResponse(t, f.send(f.request(t, method, path, user, body, key, tokens...)), status, code)
}

func currentGroupLink(t *testing.T, response []byte) (token, revision string) {
	t.Helper()
	var out groups.LinkState
	var body map[string]json.RawMessage
	if err := json.Unmarshal(response, &out); err != nil || out.Link == nil || !chats.ValidRPCID(out.Link.Revision) ||
		json.Unmarshal(response, &body) != nil || len(body) != 1 {
		t.Fatal("incorrect owner link envelope")
	}
	if !strings.HasPrefix(out.Link.URL, "/app/#/g/") {
		t.Fatal("link must be relative with fragment")
	}
	token = strings.TrimPrefix(out.Link.URL, "/app/#/g/")
	if _, valid := groups.ParseLinkToken(token); !valid {
		t.Fatal("non-canonical token")
	}
	return token, out.Link.Revision
}

func revisionBody(revision string) string {
	return fmt.Sprintf(`{"expected_revision":%q}`, revision)
}

func checkGroupLinkViewer(t *testing.T, f groupLinkReplica, group groups.Item, user, token, want string) {
	t.Helper()
	response := f.action(t, "GET", "/groups/link", user, "", "", 200, "", token)
	var result groups.LinkResolution
	var raw map[string]json.RawMessage
	if json.Unmarshal(response, &result) != nil || json.Unmarshal(response, &raw) != nil || len(raw) != 4 ||
		result.ID != group.ID || result.Type != "open" || result.Title != group.Title || result.Viewer != want ||
		bytes.Contains(response, []byte(token)) {
		t.Fatalf("unexpected preview or privilege: got viewer %q; want %q", result.Viewer, want)
	}
}

func checkGroupJoin(t *testing.T, result []byte, group groups.Item, wantPeriod string) string {
	t.Helper()
	var item groups.Item
	var raw map[string]json.RawMessage
	if json.Unmarshal(result, &item) != nil || json.Unmarshal(result, &raw) != nil || len(raw) != 8 ||
		item.ID != group.ID || item.Type != "open" || item.Title != group.Title || item.OwnerID != group.OwnerID ||
		item.CreatedAt.IsZero() || !chats.ValidRPCID(item.MembershipID) ||
		(wantPeriod != "" && item.MembershipID != wantPeriod) {
		t.Fatal("join did not return the current group list item")
	}
	return item.MembershipID
}

func TestGroupLinkLifecycleIntegration(t *testing.T) {
	db := groupLinkDatabase(t)
	a, b := newGroupLinkReplica(t, db), newGroupLinkReplica(t, db)
	group := a.create(t, userA, `{"type":"open","title":"Open group"}`)
	other := a.create(t, userA, `{"type":"open","title":"Other open group"}`)
	closedKind := a.create(t, userA, `{"type":"closed","title":"Private group"}`)
	path, join := "/groups/"+group.ID+"/link", "/groups/"+group.ID+"/join"
	key := messageKey(t)
	if got := strings.TrimSpace(string(a.action(t, "GET", path, userA, "", "", 200, ""))); got != `{"link":null}` {
		t.Fatal("GET before issuance must not create a link")
	}
	for _, method := range []string{"GET", "POST"} {
		a.action(t, method, "/groups/"+closedKind.ID+"/link", userA, `{"expected_revision":null}`, "", 409, "group_type_conflict")
		a.action(t, method, path, userB, `{"expected_revision":null}`, "", 404, "group_not_found")
		a.action(t, method, "/groups/bad/link", "", "invalid", "", 401, "unauthorized")
		a.action(t, method, "/groups/bad/link", userA, "invalid", "", 422, "invalid_group_id")
	}
	for _, invalid := range []string{`{}`, `{"expected_revision":42}`, `{"expected_revision":"invalid"}`,
		`{"Expected_Revision":null}`, `{"expected_revision":null,"expected_revision":null}`, `{"expected_revision":null,"extra":null}`} {
		a.action(t, "POST", path, userA, invalid, "", 422, "invalid_group_link_request")
	}
	a.action(t, "POST", path, userA, revisionBody(missing), "", 409, "group_link_revision_conflict")
	oldToken, oldRev := currentGroupLink(t, a.action(t, "POST", path, userA, `{"expected_revision":null}`, "", 200, ""))
	if tok, rev := currentGroupLink(t, b.action(t, "GET", path, userA, "", "", 200, "")); tok != oldToken || rev != oldRev {
		t.Fatal("replicas disagree on issued link")
	}
	invalidJWT := b.request(t, "GET", "/groups/link", "", "", "", oldToken)
	invalidJWT.Header.Set("Authorization", "Bearer invalid")
	checkGroupLinkResponse(t, b.send(invalidJWT), 401, "unauthorized")
	b.action(t, "GET", "/groups/link", "", "", "", 401, "unauthorized", oldToken)
	b.action(t, "GET", "/groups/link", userB, "", "", 404, "group_not_found")
	b.action(t, "GET", "/groups/link", userB, "", "", 404, "group_not_found", oldToken, oldToken)
	b.action(t, "GET", "/groups/link", userB, "", "", 404, "group_not_found", oldToken+"=")
	b.action(t, "GET", "/groups/link", userB, "", "", 404, "group_not_found", oldToken[:len(oldToken)-1]+"B")
	b.action(t, "POST", join, "", "", "invalid", 401, "unauthorized", oldToken)
	b.action(t, "POST", join, userB, "", "invalid", 422, "invalid_idempotency_key", oldToken)
	b.action(t, "GET", "/groups/link?token="+oldToken, userB, "", "", 404, "group_not_found")
	b.action(t, "GET", "/groups/"+oldToken+"/link", userB, "", "", 422, "invalid_group_id")
	requestID := b.request(t, "GET", "/groups/link", userB, "", "", oldToken)
	requestID.Header.Set("X-Request-ID", oldToken)
	response := checkGroupLinkResponse(t, b.send(requestID), 200, "")
	if bytes.Contains(response, []byte(oldToken)) {
		t.Fatal("preview exposed a credential")
	}
	b.action(t, oldToken, "/groups/link", userB, "", "", 405, "")
	duplicateKey := b.request(t, "POST", join, userB, "", key, oldToken)
	duplicateKey.Header.Add("Idempotency-Key", key)
	checkGroupLinkResponse(t, b.send(duplicateKey), 422, "invalid_idempotency_key")
	b.action(t, "POST", "/groups/"+other.ID+"/join", userB, "", key, 404, "group_not_found", oldToken)
	b.action(t, "POST", "/groups/"+closedKind.ID+"/join", userB, "", key, 404, "group_not_found", oldToken)
	if rows := b.list(t, userB); len(rows) != 0 {
		t.Fatal("resolve/failed joins must not affect membership")
	}
	checkGroupLinkViewer(t, b, group, userA, oldToken, "owner")
	checkGroupLinkViewer(t, b, group, userB, oldToken, "reader")

	messageID := groupSend(t, db, group.ID, userA, "message before join")
	joined := b.action(t, "POST", join, userB, "", key, 201, "", oldToken)
	period := checkGroupJoin(t, joined, group, "")
	groupBounds(t, db, period, 1, sql.NullInt64{})
	var item groups.Item
	if json.Unmarshal(joined, &item) != nil || item.LastMessage == nil || item.LastMessage.ID != messageID || item.Unread != 1 {
		t.Fatal("join must return the visible message and unread count from the admitted group")
	}
	checkGroupJoin(t, a.action(t, "POST", join, userB, "", strings.ToUpper(key), 200, "", oldToken), group, period)
	noOpKey := messageKey(t)
	checkGroupJoin(t, a.action(t, "POST", join, userB, "", noOpKey, 200, "", oldToken), group, period)
	checkGroupLinkViewer(t, a, group, userB, oldToken, "member")
	a.action(t, "GET", path, userB, "", "", 403, "group_owner_required", oldToken)
	a.action(t, "POST", path, userB, revisionBody(oldRev), "", 403, "group_owner_required")

	token, revision := currentGroupLink(t, b.action(t, "POST", path, userA, revisionBody(strings.ToUpper(oldRev)), "", 200, ""))
	if token == oldToken || revision == oldRev {
		t.Fatal("rotation did not replace both token and revision")
	}
	a.action(t, "POST", path, userA, revisionBody(oldRev), "", 409, "group_link_revision_conflict")
	a.action(t, "POST", path, userA, `{"expected_revision":null}`, "", 409, "group_link_revision_conflict")
	a.action(t, "GET", "/groups/link", userB, "", "", 404, "group_not_found", oldToken)
	a.action(t, "POST", join, userB, "", key, 404, "group_not_found", oldToken)
	if items := a.list(t, userB); len(items) != 1 || items[0].MembershipID != period {
		t.Fatal("rotation changed membership")
	}
	a.call(t, "GET", "/chats/groups/"+group.ID+"/members", userB, "", 200, "")
	checkGroupJoin(t, a.action(t, "POST", join, userB, "", key, 200, "", token), group, period)

	a.call(t, "DELETE", "/chats/groups/"+group.ID+"/members/"+period, userB, "", 204, "")
	checkGroupLinkViewer(t, b, group, userB, token, "reader")
	b.action(t, "POST", join, userB, "", key, 409, "group_join_stale", token)
	b.action(t, "POST", join, userB, "", noOpKey, 409, "group_join_stale", token)
	if items := b.list(t, userB); len(items) != 0 {
		t.Fatal("accepted replay silently reactivated membership")
	}
	rejoinKey := messageKey(t)
	second := checkGroupJoin(t, b.action(t, "POST", join, userB, "", rejoinKey, 201, "", token), group, "")
	if second == period {
		t.Fatal("rejoin must create a new period")
	}
	b.action(t, "POST", join, userB, "", key, 409, "group_join_stale", token)
	a.call(t, "DELETE", "/chats/groups/"+group.ID+"/members/"+group.MembershipID, userA, "", 204, "")
	a.action(t, "GET", path, userA, "", "", 404, "group_not_found")
	a.action(t, "POST", path, userA, revisionBody(revision), "", 404, "group_not_found")
	checkGroupLinkViewer(t, a, group, userB, token, "owner")
	if got, rev := currentGroupLink(t, a.action(t, "GET", path, userB, "", "", 200, "")); got != token || rev != revision {
		t.Fatal("owner transfer unexpectedly changed the link")
	}
	a.call(t, "DELETE", "/chats/groups/"+group.ID+"/members/"+second, userB, "", 204, "")
	b.action(t, "GET", "/groups/link", userB, "", "", 404, "group_not_found", token)
	b.action(t, "POST", join, userB, "", rejoinKey, 404, "group_not_found", token)
	a.action(t, "GET", path, userB, "", "", 404, "group_not_found")
	a.action(t, "POST", path, userB, revisionBody(revision), "", 404, "group_not_found")
	for _, f := range []groupLinkReplica{a, b} {
		logs := f.log.String()
		if !strings.Contains(logs, "http request") || strings.Contains(logs, oldToken) || strings.Contains(logs, token) {
			t.Fatal("access logs must be present without either token")
		}
	}
}

func TestGroupLinkConcurrentCommandsIntegration(t *testing.T) {
	db := groupLinkDatabase(t)
	a, b := newGroupLinkReplica(t, db), newGroupLinkReplica(t, db)
	group := a.create(t, userA, `{"type":"open","title":"Concurrent"}`)
	path, join := "/groups/"+group.ID+"/link", "/groups/"+group.ID+"/join"
	old, rev := currentGroupLink(t, a.action(t, "POST", path, userA, `{"expected_revision":null}`, "", 200, ""))
	run := func(r1, r2 *http.Request) []groupLinkReply {
		start, results := make(chan struct{}), make(chan groupLinkReply, 2)
		go func() { <-start; results <- a.send(r1) }()
		go func() { <-start; results <- b.send(r2) }()
		close(start)
		return []groupLinkReply{<-results, <-results}
	}
	var current string
	for _, reply := range run(a.request(t, "POST", path, userA, revisionBody(rev), ""), b.request(t, "POST", path, userA, revisionBody(rev), "")) {
		switch reply.status {
		case 200:
			if current != "" {
				t.Fatal("both matching revisions were accepted")
			}
			current, _ = currentGroupLink(t, checkGroupLinkResponse(t, reply, 200, ""))
		default:
			checkGroupLinkResponse(t, reply, 409, "group_link_revision_conflict")
		}
	}
	if current == "" || current == old {
		t.Fatal("no winning rotation")
	}

	key := messageKey(t)
	var created int
	var period string
	for _, reply := range run(a.request(t, "POST", join, userB, "", key, current), b.request(t, "POST", join, userB, "", key, current)) {
		want := 200
		if reply.status == 201 {
			created++
			want = 201
		}
		period = checkGroupJoin(t, checkGroupLinkResponse(t, reply, want, ""), group, period)
	}
	if created != 1 {
		t.Fatal("a concurrent duplicate must create one membership")
	}
	var stored int
	if err := db.QueryRow(`SELECT count(*) FROM history.group_join_commands WHERE chat_id=$1 AND user_id=$2`,
		group.ID, userB).Scan(&stored); err != nil || stored != 1 {
		t.Fatalf("stored keys = %d, %v; want 1", stored, err)
	}

	// A second independent replica is queued on the chat lock while the
	// previous valid link is replaced. Its authorization cannot be cached
	// from a snapshot taken before the lock was acquired.
	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	groupExec(t, tx, "SELECT id FROM history.chats WHERE id=$1 FOR UPDATE", group.ID)
	req := b.request(t, "POST", join, userC, "", messageKey(t), current)
	result := make(chan groupLinkReply, 1)
	go func() { result <- b.send(req) }()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for {
		var waiting bool
		err := db.QueryRowContext(ctx, `SELECT EXISTS (SELECT FROM pg_stat_activity
			WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT group_kind,group_closed_at%')`).Scan(&waiting)
		if err != nil {
			t.Fatalf("join did not reach the chat lock: %v", err)
		}
		if waiting {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	newToken := make([]byte, groups.LinkTokenBytes)
	_, _ = rand.Read(newToken)
	groupExec(t, tx, "UPDATE history.group_links SET token=$1,revision=gen_random_uuid() WHERE chat_id=$2", newToken, group.ID)
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	checkGroupLinkResponse(t, <-result, 404, "group_not_found")
	if items := a.list(t, userC); len(items) != 0 {
		t.Fatal("queued stale request started a period")
	}
	checkGroupLinkViewer(t, b, group, userC, base64.RawURLEncoding.EncodeToString(newToken), "reader")
}

func TestGroupLinkRuntimePermissionsIntegration(t *testing.T) {
	db := groupLinkDatabase(t)
	a, b := newGroupLinkReplica(t, db), newGroupLinkReplica(t, db)
	group := a.create(t, userA, `{"type":"open","title":"Runtime role"}`)
	path := "/groups/" + group.ID + "/link"
	token, _ := currentGroupLink(t, a.action(t, "POST", path, userA, `{"expected_revision":null}`, "", 200, ""))
	for _, query := range []string{
		"DELETE FROM history.group_links",
		"DELETE FROM history.group_join_commands",
		"UPDATE history.group_join_commands SET membership_id=gen_random_uuid()",
		"UPDATE history.group_links SET chat_id=gen_random_uuid()",
		"UPDATE history.group_member_state SET current_membership_id=NULL",
	} {
		if _, err := a.repo.DB.ExecContext(t.Context(), query); err == nil {
			t.Fatal("unexpected runtime grant:", query)
		}
	}
	ready := func(want int) {
		t.Helper()
		got := a.send(a.request(t, "GET", "/readyz", "", "", ""))
		if got.err != nil || got.status != want {
			t.Fatalf("readiness = %d, %v; want %d", got.status, got.err, want)
		}
	}
	ready(200)
	groupExec(t, db, "REVOKE INSERT ON history.group_join_commands FROM "+a.role)
	ready(503)
	groupExec(t, db, "GRANT INSERT ON history.group_join_commands TO "+a.role)
	groupExec(t, db, "REVOKE UPDATE (revision) ON history.group_links FROM "+a.role)
	if err := a.repo.GroupLinksReady(t.Context()); err == nil {
		t.Fatal("readiness missed a lost UPDATE(revision) grant")
	}
	if err := a.repo.DB.Close(); err != nil {
		t.Fatal(err)
	}
	a.action(t, "GET", "/groups/link", userB, "", "", 503, "service_unavailable", token)
	checkGroupLinkViewer(t, b, group, userB, token, "reader")
	if strings.Contains(a.log.String(), token) {
		t.Fatal("failed lookup leaked token")
	}
}

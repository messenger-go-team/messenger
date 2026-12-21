package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/authclient"
	"github.com/messenger-go-team/messenger/services/history/internal/groups"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
)

func newMembershipFixture(t *testing.T, db, runtime *sql.DB, service groups.MembershipService) groupsFixture {
	t.Helper()
	routes := newHistoryHTTPRoutes()
	verifier, err := jwtauth.New(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	groupRoutes(routes, groups.Service{Repo: &postgres.Repository{DB: runtime}}, verifier)
	groupMembershipRoutes(routes, service, verifier)
	web := httptest.NewServer(newServiceHandlerWithReadiness(&atomic.Bool{}, newLogger(io.Discard, "history", 0), routes, nil))
	t.Cleanup(web.Close)
	return groupsFixture{db: db, web: web}
}

func invite(t *testing.T, f groupsFixture, path, viewer, body string, keys []string, status int, code string) {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.web.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if viewer != "" {
		req.Header.Set("Authorization", "Bearer "+historyJWT(t, viewer))
	}
	req.Header.Set("Content-Type", "application/json")
	for _, k := range keys {
		req.Header.Add("Idempotency-Key", k)
	}
	res, err := f.web.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	b, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	if status == 204 {
		if res.StatusCode != 204 || len(b) != 0 || res.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("invite status/body/cache = %d / %s / %s", res.StatusCode, b, res.Header.Get("Cache-Control"))
		}
		return
	}
	assertGroupHTTP(t, res.StatusCode, res.Header, b, status, code)
}

func activeGroupPeriod(t *testing.T, db groupSQL, group, user string) sql.NullString {
	t.Helper()
	var period sql.NullString
	err := db.QueryRowContext(t.Context(), `SELECT current_membership_id FROM history.group_member_state WHERE chat_id=$1 AND user_id=$2`,
		group, user).Scan(&period)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		t.Fatal(err)
	}
	return period
}

func TestGroupMembershipManagementHTTPIntegration(t *testing.T) {
	db := historyDatabase(t)
	runtime, role := groupRuntime(t, db)
	var lookups atomic.Int32
	var authStatus atomic.Int32
	auth := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lookups.Add(1)
		if r.Method != "GET" || r.URL.Path != "/internal/users" || r.Header.Get("Authorization") != "Bearer "+serviceSecret {
			t.Error("not an internal exact lookup")
			w.WriteHeader(500)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch authStatus.Load() {
		case 500:
			w.WriteHeader(500)
			return
		case 404:
			w.WriteHeader(404)
			_, _ = io.WriteString(w, `{"code":"user_not_found","message":"not found"}`)
			return
		}
		if r.URL.Query().Get("username") != "bob_2" {
			t.Error("lookup did not normalize username")
			w.WriteHeader(500)
			return
		}
		_, _ = io.WriteString(w, `{"id":"`+userB+`","username":"Bob_2"}`)
	}))
	t.Cleanup(auth.Close)
	client := authclient.New(auth.URL, serviceSecret)
	f := newMembershipFixture(t, db, runtime, groups.MembershipService{
		Repo: &postgres.Repository{DB: runtime}, Users: testGroupUsers{}, Resolve: client.ResolveUsername,
	})
	group := f.create(t, userA, `{"type":"closed","title":"Закрытая"}`)
	open := f.create(t, userA, `{"type":"open","title":"Открытая"}`)
	path := "/chats/groups/" + group.ID + "/members"
	openPath := "/chats/groups/" + open.ID + "/members"
	key := messageKey(t)
	bob := `{"username":"Bob_2"}`

	invite(t, f, "/chats/groups/bad/members", "", "{}", nil, 401, "unauthorized")
	invite(t, f, "/chats/groups/bad/members", userA, "{}", nil, 422, "invalid_group_id")
	invite(t, f, path, userA, "{}", []string{key, key}, 422, "invalid_idempotency_key")
	invite(t, f, path, userA, `{"username":"Bob_2","username":"Bob_2"}`, []string{key}, 422, "invalid_group_request")
	invite(t, f, path, userA, `{"username":"bob-2"}`, []string{key}, 422, "invalid_group_username")
	invite(t, f, path, userC, bob, []string{key}, 404, "group_not_found")
	invite(t, f, openPath, userA, bob, []string{key}, 409, "group_type_conflict")
	f.call(t, "GET", path, userB, "", 404, "group_not_found")
	f.call(t, "DELETE", path+"/bad", userA, "", 422, "invalid_membership_id")
	if lookups.Load() != 0 {
		t.Fatal("invalid or unauthorized request accessed Auth")
	}

	authStatus.Store(500)
	invite(t, f, path, userA, bob, []string{key}, 503, "service_unavailable")
	authStatus.Store(404)
	invite(t, f, path, userA, bob, []string{key}, 422, "group_user_not_found")
	authStatus.Store(0)
	groupSend(t, db, group.ID, userA, "before first join")
	invite(t, f, path, userA, bob, []string{key}, 204, "")
	first := activeGroupPeriod(t, db, group.ID, userB).String
	groupBounds(t, db, first, 1, sql.NullInt64{})

	var roster groups.Members
	data := f.call(t, "GET", path, userB, "", 200, "")
	if err := json.Unmarshal(data, &roster); err != nil || roster.OwnerID != userA ||
		len(roster.Members) != 2 || roster.Members[0].MembershipID != group.MembershipID || roster.Members[1].MembershipID != first {
		t.Fatalf("incorrect roster: %s (%v)", data, err)
	}
	noOpKey := messageKey(t)
	invite(t, f, path, userA, bob, []string{noOpKey}, 204, "")
	calls := lookups.Load()
	invite(t, f, path, userB, bob, []string{key}, 403, "group_owner_required")
	f.call(t, "DELETE", path+"/"+missing, userB, "", 403, "group_owner_required")
	f.call(t, "DELETE", path+"/"+group.MembershipID, userB, "", 403, "group_owner_required")
	f.call(t, "DELETE", path+"/"+missing, userA, "", 404, "group_not_found")
	f.call(t, "DELETE", path+"/"+group.MembershipID, userA, "", 503, "service_unavailable")
	f.call(t, "DELETE", openPath+"/"+first, userA, "", 404, "group_not_found")
	if lookups.Load() != calls {
		t.Fatal("member invitation bypassed role check")
	}

	groupSend(t, db, group.ID, userB, "mine")
	groupSend(t, db, group.ID, userA, "first interval")
	f.call(t, "DELETE", path+"/"+first, userA, "", 204, "")
	f.call(t, "DELETE", path+"/"+first, userA, "", 204, "")
	f.call(t, "DELETE", path+"/"+first, userB, "", 204, "")
	f.call(t, "DELETE", path+"/"+first, userC, "", 404, "group_not_found")
	f.call(t, "GET", path, userB, "", 404, "group_not_found")
	if activeGroupPeriod(t, db, group.ID, userB).Valid || len(f.list(t, userB)) != 0 {
		t.Fatal("excluded user retained active membership")
	}
	groupBounds(t, db, first, 1, sql.NullInt64{Int64: 3, Valid: true})
	hidden := groupSend(t, db, group.ID, userA, "gap")

	authStatus.Store(500)
	invite(t, f, path, userA, `{"username":"BOB_2"}`, []string{strings.ToUpper(key)}, 204, "")
	invite(t, f, path, userA, bob, []string{noOpKey}, 204, "")
	invite(t, f, path, userA, `{"username":"Carol_3"}`, []string{key}, 409, "idempotency_conflict")
	if lookups.Load() != calls || activeGroupPeriod(t, db, group.ID, userB).Valid {
		t.Fatal("replay looked up Auth or reactivated an excluded member")
	}
	authStatus.Store(0)
	invite(t, f, path, userA, bob, []string{messageKey(t)}, 204, "")
	second := activeGroupPeriod(t, db, group.ID, userB).String
	if second == first {
		t.Fatal("rejoin reused the old period")
	}
	groupBounds(t, db, second, 4, sql.NullInt64{})
	f.call(t, "DELETE", path+"/"+first, userB, "", 204, "")
	f.call(t, "DELETE", path+"/"+first, userA, "", 204, "")
	list := f.list(t, userB)
	if len(list) != 1 || list[0].MembershipID != second || list[0].LastMessage == nil ||
		list[0].LastMessage.ID == hidden || list[0].LastMessage.Seq != 3 || list[0].Unread != 1 {
		t.Fatalf("group projection did not enforce closed history intervals: %+v", list)
	}
	groupSend(t, db, group.ID, userA, "second interval")
	list = f.list(t, userB)
	if list[0].LastMessage.Seq != 5 || list[0].Unread != 2 {
		t.Fatal("unread or latest message spans the gap", list[0])
	}
	f.call(t, "DELETE", path+"/"+second, userB, "", 204, "")
	groupBounds(t, db, second, 4, sql.NullInt64{Int64: 5, Valid: true})

	var accepts int
	if err := db.QueryRowContext(t.Context(), `SELECT count(*) FROM history.group_invite_commands WHERE chat_id=$1`,
		group.ID).Scan(&accepts); err != nil || accepts != 3 {
		t.Fatal("unexpected durable accepted key count", accepts, err)
	}
	// The production-style login can append accepted commands but not edit
	// them or mutate membership directly.
	if _, err := runtime.ExecContext(t.Context(), `DELETE FROM history.group_invite_commands`); err == nil {
		t.Fatalf("runtime role %s can delete accepted keys", role)
	} else {
		groupPGCode(t, err, "42501")
	}
}

func TestGroupInviteRechecksRoleAfterLookupIntegration(t *testing.T) {
	db := historyDatabase(t)
	runtime, _ := groupRuntime(t, db)
	group := groupCreate(t, db, "closed", 0)
	groupStart(t, db, group, userA, "owner")
	groupStart(t, db, group, userC, "member")
	repo := &postgres.Repository{DB: runtime}
	entered, resume := make(chan struct{}), make(chan struct{})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	key := messageKey(t)
	go func() {
		done <- repo.AddClosedGroupMember(ctx, userA, group, key, "bob_2", func(ctx context.Context, _ string) (string, error) {
			close(entered)
			select {
			case <-resume:
				return userB, nil
			case <-ctx.Done():
				return "", ctx.Err()
			}
		})
	}()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("invite did not start Auth lookup")
	}
	// Simulate the future owner-transfer transaction, acquiring the same
	// chat lock. It must not be blocked by the in-flight dependency call.
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `SELECT id FROM history.chats WHERE id=$1 FOR UPDATE`, group); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, `UPDATE history.group_member_state SET role='member' WHERE chat_id=$1 AND user_id=$2`, group, userA); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, `UPDATE history.group_member_state SET role='owner' WHERE chat_id=$1 AND user_id=$2`, group, userC); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	close(resume)
	select {
	case err := <-done:
		if !errors.Is(err, groups.ErrOwnerRequired) {
			t.Fatalf("invite used stale owner permission: %v", err)
		}
	case <-ctx.Done():
		t.Fatal("invite did not finish")
	}
	if activeGroupPeriod(t, db, group, userB).Valid {
		t.Fatal("former owner invited a member")
	}
}

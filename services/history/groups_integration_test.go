package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/lib/pq"
	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"github.com/messenger-go-team/messenger/services/history/internal/groups"
	"github.com/messenger-go-team/messenger/services/history/internal/later"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

type testGroupUsers struct{}

func (testGroupUsers) Lookup(_ context.Context, id string) (chats.User, error) {
	return chats.User{ID: id, Username: "test_" + id[:4]}, nil
}

type groupsFixture struct {
	db  *sql.DB
	web *httptest.Server
}

func newGroupsFixture(t *testing.T, db, runtime *sql.DB) groupsFixture {
	t.Helper()
	repo := &postgres.Repository{DB: runtime}
	verifier, err := jwtauth.New(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	users := testGroupUsers{}
	routes := chatRoutes(&chats.Service{Repo: repo, Users: users}, verifier, &reading.Service{Repo: repo, Users: users}, &later.Service{Repo: &postgres.LaterRepository{DB: runtime}})
	groupRoutes(routes, groups.Service{Repo: repo}, verifier)
	web := httptest.NewServer(routes.mux)
	t.Cleanup(web.Close)
	return groupsFixture{db: db, web: web}
}

func (f groupsFixture) call(t *testing.T, method, path, user, body string, want int, code string) []byte {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), method, f.web.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if user != "" {
		req.Header.Set("Authorization", "Bearer "+historyJWT(t, user))
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := f.web.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	data, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	if want == http.StatusNoContent {
		if res.StatusCode != want || len(data) != 0 || res.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("group mutation response = %d %v %s; want 204 and no-store", res.StatusCode, res.Header, data)
		}
		return data
	}
	assertGroupHTTP(t, res.StatusCode, res.Header, data, want, code)
	return data
}

func (f groupsFixture) create(t *testing.T, user, body string) groups.Item {
	t.Helper()
	data := f.call(t, "POST", "/chats/groups", user, body, 201, "")
	var raw map[string]json.RawMessage
	var item groups.Item
	if json.Unmarshal(data, &raw) != nil || len(raw) != 8 || string(raw["last_message"]) != "null" || string(raw["unread_count"]) != "0" ||
		json.Unmarshal(data, &item) != nil || !chats.ValidRPCID(item.ID) || !chats.ValidRPCID(item.MembershipID) || item.OwnerID != user ||
		item.CreatedAt.IsZero() || item.LastMessage != nil || item.Unread != 0 {
		t.Fatal("incorrect create response", string(data))
	}
	groupBounds(t, f.db, item.MembershipID, 0, sql.NullInt64{})
	return item
}

func (f groupsFixture) list(t *testing.T, user string) []groups.Item {
	t.Helper()
	data := f.call(t, "GET", "/chats/groups", user, "", 200, "")
	var out struct{ Groups []groups.Item }
	var raw map[string]json.RawMessage
	if json.Unmarshal(data, &raw) != nil || len(raw) != 1 || json.Unmarshal(data, &out) != nil || out.Groups == nil {
		t.Fatal("incorrect list response", string(data))
	}
	return out.Groups
}

func groupRuntime(t *testing.T, db *sql.DB) (*sql.DB, string) {
	t.Helper()
	var allowed bool
	if err := db.QueryRow(`SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname=current_user`).Scan(&allowed); err != nil {
		t.Fatal(err)
	}
	if !allowed {
		t.Skip("temporary login role requires CREATEROLE")
	}
	role := "groups_role_" + strings.ReplaceAll(messageKey(t), "-", "")[:12]
	password := messageKey(t)
	quoted := pq.QuoteIdentifier(role)
	groupExec(t, db, "CREATE ROLE "+quoted+" LOGIN PASSWORD "+pq.QuoteLiteral(password))
	cfg, err := pgx.ParseConfig(os.Getenv("HISTORY_TEST_DATABASE_URL"))
	if err != nil {
		t.Fatal("invalid test URL")
	}
	if err = db.QueryRow(`SELECT current_database()`).Scan(&cfg.Database); err != nil {
		t.Fatal(err)
	}
	cfg.User, cfg.Password = role, password
	runtime := stdlib.OpenDB(*cfg)
	t.Cleanup(func() {
		_ = runtime.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := db.ExecContext(ctx, "DROP OWNED BY "+quoted+"; DROP ROLE "+quoted); err != nil {
			t.Error(err)
		}
	})
	// Same relevant grants as production, deliberately no membership writes.
	groupExec(t, db, "GRANT USAGE ON SCHEMA history TO "+quoted+
		"; GRANT SELECT, INSERT ON history.chats,history.chat_members,history.personal_chat_pairs TO "+quoted+
		"; GRANT SELECT ON history.group_member_state,history.group_membership_periods,history.messages,history.attachments TO "+quoted+
		"; GRANT UPDATE(last_seq) ON history.chats TO "+quoted+
		"; GRANT SELECT, INSERT ON history.group_invite_commands TO "+quoted+
		"; GRANT SELECT ON history.message_events TO "+quoted+
		"; GRANT EXECUTE ON FUNCTION history.start_group_membership(uuid,uuid,text),history.end_group_membership(uuid,uuid,uuid) TO "+quoted)
	return runtime, quoted
}

func TestGroupCreationAndLegacyListIntegration(t *testing.T) {
	db := historyDatabase(t)
	runtime, role := groupRuntime(t, db)
	f := newGroupsFixture(t, db, runtime)
	peer := `{"user_id":"` + userB + `"}`
	f.call(t, "POST", "/chats/personal", userA, peer, 201, "")
	before := f.call(t, "GET", "/chats", userA, "", 200, "")
	if list := f.list(t, userA); len(list) != 0 {
		t.Fatal(list)
	}
	group := f.create(t, userA, `{"type":"closed","title":"\u0085Рабочая  группа\u3000"}`)
	if group.Type != "closed" || group.Title != "Рабочая  группа" {
		t.Fatal(group)
	}
	open := f.create(t, userA, `{"type":"open","title":"Open"}`)
	again := f.create(t, userA, `{"type":"open","title":"Open"}`)
	if open.ID == again.ID || open.MembershipID == again.MembershipID || open.Type != "open" {
		t.Fatal(open, again)
	}
	if got := f.list(t, userA); len(got) != 3 {
		t.Fatal(got)
	}
	if other := f.list(t, userB); len(other) != 0 {
		t.Fatal(other)
	}
	if after := f.call(t, "GET", "/chats", userA, "", 200, ""); string(after) != string(before) {
		t.Fatal("personal list changed", string(after))
	}
	f.call(t, "POST", "/chats/personal", userA, peer, 200, "")

	var roleValue string
	err := db.QueryRow(`SELECT role FROM history.group_member_state WHERE chat_id=$1 AND user_id=$2`, group.ID, userA).Scan(&roleValue)
	if err != nil || roleValue != "owner" {
		t.Fatal(roleValue, err)
	}
	_, err = db.Exec(`UPDATE history.chats SET group_kind='open' WHERE id=$1`, group.ID)
	groupPGCode(t, err, "23514")

	// Revoke only the second operation. The INSERT must be rolled back, not left
	// as an orphan, and a valid retry after restoring grants must work.
	groupExec(t, db, "REVOKE EXECUTE ON FUNCTION history.start_group_membership(uuid,uuid,text) FROM "+role)
	const rejected = `{"type":"open","title":"Atomic test"}`
	f.call(t, "POST", "/chats/groups", userA, rejected, 503, "service_unavailable")
	var count int
	if err := db.QueryRow(`SELECT count(*) FROM history.chats WHERE title='Atomic test'`).Scan(&count); err != nil || count != 0 {
		t.Fatal(count, err)
	}
	groupExec(t, db, "GRANT EXECUTE ON FUNCTION history.start_group_membership(uuid,uuid,text) TO "+role)
	f.create(t, userA, rejected)
}

func TestGroupListVisibilityAndOrderIntegration(t *testing.T) {
	db := historyDatabase(t)
	f := newGroupsFixture(t, db, db)
	closed := f.create(t, userB, `{"type":"closed","title":"Closed"}`)
	groupSend(t, db, closed.ID, userB, "before first join")
	first := groupStart(t, db, closed.ID, userA, "member")
	groupSend(t, db, closed.ID, userB, "visible incoming")
	lastVisible := groupSend(t, db, closed.ID, userA, "visible outgoing")
	groupExec(t, db, `UPDATE history.group_member_state SET last_read_seq=1,last_delivered_seq=2 WHERE chat_id=$1 AND user_id=$2`, closed.ID, userA)
	groupEnd(t, db, closed.ID, userA, first, true)
	groupSend(t, db, closed.ID, userB, "hidden after exit")
	groupSend(t, db, closed.ID, userB, "hidden before rejoin")
	if got := f.list(t, userA); len(got) != 0 {
		t.Fatal("former member could see group", got)
	}
	current := groupStart(t, db, closed.ID, userA, "member")
	assertClosed := func(want string, seq, unread int64) {
		t.Helper()
		got := f.list(t, userA)
		if len(got) != 1 || got[0].ID != closed.ID || got[0].OwnerID != userB || got[0].MembershipID != current ||
			got[0].LastMessage == nil || got[0].LastMessage.ID != want || got[0].LastMessage.Seq != seq || got[0].Unread != unread {
			t.Fatalf("closed group view = %+v, want %s at %d with unread=%d", got, want, seq, unread)
		}
	}
	assertClosed(lastVisible, 3, 1)
	next := groupSend(t, db, closed.ID, userB, "visible again")
	// The maximum visible seq wins even if a lower seq's timestamp is later.
	groupExec(t, db, `UPDATE history.messages SET created_at='2026-03-01T10:00:00Z' WHERE id=$1`, lastVisible)
	groupExec(t, db, `UPDATE history.messages SET created_at='2026-01-01T10:00:00Z' WHERE id=$1`, next)
	assertClosed(next, 6, 2)
	var read, delivered int64
	if err := db.QueryRow(`SELECT last_read_seq,last_delivered_seq FROM history.group_member_state WHERE chat_id=$1 AND user_id=$2`, closed.ID, userA).Scan(&read, &delivered); err != nil || read != 1 || delivered != 2 {
		t.Fatal("listing mutated cursor", read, delivered, err)
	}
	open := f.create(t, userB, `{"type":"open","title":"Open history"}`)
	old := groupSend(t, db, open.ID, userB, "before open join")
	groupExec(t, db, `UPDATE history.messages SET created_at='2026-02-01T10:00:00Z' WHERE id=$1`, old)
	newMember := groupStart(t, db, open.ID, userA, "member")
	empty := f.create(t, userA, `{"type":"closed","title":"Empty"}`)
	empty2 := f.create(t, userA, `{"type":"closed","title":"Empty 2"}`)
	got := f.list(t, userA)
	empties := []string{empty.ID, empty2.ID}
	if empties[0] > empties[1] {
		empties[0], empties[1] = empties[1], empties[0]
	}
	wantOrder := []string{open.ID, closed.ID, empties[0], empties[1]}
	var gotOrder []string
	for _, item := range got {
		gotOrder = append(gotOrder, item.ID)
	}
	if !reflect.DeepEqual(gotOrder, wantOrder) || got[0].LastMessage == nil || got[0].LastMessage.ID != old ||
		got[0].MembershipID != newMember || got[0].Unread != 1 || got[2].LastMessage != nil || got[3].LastMessage != nil {
		t.Fatal("open history, empty groups or sort", got)
	}
	if other := f.list(t, userC); len(other) != 0 {
		t.Fatal("outside groups leaked", other)
	}
}

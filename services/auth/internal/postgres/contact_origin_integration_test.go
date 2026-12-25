package postgres

import (
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/lib/pq"
	"github.com/messenger-go-team/messenger/services/auth/internal/auth"
)

func TestContactStorageOriginIntegration(t *testing.T) {
	raw := os.Getenv("AUTH_TEST_DATABASE_URL")
	if raw == "" {
		t.Skip("set AUTH_TEST_DATABASE_URL to run Auth PostgreSQL integration tests")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User == nil {
		t.Fatal("invalid Auth test database URL")
	}
	admin, err := sql.Open("pgx", u.String())
	if err != nil {
		t.Fatal("open test database admin connection failed")
	}
	t.Cleanup(func() { _ = admin.Close() })
	name := fmt.Sprintf("auth_contact_origin_%d", time.Now().UnixNano())
	if _, err := admin.ExecContext(t.Context(), "CREATE DATABASE "+pq.QuoteIdentifier(name)); err != nil {
		t.Fatal("create isolated Auth database:", err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec("DROP DATABASE " + pq.QuoteIdentifier(name) + " WITH (FORCE)"); err != nil {
			t.Error("drop isolated test DB:", err)
		}
	})
	u.Path = "/" + name
	db, err := sql.Open("pgx", u.String())
	if err != nil {
		t.Fatal("open isolated Auth test database failed")
	}
	t.Cleanup(func() { _ = db.Close() })
	files, err := filepath.Glob("../../migrations/*.up.sql")
	if err != nil || len(files) == 0 {
		t.Fatal("missing Auth migrations:", err)
	}
	for _, path := range files {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.ExecContext(t.Context(), string(data)); err != nil {
			t.Fatal(err)
		}
	}
	repo := New(db)
	ctx := t.Context()
	alice, err := repo.CreateUser(ctx, "alice", "test-hash")
	if err != nil {
		t.Fatal(err)
	}
	bob, err := repo.CreateUser(ctx, "bob", "test-hash")
	if err != nil {
		t.Fatal(err)
	}
	check := func(want auth.ContactOrigin) (string, time.Time) {
		t.Helper()
		var got auth.ContactOrigin
		var xmin string
		var added time.Time
		if err := db.QueryRowContext(ctx, `SELECT origin,xmin::text,created_at FROM auth.contacts WHERE user_id=$1 AND contact_id=$2`,
			alice.ID, bob.ID).Scan(&got, &xmin, &added); err != nil || got != want {
			t.Fatalf("origin=%q want %q; %v", got, want, err)
		}
		return xmin, added
	}
	addAuto := func() error { return repo.upsertContact(ctx, alice.ID, bob.ID, auth.ContactAuto) }
	if err := addAuto(); err != nil {
		t.Fatal(err)
	}
	autoVersion, added := check(auth.ContactAuto)
	if err := addAuto(); err != nil {
		t.Fatal(err)
	}
	if version, _ := check(auth.ContactAuto); version != autoVersion {
		t.Fatal("duplicate auto rewrote contact")
	}
	if err := repo.AddContact(ctx, alice.ID, bob.ID); err != nil {
		t.Fatal(err)
	}
	manualVersion, promoted := check(auth.ContactManual)
	if !promoted.Equal(added) {
		t.Fatal("promotion changed creation timestamp")
	}
	if err := addAuto(); err != nil {
		t.Fatal(err)
	}
	if version, _ := check(auth.ContactManual); version != manualVersion {
		t.Fatal("auto rewrote manual")
	}
	if err := repo.AddContact(ctx, alice.ID, bob.ID); err != nil {
		t.Fatal(err)
	}
	if version, _ := check(auth.ContactManual); version != manualVersion {
		t.Fatal("manual repeat rewrote contact")
	}

	for range 4 {
		if err := repo.RemoveContact(ctx, alice.ID, bob.ID); err != nil {
			t.Fatal(err)
		}
		start, results := make(chan struct{}), make(chan error, 2)
		go func() { <-start; results <- addAuto() }()
		go func() { <-start; results <- repo.AddContact(ctx, alice.ID, bob.ID) }()
		close(start)
		for range 2 {
			if err := <-results; err != nil {
				t.Fatal(err)
			}
		}
		check(auth.ContactManual)
	}
	if reversed, err := repo.ListContacts(ctx, bob.ID); err != nil || len(reversed) != 0 {
		t.Fatal("opposite pair changed:", reversed, err)
	}
}

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/lib/pq"
)

func testPrivacyMigration(t *testing.T) {
	// Up applies every available migration. Limit this historical round trip
	// to v5, while the general integration round trip still uses the full set.
	fixture := t.TempDir()
	path := filepath.Join("services", "auth", "migrations")
	target := filepath.Join(fixture, path)
	if err := os.MkdirAll(target, 0700); err != nil {
		t.Fatal(err)
	}
	for version := 1; version <= 5; version++ {
		for _, direction := range []string{"up", "down"} {
			files, err := filepath.Glob(filepath.Join(path, fmt.Sprintf("%06d_*.%s.sql", version, direction)))
			if err != nil || len(files) != 1 {
				t.Fatalf("Auth v%d %s migration: expected one file, got %v (%v)", version, direction, files, err)
			}
			body, err := os.ReadFile(files[0])
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(target, filepath.Base(files[0])), body, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	t.Chdir(fixture)

	config, db := newMigrationTestDatabase(t)
	if err := migrateService("auth", directionUp, 1, config); err != nil {
		t.Fatal(err)
	}
	if err := migrateService("auth", directionDown, 1, config); err != nil {
		t.Fatal(err)
	}
	assertMigrationTestInt(t, db, "SELECT count(*) FROM public.auth_schema_migrations WHERE version=4 AND NOT dirty", 1)
	execMigrationTestSQL(t, db, `INSERT INTO auth.users(id, username, username_normalized, password_hash) VALUES
 ('10000000-0000-4000-8000-000000000001','one','one','hash'),
 ('10000000-0000-4000-8000-000000000002','two','two','hash')`)
	execMigrationTestSQL(t, db, `INSERT INTO auth.contacts(user_id,contact_id,created_at) VALUES
 ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000002','2023-01-01T00:00:00Z')`)
	migrate := func(direction string, steps int) {
		t.Helper()
		if err := migrateService("auth", direction, steps, config); err != nil {
			t.Fatal(err)
		}
	}
	migrate(directionUp, 1)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM auth.users WHERE incoming_message_mode='all'", 2)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM auth.contacts WHERE origin='manual' AND created_at='2023-01-01T00:00:00Z'", 1)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM auth.dm_policy_activation WHERE NOT enabled", 1)
	// Old binary operations remain legal while disabled.
	execMigrationTestSQL(t, db, `INSERT INTO auth.contacts(user_id,contact_id) VALUES
 ('10000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001') ON CONFLICT DO NOTHING`)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM auth.contact_revisions", 0)
	migrate(directionDown, 1)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM auth.contacts WHERE origin='manual'", 2)
	migrate(directionUp, 1)

	held, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = held.Rollback() }()
	if _, err = held.Exec("LOCK TABLE auth.contacts IN ACCESS SHARE MODE"); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	if err := migrateService("auth", directionDown, 1, config); err == nil {
		t.Fatal("downgrade behind active table lock succeeded")
	}
	if time.Since(start) > 5*time.Second {
		t.Fatal("downgrade did not promptly refuse contention")
	}
	assertMigrationTestInt(t, db, "SELECT count(*) FROM public.auth_schema_migrations WHERE version=5 AND NOT dirty", 1)
	_ = held.Rollback()
	execMigrationTestSQL(t, db, "UPDATE auth.dm_policy_activation SET enabled=true")
	if err := migrateService("auth", directionDown, 1, config); err == nil {
		t.Fatal("destroyed active contract")
	}
	assertMigrationTestInt(t, db, "SELECT count(*) FROM public.auth_schema_migrations WHERE version=5 AND NOT dirty", 1)
	// SQL itself vetoes even if an operator bypasses the wrapper's preflight.
	down, err := os.ReadFile("services/auth/migrations/000005_incoming_message_policy.down.sql")
	if err != nil {
		t.Fatal(err)
	}
	conn, err := db.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	_, err = conn.ExecContext(t.Context(), string(down))
	var pqErr *pq.Error
	if !errors.As(err, &pqErr) || pqErr.Code != "P0275" {
		t.Fatalf("SQL down error: %v", err)
	}
	_, _ = conn.ExecContext(t.Context(), "ROLLBACK")
	for _, statement := range []string{"UPDATE auth.dm_policy_activation SET enabled=false", "DELETE FROM auth.dm_policy_activation", "TRUNCATE auth.dm_policy_activation"} {
		if _, err := db.Exec(statement); err == nil {
			t.Fatal("reset succeeded:", statement)
		}
	}
	assertMigrationTestInt(t, db, "SELECT count(*) FROM auth.dm_policy_activation WHERE enabled", 1)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM auth.contacts", 2)
}

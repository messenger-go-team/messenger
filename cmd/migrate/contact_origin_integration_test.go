package main

import (
	"database/sql"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/lib/pq"
)

func testContactOriginMigration(t *testing.T) {
	config, db := newMigrationTestDatabase(t)
	move := func(direction string, want int) {
		t.Helper()
		if err := migrateService("auth", direction, 1, config); err != nil {
			t.Fatal(err)
		}
		assertMigrationTestInt(t, db, "SELECT version FROM public.auth_schema_migrations WHERE NOT dirty", want)
	}
	move(directionUp, 4)
	move(directionDown, 3)
	execMigrationTestSQL(t, db, `INSERT INTO auth.users(id,username,username_normalized,password_hash)
     VALUES ('11111111-1111-4111-8111-111111111111','Alice','alice','test-hash'),
            ('22222222-2222-4222-8222-222222222222','BOB','bob','test-hash'),
            ('33333333-3333-4333-8333-333333333333','Zulu','zulu','test-hash')`)
	const oldInsert = `INSERT INTO auth.contacts(user_id,contact_id,created_at)
      VALUES($1,$2,'2026-01-02T03:04:05Z') ON CONFLICT(user_id,contact_id) DO NOTHING`
	const a, b, c = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"
	execMigrationTestSQL(t, db, oldInsert, a, b)
	locked := func(direction, lock, expected string) {
		t.Helper()
		tx, err := db.BeginTx(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback() }()
		if _, err := tx.ExecContext(t.Context(), lock); err != nil {
			t.Fatal(err)
		}
		if err := migrateService("auth", direction, 1, config); migrationSQLState(err) != pq.ErrorCode(expected) {
			t.Fatalf("want %s on lock contention, got %v", expected, err)
		}
	}
	locked(directionUp, "LOCK auth.contacts IN ACCESS SHARE MODE", "P0271")
	assertMigrationTestInt(t, db, "SELECT version FROM public.auth_schema_migrations WHERE NOT dirty", 3)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM information_schema.columns WHERE table_schema='auth' AND table_name='contacts' AND column_name='origin'", 0)
	move(directionUp, 4)
	assertMigrationTestInt(t, db, `SELECT count(*) FROM auth.contacts
        WHERE user_id='11111111-1111-4111-8111-111111111111' AND contact_id='22222222-2222-4222-8222-222222222222'
        AND origin='manual' AND created_at='2026-01-02T03:04:05Z'`, 1)
	execMigrationTestSQL(t, db, oldInsert, b, a)
	execMigrationTestSQL(t, db, oldInsert, b, a)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM auth.contacts WHERE origin='manual'", 2)
	for _, invalid := range []struct {
		value any
		code  pq.ErrorCode
	}{{nil, "23502"}, {"third", "23514"}, {"", "23514"}} {
		_, err := db.Exec(`INSERT INTO auth.contacts(user_id,contact_id,origin) VALUES($1,$2,$3)`, a, c, invalid.value)
		var pg *pq.Error
		if !errors.As(err, &pg) || pg.Code != invalid.code {
			t.Fatalf("invalid origin %v accepted: %v", invalid.value, err)
		}
	}
	t.Run("preflight refuses conflicting DDL lock without waiting", func(t *testing.T) {
		lock, err := db.BeginTx(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = lock.Rollback() }()
		if _, err := lock.ExecContext(t.Context(), "LOCK auth.contacts IN ACCESS EXCLUSIVE MODE"); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- migrateService("auth", directionDown, 1, config) }()
		select {
		case err := <-done:
			var pg *pq.Error
			if !errors.As(err, &pg) || pg.Code != "55P03" || !strings.Contains(err.Error(), "rollback preflight") {
				t.Fatalf("want NOWAIT preflight refusal, got %v", err)
			}
		case <-time.After(3 * time.Second):
			if err := lock.Rollback(); err != nil {
				t.Error(err)
			}
			// Let the negative control finish; do not leak a live migrator.
			if err := <-done; err != nil {
				t.Log(err)
			}
			t.Fatal("preflight waited on a conflicting DDL lock")
		}
		assertMigrationTestInt(t, db, "SELECT version FROM public.auth_schema_migrations WHERE NOT dirty", 4)
	})
	locked(directionDown, "LOCK auth.contacts IN ROW EXCLUSIVE MODE", "P0273")
	assertMigrationTestInt(t, db, "SELECT version FROM public.auth_schema_migrations WHERE NOT dirty", 4)
	execMigrationTestSQL(t, db, `INSERT INTO auth.contacts(user_id,contact_id,origin) VALUES($1,$2,'auto')`, a, c)
	if err := migrateService("auth", directionDown, 1, config); err == nil || !strings.Contains(err.Error(), "automatic contacts") {
		t.Fatalf("down must veto stored auto: %v", err)
	}
	assertMigrationTestInt(t, db, "SELECT version FROM public.auth_schema_migrations WHERE NOT dirty", 4)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM auth.contacts WHERE origin='auto'", 1)
	// An operator/migrator that already passed preflight must still be vetoed
	// inside the locked DDL transaction if an auto row was committed meanwhile.
	assertSQLVeto := func(db *sql.DB) {
		t.Helper()
		sqlText, err := os.ReadFile("services/auth/migrations/000004_contact_origin.down.sql")
		if err != nil {
			t.Fatal(err)
		}
		conn, err := db.Conn(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = conn.Close() }()
		_, err = conn.ExecContext(t.Context(), string(sqlText))
		var pg *pq.Error
		if !errors.As(err, &pg) || pg.Code != "P0272" {
			t.Fatalf("DDL must also veto, got %v", err)
		}
		if _, err := conn.ExecContext(t.Context(), "ROLLBACK"); err != nil {
			t.Fatal(err)
		}
	}
	assertSQLVeto(db)
	execMigrationTestSQL(t, db, "DELETE FROM auth.contacts WHERE origin='auto'")
	move(directionDown, 3)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM auth.contacts WHERE created_at='2026-01-02T03:04:05Z'", 2)
	move(directionUp, 4)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM auth.contacts WHERE origin='manual'", 2)
}

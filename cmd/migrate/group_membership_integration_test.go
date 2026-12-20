package main

import (
	"context"
	"database/sql"
	"strings"
	"testing"
	"time"
)

func testHistoryGroupMembershipRollback(t *testing.T) {
	cfg, db := newMigrationTestDatabase(t)
	applyHistoryV9ForGroupTest(t, cfg)
	if err := migrateService("history", directionDown, 1, cfg); err != nil {
		t.Fatal(err)
	}
	const (
		chat = "11111111-1111-4111-8111-111111111111"
		user = "22222222-2222-4222-8222-222222222222"
	)
	execMigrationTestSQL(t, db, `
INSERT INTO history.chats(id,type,last_seq) VALUES ('11111111-1111-4111-8111-111111111111','personal',1);
INSERT INTO history.chat_members(chat_id,user_id,role,last_read_seq,last_delivered_seq)
VALUES ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','member',1,1);
INSERT INTO history.messages(chat_id,seq,sender_id,client_msg_id,body)
VALUES ('11111111-1111-4111-8111-111111111111',1,'22222222-2222-4222-8222-222222222222',gen_random_uuid(),'before v9')`)
	applyHistoryV9ForGroupTest(t, cfg)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.chat_participants", 1)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.messages WHERE body = 'before v9'", 1)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.chat_members WHERE last_read_seq=1 AND last_delivered_seq=1", 1)
	if err := migrateService("history", directionDown, 1, cfg); err != nil {
		t.Fatal(err)
	}
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history_schema_migrations WHERE version=8 AND NOT dirty", 1)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.messages WHERE body = 'before v9'", 1)
	execMigrationTestSQL(t, db, "UPDATE history.chats SET last_seq=2 WHERE id=$1", chat)
	execMigrationTestSQL(t, db, `INSERT INTO history.messages(chat_id,seq,sender_id,client_msg_id,body)
		VALUES ($1,2,$2,gen_random_uuid(),'after downgrade')`, chat, user)
	applyHistoryV9ForGroupTest(t, cfg)

	// The first group's insert is invisible to rollback preflight. The SQL
	// guard must recheck after it acquires the exclusive lock and not leave
	// history_schema_migrations dirty on its intentional refusal.
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `INSERT INTO history.chats(type,group_kind) VALUES ('group','closed')`); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- migrateService("history", directionDown, 1, cfg) }()
	waitForGroupMigrationLockRetry(t, ctx, db, done)
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	assertVeto := func(err error) {
		t.Helper()
		if err == nil || !strings.Contains(err.Error(), "group data or retained authors prevent History v9 downgrade") {
			t.Fatalf("expected rollback veto, got %v", err)
		}
		assertMigrationTestInt(t, db, "SELECT count(*) FROM history_schema_migrations WHERE version=9 AND NOT dirty", 1)
		assertMigrationTestInt(t, db, "SELECT count(*) FROM history.chats WHERE group_kind='closed'", 1)
		assertMigrationTestInt(t, db, "SELECT count(*) FROM history.messages", 2)
	}
	select {
	case err := <-done:
		assertVeto(err)
	case <-ctx.Done():
		t.Fatal("rollback did not return after release")
	}
	assertVeto(migrateService("history", directionDown, 1, cfg))
}

// A separate backend with the same database is only sleeping here after a
// failed NOWAIT attempt. Observe that interleaving instead of racing sleeps
// in the test against DDL or waiting for a lock the migration must not queue.
func waitForGroupMigrationLockRetry(t *testing.T, ctx context.Context, db *sql.DB, done <-chan error) {
	t.Helper()
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case err := <-done:
			t.Fatalf("migration ended before its lock retry: %v", err)
		case <-ctx.Done():
			t.Fatal("migration never entered its lock retry")
		case <-ticker.C:
			var retrying bool
			if err := db.QueryRowContext(ctx, `SELECT EXISTS (
				SELECT FROM pg_stat_activity WHERE datname=current_database()
				AND pid<>pg_backend_pid() AND wait_event_type='Timeout' AND wait_event='PgSleep'
			)`).Scan(&retrying); err != nil {
				t.Fatal(err)
			}
			if retrying {
				return
			}
		}
	}
}

func testHistoryGroupMembershipLockContention(t *testing.T) {
	cfg, db := newMigrationTestDatabase(t)
	applyHistoryV9ForGroupTest(t, cfg)
	if err := migrateService("history", directionDown, 1, cfg); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		direction  string
		reader     string
		state      string
		version    int
		after      int
		groupTable bool
	}{
		{directionUp, "SELECT count(*) FROM history.messages", "P0252", 8, 9, false},
		{directionDown, "SELECT count(*) FROM history.group_membership_periods", "P0253", 9, 8, true},
	} {
		t.Run(tc.direction, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback() }()
			var count int
			if err := tx.QueryRowContext(ctx, tc.reader).Scan(&count); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { done <- migrateService("history", tc.direction, 1, cfg) }()
			waitForGroupMigrationLockRetry(t, ctx, db, done)

			// The v8 Later reader may take messages before chats. The v9
			// reader can already hold periods when a downgrade begins.
			// Both must acquire chats while the migration retries, before
			// we release the lock that prevents the migration from running.
			if _, err := tx.ExecContext(ctx, "SET LOCAL lock_timeout='250ms'"); err != nil {
				t.Fatal(err)
			}
			if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM history.chats").Scan(&count); err != nil {
				t.Fatal("migration retained a partial lock on chats:", err)
			}
			select {
			case err := <-done:
				if state := migrationSQLState(err); string(state) != tc.state {
					t.Fatalf("expected a retryable lock veto %s, got %s: %v", tc.state, state, err)
				}
			case <-ctx.Done():
				t.Fatal("migration waited indefinitely for the reader")
			}
			assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", tc.version)
			var hasTable, hasColumn bool
			if err := db.QueryRowContext(ctx, `SELECT
				to_regclass('history.group_membership_periods') IS NOT NULL,
				EXISTS (SELECT FROM information_schema.columns
					WHERE table_schema='history' AND table_name='chats' AND column_name='group_kind')
			`).Scan(&hasTable, &hasColumn); err != nil {
				t.Fatal(err)
			}
			if hasTable != tc.groupTable || hasColumn != tc.groupTable {
				t.Fatalf("veto left partial DDL, group table=%t group_kind=%t", hasTable, hasColumn)
			}
			if err := tx.Commit(); err != nil {
				t.Fatal(err)
			}
			if tc.direction == directionUp {
				if err := migrateService("history", directionUp, 1, cfg); err != nil {
					t.Fatal("migration did not succeed after reader committed:", err)
				}
				assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", migrationTestVersion("history"))
				if err := migrateService("history", directionDown, migrationTestVersion("history")-9, cfg); err != nil {
					t.Fatal(err)
				}
			} else if err := migrateService("history", directionDown, 1, cfg); err != nil {
				t.Fatal("migration did not succeed after reader committed:", err)
			}
			assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", tc.after)
		})
	}
}

func applyHistoryV9ForGroupTest(t *testing.T, cfg databaseConfig) {
	t.Helper()
	if err := migrateService("history", directionUp, 1, cfg); err != nil {
		t.Fatal(err)
	}
	if err := migrateService("history", directionDown, migrationTestVersion("history")-9, cfg); err != nil {
		t.Fatal(err)
	}
}

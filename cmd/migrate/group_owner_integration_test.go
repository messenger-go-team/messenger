package main

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/lib/pq"
)

const (
	ownerTestChat = "11111111-1111-4111-8111-111111111111"
	ownerTestA    = "22222222-2222-4222-8222-222222222222"
	ownerTestB    = "33333333-3333-4333-8333-333333333333"
)

func seedOwnerGroup(t *testing.T, db *sql.DB) {
	t.Helper()
	execMigrationTestSQL(t, db, `INSERT INTO history.chats(id,type,group_kind,title)
		VALUES($1,'group','open','owner fixture')`, ownerTestChat)
	execMigrationTestSQL(t, db, `SELECT history.start_group_membership($1,$2,'owner')`, ownerTestChat, ownerTestA)
}

const ownerExitSQL = `SELECT history.end_group_membership($1, $2, (
	SELECT current_membership_id FROM history.group_member_state WHERE chat_id=$1 AND user_id=$2))`

func applyHistoryV12ForOwnerTest(t *testing.T, cfg databaseConfig) {
	t.Helper()
	if err := migrateService("history", directionUp, 1, cfg); err != nil {
		t.Fatal(err)
	}
	if steps := migrationTestVersion("history") - 12; steps > 0 {
		if err := migrateService("history", directionDown, steps, cfg); err != nil {
			t.Fatal(err)
		}
	}
}

func testGroupOwnerSchemaRollback(t *testing.T) {
	cfg, db := newMigrationTestDatabase(t)
	applyHistoryV11ForInviteTest(t, cfg)
	const legacyChat = "44444444-4444-4444-8444-444444444444"
	execMigrationTestSQL(t, db, `INSERT INTO history.chats(id,type,last_seq) VALUES($1,'personal',1)`, legacyChat)
	seedOwnerGroup(t, db)
	execMigrationTestSQL(t, db, `SELECT history.start_group_membership($1,$2,'member')`, ownerTestChat, ownerTestB)
	role := pq.QuoteIdentifier(cfg.name + "_runtime")
	execMigrationTestSQL(t, db, "CREATE ROLE "+role+" NOLOGIN")
	t.Cleanup(func() {
		if _, err := db.Exec("DROP OWNED BY " + role + "; DROP ROLE " + role); err != nil {
			t.Error(err)
		}
	})
	execMigrationTestSQL(t, db, "GRANT EXECUTE ON FUNCTION history.start_group_membership(uuid,uuid,text),history.end_group_membership(uuid,uuid,uuid) TO "+role)
	checkGrants := func() {
		t.Helper()
		var granted, public bool
		err := db.QueryRow(`SELECT bool_and(has_function_privilege($1, p.oid, 'EXECUTE')),
			bool_or(EXISTS (SELECT FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))
			FROM pg_proc p WHERE oid IN ('history.start_group_membership(uuid,uuid,text)'::regprocedure,
				'history.end_group_membership(uuid,uuid,uuid)'::regprocedure)`, cfg.name+"_runtime").Scan(&granted, &public)
		if err != nil || !granted || public {
			t.Fatalf("membership ACL runtime=%t PUBLIC=%t (%v)", granted, public, err)
		}
	}
	change := func(direction string, want int) {
		t.Helper()
		if direction == directionUp {
			applyHistoryV12ForOwnerTest(t, cfg)
		} else if err := migrateService("history", direction, 1, cfg); err != nil {
			t.Fatal(err)
		}
		assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", want)
		checkGrants()
	}

	change(directionUp, 12)
	assertMigrationTestInt(t, db, `SELECT count(*) FROM pg_constraint WHERE
		conrelid='history.chats'::regclass AND conname='chats_group_closed_at_chk' AND NOT convalidated`, 1)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.chats WHERE id='"+legacyChat+"' AND type='personal' AND last_seq=1 AND group_closed_at IS NULL", 1)
	for _, query := range []string{
		`INSERT INTO history.chats(type,group_closed_at) VALUES('personal',clock_timestamp())`,
		"UPDATE history.chats SET group_closed_at=clock_timestamp() WHERE id='" + legacyChat + "'",
	} {
		_, err := db.Exec(query)
		var pg *pq.Error
		if !errors.As(err, &pg) || pg.Code != "23514" || pg.Constraint != "chats_group_closed_at_chk" {
			t.Fatalf("new invalid personal tombstone bypassed CHECK: %v", err)
		}
	}
	execMigrationTestSQL(t, db, ownerExitSQL, ownerTestChat, ownerTestA)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.group_member_state WHERE role='owner' AND user_id='"+ownerTestB+"'", 1)
	// Transfer itself does not prevent schema rollback. The previous binary
	// can continue reading the promoted owner and the retained periods.
	change(directionDown, 11)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.group_membership_periods WHERE left_through_seq IS NOT NULL", 1)
	if _, err := db.Exec(ownerExitSQL, ownerTestChat, ownerTestB); err == nil || !strings.Contains(err.Error(), "owner must be transferred") {
		t.Fatalf("v11 owner veto was not restored: %v", err)
	}
	change(directionUp, 12)
	execMigrationTestSQL(t, db, ownerExitSQL, ownerTestChat, ownerTestB)
	if err := migrateService("history", directionDown, 1, cfg); err == nil || !strings.Contains(err.Error(), "closed groups prevent History v12 downgrade") {
		t.Fatalf("expected a refusal to discard the closure, got %v", err)
	}
	assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", 12)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.chats WHERE group_closed_at IS NOT NULL", 1)
}

func testGroupOwnerSchemaLockContention(t *testing.T) {
	cfg, db := newMigrationTestDatabase(t)
	applyHistoryV11ForInviteTest(t, cfg)
	for _, tc := range []struct {
		direction, code string
		before, after   int
	}{
		{directionUp, "P0260", 11, 12},
		{directionDown, "P0261", 12, 11},
	} {
		t.Run(tc.direction, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			reader, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = reader.Rollback() }()
			if _, err := reader.ExecContext(ctx, `SELECT count(*) FROM history.chats`); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { done <- migrateService("history", tc.direction, 1, cfg) }()
			waitForGroupMigrationLockRetry(t, ctx, db, done)
			select {
			case err := <-done:
				if got := migrationSQLState(err); string(got) != tc.code {
					t.Fatalf("expected %s, got %s: %v", tc.code, got, err)
				}
			case <-ctx.Done():
				t.Fatal("migration waited indefinitely on a chat read lock")
			}
			assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", tc.before)
			if err := reader.Commit(); err != nil {
				t.Fatal(err)
			}
			if tc.direction == directionUp {
				applyHistoryV12ForOwnerTest(t, cfg)
			} else if err := migrateService("history", tc.direction, 1, cfg); err != nil {
				t.Fatal("migration must succeed after releasing the reader:", err)
			}
			assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", tc.after)
		})
	}
}

func testGroupOwnerDowngradeRace(t *testing.T) {
	cfg, db := newMigrationTestDatabase(t)
	applyHistoryV12ForOwnerTest(t, cfg)
	seedOwnerGroup(t, db)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	writer, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = writer.Rollback() }()
	if _, err := writer.ExecContext(ctx, ownerExitSQL, ownerTestChat, ownerTestA); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- migrateService("history", directionDown, 1, cfg) }()
	waitForGroupMigrationLockRetry(t, ctx, db, done)
	if err := writer.Commit(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if migrationSQLState(err) != "P0262" {
			t.Fatalf("expected locked closure veto P0262, got %v", err)
		}
	case <-ctx.Done():
		t.Fatal("migration did not return after the writer committed")
	}
	assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", 12)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.chats WHERE group_closed_at IS NOT NULL", 1)
}

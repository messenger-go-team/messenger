package main

import (
	"bytes"
	"context"
	"database/sql"
	"strings"
	"testing"
	"time"
)

const eventTestChat = "56000000-0000-4000-8000-000000000001"
const eventTestMessage = "57000000-0000-4000-8000-000000000001"
const eventTestCommand = "58000000-0000-4000-8000-000000000001"

func seedPreJournal(t *testing.T, db *sql.DB) {
	t.Helper()
	execMigrationTestSQL(t, db, `INSERT INTO history.chats(id,type,last_seq) VALUES($1,'personal',9)`, eventTestChat)
	execMigrationTestSQL(t, db, `INSERT INTO history.chat_members(chat_id,user_id,role,last_read_seq,last_delivered_seq)
		VALUES($1,$2,'member',4,4)`, eventTestChat, ownerTestA)
	execMigrationTestSQL(t, db, `INSERT INTO history.messages(id,chat_id,sender_id,client_msg_id,seq,body,created_at)
		VALUES($1,$2,$3,gen_random_uuid(),4,'old body','2026-01-02T03:04:05Z')`,
		eventTestMessage, eventTestChat, ownerTestA)
}

func testMessageEventSchemaRoundTrip(t *testing.T) {
	for _, initial := range []int{9, 12} {
		t.Run(map[int]string{9: "production v9", 12: "staging v12"}[initial], func(t *testing.T) {
			cfg, db := newMigrationTestDatabase(t)
			if err := migrateService("history", directionUp, 1, cfg); err != nil {
				t.Fatal(err)
			}
			if err := migrateService("history", directionDown, migrationTestVersion("history")-initial, cfg); err != nil {
				t.Fatal(err)
			}
			seedPreJournal(t, db)
			for step := 0; step < 2; step++ {
				if err := migrateService("history", directionUp, 1, cfg); err != nil {
					t.Fatal(err)
				}
				assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", 13)
				assertMigrationTestInt(t, db, `SELECT count(*) FROM history.message_events
					WHERE seq=4 AND message_seq=4 AND kind='message.new' AND viewer_id IS NULL
					  AND occurred_at='2026-01-02T03:04:05Z' AND message_id='`+eventTestMessage+"'", 1)
				assertMigrationTestInt(t, db, "SELECT last_seq FROM history.chats", 9)
				assertMigrationTestInt(t, db, `SELECT count(*) FROM history.chat_members
					WHERE last_read_seq=4 AND last_delivered_seq=4`, 1)
				if err := migrateService("history", directionDown, 13-initial, cfg); err != nil {
					t.Fatal(err)
				}
				assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", initial)
				assertMigrationTestInt(t, db, "SELECT count(*) FROM history.messages WHERE seq=4 AND body='old body'", 1)
			}
		})
	}
}

func testMessageEventSchemaLockContention(t *testing.T) {
	cfg, db := newMigrationTestDatabase(t)
	if err := migrateService("history", directionUp, 1, cfg); err != nil {
		t.Fatal(err)
	}
	if err := migrateService("history", directionDown, 1, cfg); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		direction, query, code string
		before, after          int
	}{
		{directionUp, "LOCK TABLE history.messages IN ROW EXCLUSIVE MODE", "P0263", 12, 13},
		{directionDown, "SELECT * FROM history.message_events LIMIT 0", "P0264", 13, 12},
	} {
		t.Run(tc.direction, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			tx, err := db.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback() }()
			if _, err := tx.ExecContext(ctx, tc.query); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { done <- migrateService("history", tc.direction, 1, cfg) }()
			waitForGroupMigrationLockRetry(t, ctx, db, done)
			select {
			case err := <-done:
				if got := migrationSQLState(err); string(got) != tc.code {
					t.Fatalf("expected a bounded veto %s, got %s: %v", tc.code, got, err)
				}
			case <-ctx.Done():
				t.Fatal("migration queued indefinitely")
			}
			assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", tc.before)
			if err := tx.Commit(); err != nil {
				t.Fatal(err)
			}
			if err := migrateService("history", tc.direction, 1, cfg); err != nil {
				t.Fatal(err)
			}
			assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", tc.after)
		})
	}
}

func testMessageEventSchemaDowngradeRace(t *testing.T) {
	cfg, db := newMigrationTestDatabase(t)
	if err := migrateService("history", directionUp, 1, cfg); err != nil {
		t.Fatal(err)
	}
	seedPreJournal(t, db)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `SELECT * FROM history.record_message_mutation(
		$1,$2,$3,$4,'message.hidden',1::smallint,$5)`, eventTestChat, eventTestMessage, ownerTestA,
		eventTestCommand, bytes.Repeat([]byte{7}, 32)); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- migrateService("history", directionDown, 1, cfg) }()
	waitForGroupMigrationLockRetry(t, ctx, db, done)
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if migrationSQLState(err) != "P0265" {
			t.Fatalf("expected locked mutation veto, got %v", err)
		}
	case <-ctx.Done():
		t.Fatal("migration did not return after releasing writer")
	}
	assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", 13)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.message_mutation_commands", 1)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.message_mutation_events", 1)
	if err := migrateService("history", directionDown, 1, cfg); err == nil ||
		!strings.Contains(err.Error(), "message mutations prevent History v13 downgrade") {
		t.Fatalf("expected preflight mutation veto, got %v", err)
	}
}

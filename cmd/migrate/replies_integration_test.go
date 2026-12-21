package main

import (
	"context"
	"database/sql"
	"strings"
	"testing"
	"time"
)

func applyHistoryV10ForReplyTest(t *testing.T, cfg databaseConfig) {
	t.Helper()
	if err := migrateService("history", directionUp, 1, cfg); err != nil {
		t.Fatal(err)
	}
	if err := migrateService("history", directionDown, migrationTestVersion("history")-10, cfg); err != nil {
		t.Fatal(err)
	}
}

func testHistoryReplySchemaRollback(t *testing.T) {
	cfg, db := newMigrationTestDatabase(t)
	applyHistoryV9ForGroupTest(t, cfg)
	const chat = "11111111-1111-4111-8111-111111111111"
	const user = "22222222-2222-4222-8222-222222222222"
	const orig = "33333333-3333-4333-8333-333333333333"
	execMigrationTestSQL(t, db, `
INSERT INTO history.chats(id,type,last_seq) VALUES ('11111111-1111-4111-8111-111111111111','personal',1);
INSERT INTO history.chat_members(chat_id,user_id,role) VALUES ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','member');
INSERT INTO history.messages(id,chat_id,seq,sender_id,client_msg_id,body) VALUES (
'33333333-3333-4333-8333-333333333333','11111111-1111-4111-8111-111111111111',1,
'22222222-2222-4222-8222-222222222222',gen_random_uuid(),'old message')`)
	applyHistoryV10ForReplyTest(t, cfg)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.messages WHERE reply_to_message_id IS NULL", 1)
	if err := migrateService("history", directionDown, 1, cfg); err != nil {
		t.Fatal(err)
	}
	assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", 9)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.messages WHERE body='old message'", 1)
	applyHistoryV10ForReplyTest(t, cfg)

	// Simulate the last successful reply commit just after preflight but
	// before the migration can acquire ACCESS EXCLUSIVE.
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	writer, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = writer.Rollback() }()
	if _, err := writer.ExecContext(ctx, `INSERT INTO history.messages(chat_id,seq,sender_id,client_msg_id,body,reply_to_message_id)
        VALUES($1,2,$2,gen_random_uuid(),'new reply',$3)`, chat, user, orig); err != nil {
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
		if migrationSQLState(err) != "P0256" {
			t.Fatalf("expected P0256, got %v", err)
		}
	case <-ctx.Done():
		t.Fatal("down did not finish")
	}
	assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", 10)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.messages WHERE reply_to_message_id IS NOT NULL", 1)
	if err := migrateService("history", directionDown, 1, cfg); err == nil || !strings.Contains(err.Error(), "saved replies prevent History v10 downgrade") {
		t.Fatal(err)
	}
	assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", 10)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.messages", 2)
}

func testHistoryReplySchemaLockContention(t *testing.T) {
	cfg, db := newMigrationTestDatabase(t)
	applyHistoryV9ForGroupTest(t, cfg)
	for _, tc := range []struct {
		direction, code           string
		version, after, hasColumn int
	}{
		{directionUp, "P0254", 9, 10, 0},
		{directionDown, "P0255", 10, 9, 1},
	} {
		t.Run(tc.direction, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback() }()
			var n int
			if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM history.messages").Scan(&n); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { done <- migrateService("history", tc.direction, 1, cfg) }()
			waitForGroupMigrationLockRetry(t, ctx, db, done)
			select {
			case err := <-done:
				if string(migrationSQLState(err)) != tc.code {
					t.Fatalf("expected %s, got %v", tc.code, err)
				}
			case <-ctx.Done():
				t.Fatal("migration waited indefinitely")
			}
			assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", tc.version)
			assertMigrationTestInt(t, db, "SELECT count(*) FROM information_schema.columns WHERE table_schema='history' AND table_name='messages' AND column_name='reply_to_message_id'", tc.hasColumn)
			if err := tx.Commit(); err != nil {
				t.Fatal(err)
			}
			if tc.direction == directionUp {
				applyHistoryV10ForReplyTest(t, cfg)
			} else if err := migrateService("history", directionDown, 1, cfg); err != nil {
				t.Fatal(err)
			}
			assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", tc.after)
		})
	}
}

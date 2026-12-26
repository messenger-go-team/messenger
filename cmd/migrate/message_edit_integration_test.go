package main

import (
	"context"
	"strings"
	"testing"
	"time"
)

func testPersonalMessageEditSchema(t *testing.T) {
	cfg, db := newMigrationTestDatabase(t)
	run := func(direction string) {
		t.Helper()
		if err := migrateService("history", direction, 1, cfg); err != nil {
			t.Fatal(err)
		}
	}
	version := func(want int) {
		t.Helper()
		assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", want)
	}
	run(directionUp)
	version(15)
	assertMigrationTestInt(t, db, "SELECT enabled::int FROM history.message_edit_gate", 0)
	run(directionDown)
	version(14)
	seedPreJournal(t, db)
	run(directionUp)
	version(15)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.messages WHERE seq=4 AND body='old body'", 1)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.message_original_send_fingerprints", 0)

	block, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = block.Rollback() }()
	if _, err := block.ExecContext(t.Context(), "LOCK TABLE history.message_original_send_fingerprints IN ACCESS EXCLUSIVE MODE"); err != nil {
		t.Fatal(err)
	}
	if err := migrateService("history", directionDown, 1, cfg); err == nil || !strings.Contains(err.Error(), "History v15 downgrade locks") {
		t.Fatalf("expected preflight lock refusal, got %v", err)
	}
	version(15)
	if err := block.Rollback(); err != nil {
		t.Fatal(err)
	}
	execMigrationTestSQL(t, db, "UPDATE history.message_frame_gate SET enabled=true")
	execMigrationTestSQL(t, db, "UPDATE history.message_edit_gate SET enabled=true")
	if err := migrateService("history", directionDown, 1, cfg); err == nil ||
		!strings.Contains(err.Error(), "prevent History v15 downgrade") {
		t.Fatalf("enabled edit gate did not veto clean downgrade: %v", err)
	}
	version(15)
	execMigrationTestSQL(t, db, "SELECT * FROM history.edit_personal_message($1,$2,$3,$4,'new body',false)",
		eventTestChat, eventTestMessage, ownerTestA, eventTestCommand)
	execMigrationTestSQL(t, db, "UPDATE history.message_edit_gate SET enabled=false")
	if err := migrateService("history", directionDown, 1, cfg); err == nil ||
		!strings.Contains(err.Error(), "prevent History v15 downgrade") {
		t.Fatalf("recorded edit did not veto clean downgrade: %v", err)
	}
	version(15)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.messages WHERE seq=4 AND body='new body'", 1)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.message_original_send_fingerprints", 1)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.message_mutation_events WHERE seq=10 AND message_seq=4", 1)
}

func testPersonalMessageEditDowngradeRace(t *testing.T) {
	cfg, db := newMigrationTestDatabase(t)
	if err := migrateService("history", directionUp, 1, cfg); err != nil {
		t.Fatal(err)
	}
	seedPreJournal(t, db)
	execMigrationTestSQL(t, db, "UPDATE history.message_frame_gate SET enabled=true")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, "UPDATE history.message_edit_gate SET enabled=true"); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, "SELECT * FROM history.edit_personal_message($1,$2,$3,$4,'new body',false)",
		eventTestChat, eventTestMessage, ownerTestA, eventTestCommand); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, "UPDATE history.message_edit_gate SET enabled=false"); err != nil {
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
		if code := migrationSQLState(err); code != "P0273" {
			t.Fatalf("expected locked v15 mutation veto, got %v (%s)", err, code)
		}
	case <-ctx.Done():
		t.Fatal("migration did not return after releasing edit writer")
	}
	assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", 15)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.messages WHERE seq=4 AND body='new body'", 1)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.message_original_send_fingerprints", 1)
}

package main

import (
	"strings"
	"testing"
)

func testFrameGuardSchema(t *testing.T) {
	cfg, db := newMigrationTestDatabase(t)
	if err := migrateService("history", directionUp, 1, cfg); err != nil {
		t.Fatal(err)
	}
	assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", 14)
	assertMigrationTestInt(t, db, "SELECT enabled::int FROM history.message_frame_gate", 0)
	if err := migrateService("history", directionDown, 1, cfg); err != nil {
		t.Fatal(err)
	}
	assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", 13)
	seedPreJournal(t, db)
	if err := migrateService("history", directionUp, 1, cfg); err != nil {
		t.Fatal(err)
	}
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.messages WHERE seq=4 AND body='old body'", 1)
	execMigrationTestSQL(t, db, "UPDATE history.message_frame_gate SET enabled=true")
	if err := migrateService("history", directionDown, 1, cfg); err == nil ||
		!strings.Contains(err.Error(), "prevent History v14 downgrade") {
		t.Fatalf("no clean rollback veto: %v", err)
	}
	assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", 14)
	execMigrationTestSQL(t, db, "UPDATE history.message_frame_gate SET enabled=false")
	if err := migrateService("history", directionDown, 1, cfg); err != nil {
		t.Fatal(err)
	}
	assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", 13)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.messages WHERE seq=4 AND body='old body'", 1)
}

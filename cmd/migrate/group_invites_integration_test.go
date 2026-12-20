package main

import (
	"strings"
	"testing"
)

func testGroupInviteSchemaRollback(t *testing.T) {
	cfg, db := newMigrationTestDatabase(t)
	applyHistoryV9ForGroupTest(t, cfg)
	if err := migrateService("history", directionUp, 1, cfg); err != nil {
		t.Fatal(err)
	}
	assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", 11)
	if err := migrateService("history", directionDown, 1, cfg); err != nil {
		t.Fatal(err)
	}
	assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", 10)
	if err := migrateService("history", directionUp, 1, cfg); err != nil {
		t.Fatal(err)
	}
	execMigrationTestSQL(t, db, `
INSERT INTO history.chats(id,type,group_kind,title) VALUES
 ('11111111-1111-4111-8111-111111111111','group','closed','test');
SELECT history.start_group_membership(
 '11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','owner');
INSERT INTO history.group_invite_commands(chat_id,inviter_id,command_key,username) VALUES (
 '11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222',gen_random_uuid(),'fixture_b');`)
	if err := migrateService("history", directionDown, 1, cfg); err == nil ||
		!strings.Contains(err.Error(), "accepted group invitations prevent History v11 downgrade") {
		t.Fatalf("expected a refusal to discard accepted keys, got %v", err)
	}
	assertMigrationTestInt(t, db, "SELECT version FROM history_schema_migrations WHERE NOT dirty", 11)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.group_invite_commands", 1)
}

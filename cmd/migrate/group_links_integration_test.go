package main

import (
	"strings"
	"testing"
)

func testGroupLinkSchema(t *testing.T) {
	cfg, db := newMigrationTestDatabase(t)
	const version = "SELECT version FROM history_schema_migrations WHERE NOT dirty"
	if err := migrateService("history", directionUp, 1, cfg); err != nil {
		t.Fatal(err)
	}
	assertMigrationTestInt(t, db, version, 16)
	if err := migrateService("history", directionDown, 1, cfg); err != nil {
		t.Fatal("empty link migration must roll back:", err)
	}
	assertMigrationTestInt(t, db, version, 15)
	assertMigrationTestInt(t, db, "SELECT (to_regclass('history.group_links') IS NULL)::int", 1)

	seedPreJournal(t, db)
	// v15 already has real committed edits before the additive v16 upgrade.
	execMigrationTestSQL(t, db, "UPDATE history.message_frame_gate SET enabled=true")
	execMigrationTestSQL(t, db, "UPDATE history.message_edit_gate SET enabled=true")
	applyEdit := func(wantDuplicate bool) {
		t.Helper()
		var eventSeq, originalSeq int
		var duplicate bool
		err := db.QueryRow("SELECT * FROM history.edit_personal_message($1,$2,$3,$4,'edited before links',false)",
			eventTestChat, eventTestMessage, ownerTestA, eventTestCommand).Scan(&eventSeq, &originalSeq, &duplicate)
		if err != nil || eventSeq != 10 || originalSeq != 4 || duplicate != wantDuplicate {
			t.Fatalf("edit receipt = %d, %d, %t, %v; want 10, 4, %t", eventSeq, originalSeq, duplicate, err, wantDuplicate)
		}
	}
	applyEdit(false)
	applyEdit(true)
	assertEdited := func() {
		t.Helper()
		assertMigrationTestInt(t, db, "SELECT count(*) FROM history.messages WHERE seq=4 AND body='edited before links'", 1)
		assertMigrationTestInt(t, db, "SELECT count(*) FROM history.message_original_send_fingerprints", 1)
		assertMigrationTestInt(t, db, "SELECT count(*) FROM history.message_mutation_events WHERE seq=10 AND message_seq=4", 1)
		assertMigrationTestInt(t, db, "SELECT count(*) FROM history.message_mutation_commands", 1)
		assertMigrationTestInt(t, db, "SELECT count(*) FROM history.chat_members WHERE last_read_seq=4 AND last_delivered_seq=4", 1)
		applyEdit(true)
		var matches, suppressed bool
		err := db.QueryRow("SELECT * FROM history.check_original_personal_send($1,$2,$3,'old body',NULL,'{}'::uuid[])",
			eventTestChat, eventTestMessage, ownerTestA).Scan(&matches, &suppressed)
		if err != nil || !matches || suppressed {
			t.Fatal("original send fingerprint lost after schema transition", matches, suppressed, err)
		}
	}
	assertEdited()
	execMigrationTestSQL(t, db, `INSERT INTO history.chats (id,type,group_kind,title)
		VALUES ('00000000-0000-4000-8000-000000000031','group','open','Before links');
		SELECT history.start_group_membership('00000000-0000-4000-8000-000000000031',
			'00000000-0000-4000-8000-000000000032','owner')`)
	upLock, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = upLock.Rollback() }()
	if _, err := upLock.Exec("LOCK history.chats IN SHARE ROW EXCLUSIVE MODE"); err != nil {
		t.Fatal(err)
	}
	if err := migrateService("history", directionUp, 1, cfg); err == nil ||
		!strings.Contains(err.Error(), "could not lock History group link parents for up") {
		t.Fatalf("expected migration lock refusal, got %v", err)
	}
	if err := upLock.Rollback(); err != nil {
		t.Fatal(err)
	}
	assertMigrationTestInt(t, db, version, 15)
	if err := migrateService("history", directionUp, 1, cfg); err != nil {
		t.Fatal(err)
	}
	assertMigrationTestInt(t, db, version, 16)
	assertEdited()
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.chats WHERE title='Before links'", 1)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.group_links", 0)

	// Empty v16 can be rolled back even with edits. A request to continue
	// below v15 must preserve both schemas because v15 has durable edits.
	execMigrationTestSQL(t, db, "UPDATE history.message_edit_gate SET enabled=false")
	if err := migrateService("history", directionDown, 2, cfg); err == nil ||
		!strings.Contains(err.Error(), "prevent History v15 downgrade") {
		t.Fatalf("expected preserved v15 edit veto on multi-step rollback, got %v", err)
	}
	assertMigrationTestInt(t, db, version, 16)
	if err := migrateService("history", directionDown, 1, cfg); err != nil {
		t.Fatal("v16 rollback must not remove v15 edits:", err)
	}
	assertMigrationTestInt(t, db, version, 15)
	assertEdited()
	if err := migrateService("history", directionDown, 1, cfg); err == nil ||
		!strings.Contains(err.Error(), "prevent History v15 downgrade") {
		t.Fatalf("v15 rollback unexpectedly succeeded: %v", err)
	}
	assertMigrationTestInt(t, db, version, 15)
	if err := migrateService("history", directionUp, 1, cfg); err != nil {
		t.Fatal(err)
	}
	assertMigrationTestInt(t, db, version, 16)
	assertEdited()

	downLock, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = downLock.Rollback() }()
	if _, err := downLock.Exec("LOCK history.chats IN ACCESS SHARE MODE"); err != nil {
		t.Fatal(err)
	}
	if err := migrateService("history", directionDown, 1, cfg); err == nil ||
		!strings.Contains(err.Error(), "could not lock History group link tables for down") {
		t.Fatalf("expected rollback lock refusal, got %v", err)
	}
	if err := downLock.Rollback(); err != nil {
		t.Fatal(err)
	}
	assertMigrationTestInt(t, db, version, 16)

	execMigrationTestSQL(t, db, `INSERT INTO history.group_links (chat_id,token)
		SELECT id,decode(repeat('42',32),'hex') FROM history.chats WHERE title='Before links'`)
	if err := migrateService("history", directionDown, 1, cfg); err == nil ||
		!strings.Contains(err.Error(), "issued group links or accepted join commands prevent schema downgrade") {
		t.Fatalf("expected durable-row rollback refusal, got %v", err)
	}
	assertMigrationTestInt(t, db, version, 16)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.group_links", 1)
	assertMigrationTestInt(t, db, "SELECT count(*) FROM history.group_member_state WHERE role='owner'", 1)
}

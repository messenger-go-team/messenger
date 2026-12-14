package main

import (
	"context"
	"strings"
	"testing"
	"time"
)

func testHistoryAttachmentRollback(t *testing.T) {
	cfg, db := newMigrationTestDatabase(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := migrateService("history", directionUp, 1, cfg); err != nil {
		t.Fatal(err)
	}
	const chat = "11111111-1111-1111-1111-111111111111"
	if _, err := db.ExecContext(ctx, "INSERT INTO history.chats(id, type) VALUES ($1,'personal')", chat); err != nil {
		t.Fatal(err)
	}
	const insert = `INSERT INTO history.attachments(chat_id,uploader_id,filename,content_type,size_bytes,reserved_bytes,state)
		VALUES($1,'22222222-2222-2222-2222-222222222222','x','text/plain',0,1,'uploading')`
	assertVersion := func(wantVersion int, wantRows int) {
		t.Helper()
		var version, rows int
		var dirty bool
		if err := db.QueryRowContext(ctx, "SELECT version, dirty FROM history_schema_migrations").Scan(&version, &dirty); err != nil {
			t.Fatal(err)
		}
		if version != wantVersion || dirty {
			t.Fatalf("version=%d dirty=%v; want %d:false", version, dirty, wantVersion)
		}
		if wantRows >= 0 {
			if err := db.QueryRowContext(ctx, "SELECT count(*) FROM history.attachments").Scan(&rows); err != nil || rows != wantRows {
				t.Fatalf("attachments count=%d, err=%v; want %d", rows, err, wantRows)
			}
		}
	}
	assertVeto := func(err error) {
		t.Helper()
		if err == nil || !strings.Contains(err.Error(), "attachment metadata is not empty") {
			t.Fatalf("rollback error = %v; want attachment veto", err)
		}
		assertVersion(5, 1)
	}

	if _, err := db.ExecContext(ctx, insert, chat); err != nil {
		t.Fatal(err)
	}
	assertVeto(migrateService("history", directionDown, 1, cfg))
	if _, err := db.ExecContext(ctx, "DELETE FROM history.attachments"); err != nil {
		t.Fatal(err)
	}

	// An uncommitted insert is invisible to preflight. It can commit while
	// the migration waits for its table lock, but its row must survive.
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, insert, chat); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- migrateService("history", directionDown, 1, cfg) }()
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	waiting := false
	for !waiting {
		select {
		case err := <-done:
			t.Fatalf("rollback ended before waiting for a row writer: %v", err)
		case <-ctx.Done():
			t.Fatal("rollback never waited for the exclusive table lock")
		case <-ticker.C:
			if err := db.QueryRowContext(ctx, `SELECT EXISTS (
				SELECT 1 FROM pg_locks WHERE relation='history.attachments'::regclass
				AND mode='AccessExclusiveLock' AND NOT granted)`).Scan(&waiting); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		assertVeto(err)
	case <-ctx.Done():
		t.Fatal("rollback did not finish")
	}
	if _, err := db.ExecContext(ctx, "DELETE FROM history.attachments"); err != nil {
		t.Fatal(err)
	}
	if err := migrateService("history", directionDown, 1, cfg); err != nil {
		t.Fatal(err)
	}
	assertVersion(4, -1)
	var tableExists bool
	if err := db.QueryRowContext(ctx, "SELECT to_regclass('history.attachments') IS NOT NULL").Scan(&tableExists); err != nil || tableExists {
		t.Fatalf("attachment table exists=%v after empty rollback: %v", tableExists, err)
	}
}

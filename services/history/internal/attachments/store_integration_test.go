package attachments

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
)

func TestStorageIntegration(t *testing.T) {
	url := os.Getenv("HISTORY_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("HISTORY_TEST_DATABASE_URL is not set")
	}
	cfg, err := pgx.ParseConfig(url)
	if err != nil {
		t.Fatal("invalid HISTORY_TEST_DATABASE_URL")
	}
	admin := stdlib.OpenDB(*cfg)
	ctx := context.Background()
	name := "attachment_test_" + strings.ToLower(rand.Text()[:16])
	roleName := name + "_runtime"
	quotedRole := pgx.Identifier{roleName}.Sanitize()
	if _, err = admin.ExecContext(ctx, `CREATE DATABASE "`+name+`"`); err != nil {
		t.Fatal(err)
	}
	own := cfg.Copy()
	own.Database = name
	db := stdlib.OpenDB(*own)
	t.Cleanup(func() {
		_ = db.Close()
		if _, e := admin.ExecContext(context.Background(), `DROP DATABASE "`+name+`" WITH (FORCE)`); e != nil {
			t.Error(e)
		}
		if _, e := admin.ExecContext(context.Background(), "DROP ROLE IF EXISTS "+quotedRole); e != nil {
			t.Error(e)
		}
		_ = admin.Close()
	})
	for _, q := range []string{
		"CREATE SCHEMA history",
		"CREATE TABLE history.chats(id uuid PRIMARY KEY)",
		"CREATE TABLE history.messages(id uuid PRIMARY KEY)",
		"INSERT INTO history.chats VALUES ('11111111-1111-1111-1111-111111111111')",
	} {
		if _, err = db.ExecContext(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	migration, err := os.ReadFile(filepath.Join("..", "..", "migrations", "000005_attachments.up.sql"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, string(migration)); err != nil {
		t.Fatal(err)
	}
	thumbnailMigration, err := os.ReadFile(filepath.Join("..", "..", "migrations", "000008_attachment_thumbnails.up.sql"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, string(thumbnailMigration)); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	store := &Store{DB: db, Dir: dir, Quota: 10}
	const chat = "11111111-1111-1111-1111-111111111111"
	const user = "22222222-2222-2222-2222-222222222222"
	t.Run("filesystem reservations use allocation blocks", func(t *testing.T) {
		volume := &Store{DB: db, Dir: t.TempDir(), Quota: 10, MinFree: 4096,
			statfs: func(_ string, fs *syscall.Statfs_t) error {
				fs.Bavail, fs.Bsize = 2, 4096
				return nil
			},
		}
		testCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		reader, writer := io.Pipe()
		defer func() { _ = writer.Close() }()
		started := make(chan struct{})
		done := make(chan error, 1)
		go func() {
			_, e := volume.Upload(testCtx, chat, user, "first", "text/plain", 1,
				&signalledReader{ReadCloser: reader, started: started})
			done <- e
		}()
		select {
		case <-started:
		case e := <-done:
			t.Fatalf("first one-byte reservation failed: %v", e)
		case <-testCtx.Done():
			t.Fatal("first reservation did not reach the reader")
		}
		_, e := volume.Upload(testCtx, chat, user, "second", "text/plain", 1,
			io.NopCloser(strings.NewReader("x")))
		if !errors.Is(e, ErrQuota) {
			t.Errorf("second one-byte reservation = %v, want ErrQuota", e)
		}
		cancel()
		if e := <-done; !errors.Is(e, context.Canceled) {
			t.Errorf("first upload cancellation: %v", e)
		}
	})
	var wg sync.WaitGroup
	results := make(chan error, 2)
	metas := make(chan Metadata, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			m, e := store.Upload(ctx, chat, user, "x.txt", "text/plain", 6, io.NopCloser(bytes.NewReader([]byte("123456"))))
			results <- e
			if e == nil {
				metas <- m
			}
		}()
	}
	wg.Wait()
	close(results)
	close(metas)
	var successes, rejected int
	for e := range results {
		if e == nil {
			successes++
		} else if errors.Is(e, ErrQuota) {
			rejected++
		} else {
			t.Fatal(e)
		}
	}
	if successes != 1 || rejected != 1 {
		t.Fatalf("success=%d quota=%d", successes, rejected)
	}
	m := <-metas
	restarted := &Store{DB: db, Dir: dir, Quota: 10}
	data, err := os.ReadFile(filepath.Join(restarted.Dir, m.ObjectKey))
	if err != nil || string(data) != "123456" {
		t.Fatalf("persisted data=%q err=%v", data, err)
	}
	if _, err = db.ExecContext(ctx, "UPDATE history.attachments SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", m.ID); err != nil {
		t.Fatal(err)
	}
	removed, err := restarted.Cleanup(ctx)
	if err != nil || !removed {
		t.Fatalf("cleanup: %v %v", removed, err)
	}
	if _, err = os.Stat(filepath.Join(dir, m.ObjectKey)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("file still exists: %v", err)
	}
	_, err = store.Upload(ctx, chat, user, "x.txt", "text/plain", 3, io.NopCloser(bytes.NewReader([]byte("1234"))))
	if !errors.Is(err, ErrTooLarge) {
		t.Fatalf("oversize: %v", err)
	}
	var count int
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM history.attachments").Scan(&count); err != nil || count != 0 {
		t.Fatalf("reservations=%d err=%v", count, err)
	}
	// The limit-check byte is read without ever being written to disk.
	limitReader, limitWriter := io.Pipe()
	calls := make(chan struct{}, 4)
	probing := &observedReader{ReadCloser: limitReader, calls: calls}
	limitedResult := make(chan error, 1)
	go func() {
		_, e := store.Upload(ctx, chat, user, "limit.txt", "text/plain", 3, probing)
		limitedResult <- e
	}()
	if _, err = limitWriter.Write([]byte("123")); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		select {
		case <-calls:
		case <-time.After(5 * time.Second):
			t.Fatal("limit probe did not start")
		}
	}
	var limitKey string
	if err = db.QueryRowContext(ctx, "SELECT object_key FROM history.attachments WHERE filename='limit.txt'").Scan(&limitKey); err != nil {
		t.Fatal(err)
	}
	observedFile, err := os.Open(filepath.Join(dir, limitKey))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = observedFile.Close() }()
	info, err := observedFile.Stat()
	if err != nil || info.Size() != 3 {
		t.Fatalf("before probe: %v %v", info, err)
	}
	if _, err = limitWriter.Write([]byte("4")); err != nil {
		t.Fatal(err)
	}
	if err = <-limitedResult; !errors.Is(err, ErrTooLarge) {
		t.Fatalf("limit probe: %v", err)
	}
	info, err = observedFile.Stat()
	if err != nil || info.Size() != 3 {
		t.Fatalf("disk exceeded reservation: %v %v", info, err)
	}
	_ = limitWriter.Close()

	// Cancellation closes a blocked source and releases its reservation.
	pr, pw := io.Pipe()
	started := make(chan struct{})
	source := &signalledReader{ReadCloser: pr, started: started}
	cancelCtx, cancel := context.WithCancel(ctx)
	result := make(chan error, 1)
	go func() {
		_, err := store.Upload(cancelCtx, chat, user, "cancel.txt", "text/plain", 5, source)
		result <- err
	}()
	<-started
	cancel()
	if err = <-result; !errors.Is(err, context.Canceled) {
		t.Fatalf("cancel: %v", err)
	}
	_ = pw.Close()
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM history.attachments").Scan(&count); err != nil || count != 0 {
		t.Fatalf("cancel reservations=%d err=%v", count, err)
	}

	// Killing PostgreSQL must not release the reservation while the old process
	// still holds its file descriptor and continues writing to it.
	pr, pw = io.Pipe()
	started = make(chan struct{})
	source = &signalledReader{ReadCloser: pr, started: started}
	result = make(chan error, 1)
	go func() { _, err := store.Upload(ctx, chat, user, "crash.txt", "text/plain", 5, source); result <- err }()
	<-started
	var pid int
	if err = db.QueryRowContext(ctx, "SELECT l.pid FROM pg_locks l JOIN history.attachments a ON a.filename='crash.txt' WHERE l.locktype='advisory' AND l.granted AND l.objsubid=1 AND l.classid=((hashtextextended(a.id::text,248) >> 32) & 4294967295)::oid AND l.objid=(hashtextextended(a.id::text,248) & 4294967295)::oid").Scan(&pid); err != nil {
		t.Fatal(err)
	}
	var killed bool
	if err = db.QueryRowContext(ctx, "SELECT pg_terminate_backend($1)", pid).Scan(&killed); err != nil || !killed {
		t.Fatalf("terminate: %v %v", killed, err)
	}
	deadlineKill := time.Now().Add(5 * time.Second)
	for {
		var exists bool
		if err = db.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid=$1)", pid).Scan(&exists); err != nil {
			t.Fatal(err)
		}
		if !exists {
			break
		}
		if time.Now().After(deadlineKill) {
			t.Fatal("session did not terminate")
		}
		time.Sleep(10 * time.Millisecond)
	}
	removed, err = store.Cleanup(ctx)
	if err != nil || removed {
		t.Fatalf("live writer cleanup: %v %v", removed, err)
	}
	if _, err = store.Upload(ctx, chat, user, "other.txt", "text/plain", 6, io.NopCloser(bytes.NewReader([]byte("123456")))); !errors.Is(err, ErrQuota) {
		t.Fatalf("reservation lost before write: %v", err)
	}
	if _, err = pw.Write([]byte("1234")); err != nil {
		t.Fatal(err)
	}
	removed, err = store.Cleanup(ctx)
	if err != nil || removed {
		t.Fatalf("cleanup during write: %v %v", removed, err)
	}
	if _, err = store.Upload(ctx, chat, user, "other.txt", "text/plain", 6, io.NopCloser(bytes.NewReader([]byte("123456")))); !errors.Is(err, ErrQuota) {
		t.Fatalf("reservation lost during write: %v", err)
	}
	_ = pw.Close()
	if err = <-result; err == nil {
		t.Fatal("upload succeeded after connection loss")
	}
	crashDeadline := time.Now().Add(5 * time.Second)
	for {
		removed, err = store.Cleanup(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if removed {
			break
		}
		if time.Now().After(crashDeadline) {
			t.Fatal("crashed reservation not reclaimed")
		}
		time.Sleep(10 * time.Millisecond)
	}
	m, err = store.Upload(ctx, chat, user, "after-crash.txt", "text/plain", 6, io.NopCloser(bytes.NewReader([]byte("123456"))))
	if err != nil {
		t.Fatalf("quota not released: %v", err)
	}
	if _, err = db.ExecContext(ctx, "UPDATE history.attachments SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", m.ID); err != nil {
		t.Fatal(err)
	}
	recoveredAfterCrash := false
	for pass := 0; pass < 3; pass++ {
		removed, err = store.Cleanup(ctx)
		if err != nil {
			t.Fatalf("cleanup after crash: %v", err)
		}
		if removed {
			recoveredAfterCrash = true
			break
		}
	}
	if !recoveredAfterCrash {
		t.Fatal("cleanup after crash did not wrap cursor")
	}

	// Missing old metadata must remain for diagnosis but not block later objects.
	missingFile, err := store.Upload(ctx, chat, user, "missing.txt", "text/plain", 4, io.NopCloser(bytes.NewReader([]byte("data"))))
	if err != nil {
		t.Fatal(err)
	}
	laterFile, err := store.Upload(ctx, chat, user, "later.txt", "text/plain", 4, io.NopCloser(bytes.NewReader([]byte("data"))))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "UPDATE history.attachments SET expires_at=clock_timestamp()-interval '1 second',created_at=CASE WHEN id=$1 THEN clock_timestamp()-interval '1 hour' ELSE created_at END WHERE id IN ($1,$2)", missingFile.ID, laterFile.ID); err != nil {
		t.Fatal(err)
	}
	if err = os.Remove(filepath.Join(dir, missingFile.ObjectKey)); err != nil {
		t.Fatal(err)
	}
	if removed, err = store.Cleanup(ctx); err != nil || !removed {
		t.Fatalf("later object cleanup: %v %v", removed, err)
	}
	if _, err = os.Stat(filepath.Join(dir, laterFile.ObjectKey)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("later file retained: %v", err)
	}
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM history.attachments WHERE id=$1 AND state='ready'", missingFile.ID).Scan(&count); err != nil || count != 1 {
		t.Fatalf("missing metadata lost: %d %v", count, err)
	}
	if _, err = db.ExecContext(ctx, "DELETE FROM history.attachments WHERE id=$1", missingFile.ID); err != nil {
		t.Fatal(err)
	}

	// A late expired object must be reached after multiple bounded pages of
	// older missing files; those rows remain available for diagnosis.
	blockedDir := t.TempDir()
	const blockedCount = 260
	var lateKey string
	for i := 0; i <= blockedCount; i++ {
		key := fmt.Sprintf("%08x-0000-4000-8000-%012x", i+1000, i+1000)
		if i == blockedCount {
			lateKey = key
			if err = os.WriteFile(filepath.Join(blockedDir, key), []byte("x"), 0600); err != nil {
				t.Fatal(err)
			}
		}
		if _, err = db.ExecContext(ctx, `INSERT INTO history.attachments(object_key,chat_id,uploader_id,filename,content_type,size_bytes,reserved_bytes,state,expires_at) VALUES($1,$2,$3,'blocked-row','text/plain',0,0,'ready',statement_timestamp()-interval '2 hours'+$4*interval '1 second')`, key, chat, user, i); err != nil {
			t.Fatal(err)
		}
	}
	// The keyset expression must be usable as an ordered index scan.
	planConn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = planConn.ExecContext(ctx, "SET enable_seqscan=off"); err != nil {
		t.Fatal(err)
	}
	planRows, err := planConn.QueryContext(ctx, `EXPLAIN (COSTS OFF) SELECT id,CASE WHEN state='ready' THEN expires_at ELSE created_at END AS eligible_at FROM history.attachments WHERE message_id IS NULL AND (CASE WHEN state='ready' THEN expires_at ELSE created_at END) <= statement_timestamp() AND ((CASE WHEN state='ready' THEN expires_at ELSE created_at END),id)>($1,$2::uuid) ORDER BY (CASE WHEN state='ready' THEN expires_at ELSE created_at END),id LIMIT 128`, time.Time{}, "00000000-0000-0000-0000-000000000000")
	if err != nil {
		t.Fatal(err)
	}
	var plan strings.Builder
	for planRows.Next() {
		var line string
		if err = planRows.Scan(&line); err != nil {
			t.Fatal(err)
		}
		plan.WriteString(line)
	}
	if err = planRows.Err(); err != nil {
		t.Fatal(err)
	}
	_ = planRows.Close()
	if _, err = planConn.ExecContext(ctx, "RESET enable_seqscan"); err != nil {
		t.Fatal(err)
	}
	_ = planConn.Close()
	if !strings.Contains(plan.String(), "attachments_cleanup_cursor") {
		t.Fatalf("cleanup cursor index not used: %s", plan.String())
	}
	blockedStore := &Store{DB: db, Dir: blockedDir, Quota: 10}
	defer func() { _ = blockedStore.Close() }()
	foundLate := false
	passes := 0
	for passes < 5 {
		var more bool
		removed, more, err = blockedStore.CleanupBatch(ctx)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("cleanup page: %v", err)
		}
		passes++
		if removed {
			foundLate = true
			break
		}
		if !more {
			break
		}
	}
	if !foundLate || passes < 3 {
		t.Fatalf("late object found=%v after %d pages", foundLate, passes)
	}
	if _, err = os.Stat(filepath.Join(blockedDir, lateKey)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("late object retained: %v", err)
	}
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM history.attachments WHERE filename='blocked-row'").Scan(&count); err != nil || count != blockedCount {
		t.Fatalf("missing metadata count=%d err=%v", count, err)
	}
	if _, err = db.ExecContext(ctx, "DELETE FROM history.attachments WHERE filename='blocked-row'"); err != nil {
		t.Fatal(err)
	}

	// Attach wins when its transaction already owns the row.
	m, err = store.Upload(ctx, chat, user, "attached.txt", "text/plain", 4, io.NopCloser(bytes.NewReader([]byte("data"))))
	if err != nil {
		t.Fatal(err)
	}
	const message = "33333333-3333-3333-3333-333333333333"
	if _, err = db.ExecContext(ctx, "INSERT INTO history.messages VALUES ($1)", message); err != nil {
		t.Fatal(err)
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	attached, err := Attach(ctx, tx, m.ID, message, chat, user, 0)
	if err != nil || !attached {
		t.Fatalf("attach: %v %v", attached, err)
	}
	if _, err = tx.ExecContext(ctx, "UPDATE history.attachments SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", m.ID); err != nil {
		t.Fatal(err)
	}
	removed, err = store.Cleanup(ctx)
	if err != nil || removed {
		t.Fatalf("cleanup during attach: %v %v", removed, err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	removed, err = store.Cleanup(ctx)
	if err != nil || removed {
		t.Fatalf("cleanup attached: %v %v", removed, err)
	}
	if _, err = os.Stat(filepath.Join(dir, m.ObjectKey)); err != nil {
		t.Fatalf("attached file lost: %v", err)
	}
	// Delete the attached fixture to leave enough quota for the next race.
	if _, err = db.ExecContext(ctx, "DELETE FROM history.attachments WHERE id=$1", m.ID); err != nil {
		t.Fatal(err)
	}
	if err = os.Remove(filepath.Join(dir, m.ObjectKey)); err != nil {
		t.Fatal(err)
	}

	// Pause the real cleanup UPDATE in a PostgreSQL trigger while it owns the row.
	m, err = store.Upload(ctx, chat, user, "expired.txt", "text/plain", 4, io.NopCloser(bytes.NewReader([]byte("data"))))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "UPDATE history.attachments SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", m.ID); err != nil {
		t.Fatal(err)
	}
	_, err = db.ExecContext(ctx, `CREATE FUNCTION history.pause_deletion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state='deleting' THEN PERFORM pg_advisory_xact_lock(776,1); END IF; RETURN NEW; END $$; CREATE TRIGGER pause_deletion BEFORE UPDATE ON history.attachments FOR EACH ROW EXECUTE FUNCTION history.pause_deletion()`)
	if err != nil {
		t.Fatal(err)
	}
	blocker, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = blocker.Close() }()
	if _, err = blocker.ExecContext(ctx, "SELECT pg_advisory_lock(776,1)"); err != nil {
		t.Fatal(err)
	}
	cleanResult := make(chan error, 1)
	go func() {
		removed, e := store.Cleanup(ctx)
		if e == nil && !removed {
			e = errors.New("cleanup removed nothing")
		}
		cleanResult <- e
	}()
	deadline := time.Now().Add(5 * time.Second)
	for {
		var waiting bool
		if err = db.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted)").Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("cleanup did not reach barrier")
		}
		time.Sleep(10 * time.Millisecond)
	}
	tx, err = db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	attachResult := make(chan bool, 1)
	attachErr := make(chan error, 1)
	go func() { ok, e := Attach(ctx, tx, m.ID, message, chat, user, 0); attachResult <- ok; attachErr <- e }()
	if _, err = blocker.ExecContext(ctx, "SELECT pg_advisory_unlock(776,1)"); err != nil {
		t.Fatal(err)
	}
	if err = <-cleanResult; err != nil {
		t.Fatal(err)
	}
	if ok := <-attachResult; ok {
		t.Fatal("attachment succeeded after cleanup claimed object")
	}
	if err = <-attachErr; err != nil {
		t.Fatal(err)
	}
	if err = tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(filepath.Join(dir, m.ObjectKey)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expired file retained: %v", err)
	}

	// Exercise the same limited privileges used by History in deployment.
	if _, err = db.ExecContext(ctx, "CREATE ROLE "+quotedRole+" NOLOGIN; GRANT USAGE ON SCHEMA history TO "+quotedRole+"; GRANT SELECT, INSERT, UPDATE, DELETE ON history.attachments TO "+quotedRole); err != nil {
		t.Fatal(err)
	}
	runtimeDB := stdlib.OpenDB(*own)
	defer func() { _ = runtimeDB.Close() }()
	runtimeDB.SetMaxOpenConns(1)
	if _, err = runtimeDB.ExecContext(ctx, "SET ROLE "+quotedRole); err != nil {
		t.Fatal(err)
	}
	var role string
	if err = runtimeDB.QueryRowContext(ctx, "SELECT current_user").Scan(&role); err != nil || role != roleName {
		t.Fatalf("runtime role=%s err=%v", role, err)
	}
	limited := &Store{DB: runtimeDB, Dir: dir, Quota: 10}
	m, err = limited.Upload(ctx, chat, user, "role.txt", "text/plain", 4, io.NopCloser(bytes.NewReader([]byte("data"))))
	if err != nil {
		t.Fatalf("runtime upload: %v", err)
	}
	down, err := os.ReadFile(filepath.Join("..", "..", "migrations", "000005_attachments.down.sql"))
	if err != nil {
		t.Fatal(err)
	}
	downConn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	_, err = downConn.ExecContext(ctx, string(down))
	if err == nil {
		t.Fatal("down migration accepted nonempty attachments")
	}
	_, _ = downConn.ExecContext(ctx, "ROLLBACK")
	_ = downConn.Close()
	if _, err = db.ExecContext(ctx, "UPDATE history.attachments SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", m.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "DROP TRIGGER pause_deletion ON history.attachments"); err != nil {
		t.Fatal(err)
	}
	removed, err = limited.Cleanup(ctx)
	if err != nil || !removed {
		t.Fatalf("runtime cleanup: %v %v", removed, err)
	}

	// More than one bounded page of valid old objects precedes an orphan in
	// the actual directory order. The cursor must advance across calls.
	pagedDir := t.TempDir()
	oldTime := time.Now().Add(-25 * time.Hour)
	for i := 0; i < 260; i++ {
		key := fmt.Sprintf("%08x-0000-4000-8000-%012x", i+1, i+1)
		path := filepath.Join(pagedDir, key)
		if err = os.WriteFile(path, []byte("x"), 0600); err != nil {
			t.Fatal(err)
		}
		if err = os.Chtimes(path, oldTime, oldTime); err != nil {
			t.Fatal(err)
		}
	}
	directory, err := os.Open(pagedDir)
	if err != nil {
		t.Fatal(err)
	}
	entries, err := directory.ReadDir(-1)
	_ = directory.Close()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 260 {
		t.Fatalf("fixtures: %d", len(entries))
	}
	pagedOrphan := entries[len(entries)-1].Name()
	for _, entry := range entries[:len(entries)-1] {
		if _, err = db.ExecContext(ctx, `INSERT INTO history.attachments(object_key,chat_id,uploader_id,filename,content_type,size_bytes,reserved_bytes,state,expires_at) VALUES($1,$2,$3,'paged','text/plain',0,0,'ready',clock_timestamp()+interval '1 day')`, entry.Name(), chat, user); err != nil {
			t.Fatal(err)
		}
	}
	pagedStore := &Store{DB: db, Dir: pagedDir, Quota: 10}
	defer func() { _ = pagedStore.Close() }()
	pages := 0
	found := false
	for pages < 5 {
		var more bool
		removed, more, err = pagedStore.SweepOrphans(ctx)
		if err != nil {
			t.Fatal(err)
		}
		pages++
		if removed {
			found = true
			break
		}
		if !more {
			break
		}
	}
	if !found || pages < 2 {
		t.Fatalf("orphan found=%v after %d pages", found, pages)
	}
	if _, err = os.Stat(filepath.Join(pagedDir, pagedOrphan)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("paged orphan retained: %v", err)
	}
	for _, entry := range entries[:len(entries)-1] {
		if _, err = os.Stat(filepath.Join(pagedDir, entry.Name())); err != nil {
			t.Fatalf("valid object removed: %v", err)
		}
	}
	if _, err = db.ExecContext(ctx, "DELETE FROM history.attachments WHERE filename='paged'"); err != nil {
		t.Fatal(err)
	}

	// Simulate process death after creating and locking a file, but before the
	// reservation transaction commits. The orphan survives while the writer is
	// alive, then is reconciled after its process and PostgreSQL session die.
	orphanKey := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	child := exec.Command(os.Args[0], "-test.run=^TestOrphanCrashHelper$")
	child.Env = append(os.Environ(), "ATTACHMENTS_ORPHAN_HELPER="+dir, "ATTACHMENTS_ORPHAN_DB="+name)
	stdout, err := child.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = child.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if child.ProcessState == nil {
			_ = child.Process.Kill()
			_ = child.Wait()
		}
	})
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || line != "ready\n" {
		t.Fatalf("orphan helper: %q %v", line, err)
	}
	if removed, err = store.Cleanup(ctx); err != nil || removed {
		t.Fatalf("live orphan: %v %v", removed, err)
	}
	if _, err = os.Stat(filepath.Join(dir, orphanKey)); err != nil {
		t.Fatalf("live file lost: %v", err)
	}
	if err = child.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = child.Wait()
	recovered := false
	for pass := 0; pass < 4; pass++ {
		removed, err = store.Cleanup(ctx)
		if err != nil {
			t.Fatalf("orphan cleanup: %v", err)
		}
		if removed {
			recovered = true
			break
		}
	}
	if !recovered {
		t.Fatal("orphan not recovered across bounded passes")
	}
	if _, err = os.Stat(filepath.Join(dir, orphanKey)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("orphan survived: %v", err)
	}

	// Drop the database response after the UPDATE committed. The file and ready
	// metadata must survive an ambiguous result and remain subject to expiry.
	{
		ln, e := net.Listen("tcp", "127.0.0.1:0")
		if e != nil {
			t.Fatal(e)
		}
		defer func() { _ = ln.Close() }()
		blocked := make(chan struct{})
		drop := make(chan struct{})
		var gating atomic.Bool
		go func() {
			client, e := ln.Accept()
			if e != nil {
				return
			}
			defer func() { _ = client.Close() }()
			network, address := "tcp", net.JoinHostPort(cfg.Host, strconv.Itoa(int(cfg.Port)))
			if strings.HasPrefix(cfg.Host, "/") {
				network = "unix"
				address = filepath.Join(cfg.Host, fmt.Sprintf(".s.PGSQL.%d", cfg.Port))
			}
			backend, e := net.Dial(network, address)
			if e != nil {
				return
			}
			defer func() { _ = backend.Close() }()
			go func() {
				buf := make([]byte, 32768)
				var tail string
				for {
					n, e := client.Read(buf)
					if n > 0 {
						data := tail + string(buf[:n])
						if strings.Contains(data, "UPDATE history.attachments SET state=") {
							gating.Store(true)
						}
						if len(data) > 256 {
							tail = data[len(data)-256:]
						} else {
							tail = data
						}
						if _, w := backend.Write(buf[:n]); w != nil {
							return
						}
					}
					if e != nil {
						return
					}
				}
			}()
			buf := make([]byte, 32768)
			for {
				n, e := backend.Read(buf)
				if n > 0 {
					if gating.Load() {
						close(blocked)
						<-drop
						return
					}
					if _, w := client.Write(buf[:n]); w != nil {
						return
					}
				}
				if e != nil {
					return
				}
			}
		}()
		proxyCfg := own.Copy()
		host, port, e := net.SplitHostPort(ln.Addr().String())
		if e != nil {
			t.Fatal(e)
		}
		portNumber, e := strconv.ParseUint(port, 10, 16)
		if e != nil {
			t.Fatal(e)
		}
		proxyCfg.Host, proxyCfg.Port = host, uint16(portNumber)
		proxyCfg.TLSConfig = nil
		proxyCfg.Fallbacks = nil
		proxyCfg.DefaultQueryExecMode = pgx.QueryExecModeSimpleProtocol
		proxyDB := stdlib.OpenDB(*proxyCfg)
		defer func() { _ = proxyDB.Close() }()
		proxyStore := &Store{DB: proxyDB, Dir: dir, Quota: 10}
		lost := make(chan error, 1)
		go func() {
			_, e := proxyStore.Upload(ctx, chat, user, "lost.txt", "text/plain", 4, io.NopCloser(bytes.NewReader([]byte("data"))))
			lost <- e
		}()
		select {
		case <-blocked:
		case <-time.After(5 * time.Second):
			t.Fatal("proxy did not block final response")
		}
		var lostID, lostKey string
		until := time.Now().Add(5 * time.Second)
		for {
			e = db.QueryRowContext(ctx, "SELECT id,object_key FROM history.attachments WHERE filename='lost.txt' AND state='ready'").Scan(&lostID, &lostKey)
			if e == nil {
				break
			}
			if !errors.Is(e, sql.ErrNoRows) || time.Now().After(until) {
				t.Fatalf("commit not observed: %v", e)
			}
			time.Sleep(10 * time.Millisecond)
		}
		close(drop)
		select {
		case e = <-lost:
			if e == nil {
				t.Fatal("lost response returned success")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("upload did not return after disconnect")
		}
		if data, e := os.ReadFile(filepath.Join(dir, lostKey)); e != nil || string(data) != "data" {
			t.Fatalf("committed file lost: %q %v", data, e)
		}
		if _, e = db.ExecContext(ctx, "UPDATE history.attachments SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", lostID); e != nil {
			t.Fatal(e)
		}
		if removed, e = store.Cleanup(ctx); e != nil || !removed {
			t.Fatalf("ambiguous cleanup: %v %v", removed, e)
		}
	}

}

type signalledReader struct {
	io.ReadCloser
	started chan struct{}
	once    sync.Once
}

func (r *signalledReader) Read(p []byte) (int, error) {
	r.once.Do(func() { close(r.started) })
	return r.ReadCloser.Read(p)
}

type observedReader struct {
	io.ReadCloser
	calls chan struct{}
}

func (r *observedReader) Read(p []byte) (int, error) {
	select {
	case r.calls <- struct{}{}:
	default:
	}
	return r.ReadCloser.Read(p)
}

// TestOrphanCrashHelper is launched as a subprocess by TestStorageIntegration.
func TestOrphanCrashHelper(t *testing.T) {
	dir := os.Getenv("ATTACHMENTS_ORPHAN_HELPER")
	if dir == "" {
		t.Skip("subprocess helper")
	}
	cfg, err := pgx.ParseConfig(os.Getenv("HISTORY_TEST_DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	cfg.Database = os.Getenv("ATTACHMENTS_ORPHAN_DB")
	db := stdlib.OpenDB(*cfg)
	defer func() { _ = db.Close() }()
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec("SELECT pg_advisory_xact_lock(248,1)"); err != nil {
		t.Fatal(err)
	}
	const key = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	if _, err = tx.Exec(`INSERT INTO history.attachments(object_key,chat_id,uploader_id,filename,content_type,size_bytes,reserved_bytes,state) VALUES($1,'11111111-1111-1111-1111-111111111111','22222222-2222-2222-2222-222222222222','crash.txt','text/plain',0,4,'uploading')`, key); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, key)
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-25 * time.Hour)
	if err = os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}
	fmt.Println("ready")
	time.Sleep(time.Hour)
}

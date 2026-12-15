package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/attachments"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

func TestAttachmentThumbnailsIntegration(t *testing.T) {
	db := historyDatabase(t)
	db.SetMaxOpenConns(1) // Exercise both legacy and modern transactions on one session.
	if _, err := db.ExecContext(t.Context(), `
		INSERT INTO history.chats (id, type) VALUES ($1,'personal'),($2,'personal');
		`, attachmentChat, attachmentOtherChat); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(t.Context(), `INSERT INTO history.chat_members (chat_id, user_id, role)
		VALUES ($1,$2,'member'),($1,$3,'member'),($4,$3,'member'),($4,$5,'member')`,
		attachmentChat, userA, userB, attachmentOtherChat, userC); err != nil {
		t.Fatal(err)
	}
	limits, err := loadAttachmentLimits(func(_, def string) string { return def })
	if err != nil {
		t.Fatal(err)
	}
	store := &attachments.Store{DB: db, Dir: t.TempDir(), Quota: 1 << 30}
	repo := &postgres.Repository{DB: db, MaxFilesPerMessage: limits.MaxFilesPerMessage, MaxMessageAttachmentBytes: limits.MaxMessageBytes}
	verifier, err := jwtauth.New(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	route := func(limits attachmentLimits, store *attachments.Store) *httptest.Server {
		routes := chatRoutes(nil, verifier, &reading.Service{Repo: repo}, nil)
		attachmentRoutes(routes.handle, store, limits, verifier)
		server := httptest.NewServer(routes.mux)
		t.Cleanup(server.Close)
		return server
	}
	server := route(limits, store)
	request := func(server *httptest.Server, method, path, jwt, mediaType string, body io.Reader) (int, http.Header, []byte) {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), method, server.URL+path, body)
		if err != nil {
			t.Fatal(err)
		}
		if jwt != "" {
			req.Header.Set("Authorization", "Bearer "+jwt)
		}
		if mediaType != "" {
			req.Header.Set("Content-Type", mediaType)
		}
		resp, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		data, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, resp.Header, data
	}
	tokenA, tokenB, tokenC := historyJWT(t, userA), historyJWT(t, userB), historyJWT(t, userC)
	uploadPath := "/chats/" + attachmentChat + "/attachments"
	upload := func(s *httptest.Server, name string, b []byte, expected bool) string {
		t.Helper()
		body, mime := attachmentTestBody(t, name, b, false)
		code, headers, data := request(s, http.MethodPost, uploadPath, tokenA, mime, body)
		var result attachmentUploadResponse
		if code != http.StatusCreated || headers.Get("Cache-Control") != "no-store" ||
			json.Unmarshal(data, &result) != nil || result.Attachment.HasThumbnail != expected ||
			result.Attachment.Size != int64(len(b)) || result.Attachment.ID == "" {
			t.Fatalf("upload %s = %d %.500s; want successful original, thumbnail=%v", name, code, data, expected)
		}
		return result.Attachment.ID
	}
	expectMissing := func(path, token string, want int, code string) {
		t.Helper()
		status, header, data := request(server, http.MethodGet, path, token, "", nil)
		var body struct{ Code string }
		if status != want || header.Get("Cache-Control") != "no-store" || json.Unmarshal(data, &body) != nil || body.Code != code {
			t.Fatalf("%s = %d %.200s, want %d/%s", path, status, data, want, code)
		}
	}
	rpc := &historyGRPC{messages: messages.New(repo)}
	save := func(id string, wantThumbnail bool) {
		t.Helper()
		req := &historyv1.SaveMessageWithAttachmentsRequest{Message: &historyv1.SaveMessageRequest{
			ChatId: attachmentChat, SenderId: userA, ClientMsgId: messageKey(t), AttachmentIds: []string{id},
		}}
		for attempt := range 2 {
			result, err := rpc.SaveMessageWithAttachments(t.Context(), req)
			out := result.GetSaved()
			if err != nil || len(out.GetAttachments()) != 1 || out.GetAttachments()[0].GetHasThumbnail() != wantThumbnail ||
				out.GetAttachments()[0].GetId() != id || out.GetDuplicate() != (attempt == 1) {
				t.Fatalf("save attempt %d = %v, %v; thumbnail=%v", attempt, result, err, wantThumbnail)
			}
		}
	}
	assertOriginal := func(path, token string, want []byte) {
		t.Helper()
		code, headers, data := request(server, http.MethodGet, path, token, "", nil)
		if code != http.StatusOK || !bytes.Equal(data, want) ||
			headers.Get("Content-Type") != "application/octet-stream" || headers.Get("Cache-Control") != "no-store" {
			t.Fatalf("original changed or denied: code=%d bytes=%d want=%d headers=%v", code, len(data), len(want), headers)
		}
	}

	picture := image.NewNRGBA(image.Rect(0, 0, 640, 320))
	for y := range 160 {
		for x := range 640 {
			picture.SetNRGBA(x, y, color.NRGBA{R: 80, G: 120, B: 200, A: 160})
		}
	}
	var jpg, pngImage bytes.Buffer
	if err := jpeg.Encode(&jpg, picture, nil); err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(&pngImage, picture); err != nil {
		t.Fatal(err)
	}
	tinyWebP, err := base64.StdEncoding.DecodeString("UklGRkwAAABXRUJQVlA4IEAAAABQAwCdASooABQAPpFGnkslo6KhpWgAsBIJZwDO3oAAK/fDcAD+8KXX/+1of+rQ/9Wh/Ld/0fmXJzup7p/iAAAA")
	if err != nil {
		t.Fatal(err)
	}
	// A synthetic textured WebP with room to re-encode at a smaller size.
	webp, err := os.ReadFile("testdata/thumbnail-source.webp")
	if err != nil {
		t.Fatal(err)
	}
	legacyReserve := func(n int64) error {
		// Pre-thumbnail History obtains this lock and inserts a reservation
		// without opting in to derivative-aware accounting. Roll back the
		// successful control as we have not written an original file.
		t.Helper()
		tx, err := db.BeginTx(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback() }()
		if _, err := tx.ExecContext(t.Context(), `SELECT pg_advisory_xact_lock(248,1)`); err != nil {
			t.Fatal(err)
		}
		_, err = tx.ExecContext(t.Context(), `INSERT INTO history.attachments
			(chat_id,uploader_id,filename,content_type,size_bytes,reserved_bytes,state)
			VALUES ($1,$2,'legacy.txt','text/plain',0,$3,'uploading')`, attachmentChat, userA, n)
		return err
	}
	if err := legacyReserve(1); err != nil {
		t.Fatalf("pre-thumbnail History must be compatible before the first derivative: %v", err)
	}

	// A valid JPEG with padded trailing bytes reaches the exact original
	// size cap; the optimized response stays small and the download unchanged.
	exactCap := make([]byte, limits.MaxFileBytes)
	copy(exactCap, jpg.Bytes())
	var photoPath string
	for _, tc := range []struct {
		name, media string
		original    []byte
		bounds      image.Rectangle
	}{
		{"photo.jpg", "image/jpeg", exactCap, image.Rect(0, 0, 320, 160)},
		{"transparent.png", "image/png", pngImage.Bytes(), image.Rect(0, 0, 320, 160)},
		{"photo.webp", "image/jpeg", webp, image.Rect(0, 0, 320, 160)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			id := upload(server, tc.name, tc.original, true)
			originalPath := uploadPath + "/" + id
			path := originalPath + "/thumbnail"
			expectMissing(path, "", http.StatusUnauthorized, "unauthorized")
			expectMissing(path, tokenA, http.StatusNotFound, "attachment_not_found")
			expectMissing(path, tokenB, http.StatusNotFound, "attachment_not_found")
			save(id, true)
			for _, token := range []string{tokenA, tokenB} {
				code, headers, data := request(server, http.MethodGet, path, token, "", nil)
				if code != http.StatusOK || len(data) == 0 || len(data) > 48<<10 || len(data) >= len(tc.original) ||
					headers.Get("Content-Type") != tc.media || headers.Get("Cache-Control") != "no-store" ||
					headers.Get("Content-Disposition") != "inline" || headers.Get("X-Content-Type-Options") != "nosniff" ||
					headers.Get("Content-Length") != strconv.Itoa(len(data)) {
					t.Fatalf("bad thumbnail: code=%d bytes=%d headers=%v", code, len(data), headers)
				}
				decoded, _, err := image.Decode(bytes.NewReader(data))
				if err != nil || decoded.Bounds() != tc.bounds {
					t.Fatalf("invalid thumbnail image: %v / %v", decoded, err)
				}
				if tc.media == "image/png" {
					_, _, _, top := decoded.At(10, 10).RGBA()
					_, _, _, bottom := decoded.At(10, 145).RGBA()
					if top == 0 || bottom != 0 {
						t.Fatal("transparent PNG lost its alpha")
					}
				}
			}
			expectMissing(path, tokenC, http.StatusNotFound, "attachment_not_found")
			expectMissing("/chats/"+attachmentOtherChat+"/attachments/"+id+"/thumbnail", tokenB, http.StatusNotFound, "attachment_not_found")
			assertOriginal(originalPath, tokenB, tc.original)
			if tc.name == "photo.jpg" {
				photoPath = originalPath
			}
		})
	}

	t.Run("legacy rollback cannot reserve against the original bytes alone", func(t *testing.T) {
		var originalBytes, derivativeBytes int64
		if err := db.QueryRowContext(t.Context(), `SELECT sum(size_bytes),
			sum(octet_length(thumbnail_data)) FROM history.attachments`).Scan(&originalBytes, &derivativeBytes); err != nil || derivativeBytes <= 0 {
			t.Fatalf("expected sent originals and derivatives: %d / %d: %v", originalBytes, derivativeBytes, err)
		}
		// With one byte of combined headroom, a legacy admission would see
		// room for two bytes. PostgreSQL blocks the reservation instead.
		const candidate = int64(2)
		if candidate > derivativeBytes+1 {
			t.Fatal("invalid near-quota rollback fixture")
		}
		var pgErr *pgconn.PgError
		if err := legacyReserve(candidate); !errors.As(err, &pgErr) || pgErr.Code != "23514" || pgErr.ConstraintName != "attachments_thumbnail_quota" {
			t.Fatalf("legacy reservation must be blocked by the quota guard, got %v", err)
		}
		assertOriginal(photoPath, tokenB, exactCap)
		status, _, preview := request(server, http.MethodGet, photoPath+"/thumbnail", tokenB, "", nil)
		if status != http.StatusOK || len(preview) == 0 {
			t.Fatalf("rollback guard must preserve the stored derivative: %d/%d", status, len(preview))
		}
		// The modern binary can resume without changing schema or flags,
		// reserving exactly the one byte left on its combined quota ledger.
		tight := limits
		tight.MaxFileBytes = candidate
		restricted := &attachments.Store{DB: db, Dir: store.Dir, Quota: originalBytes + derivativeBytes + 1}
		body, mime := attachmentTestBody(t, "too-big.txt", []byte("ab"), false)
		status, _, data := request(route(tight, restricted), http.MethodPost, uploadPath, tokenA, mime, body)
		if status != 507 || !bytes.Contains(data, []byte(`"attachment_storage_exhausted"`)) {
			t.Fatalf("modern reservation must include derivatives in quota: %d %s", status, data)
		}
		tight.MaxFileBytes = 1
		original := []byte("a")
		id := upload(route(tight, restricted), "after.txt", original, false)
		save(id, false)
		assertOriginal(uploadPath+"/"+id, tokenB, original)
		if err := legacyReserve(candidate); !errors.As(err, &pgErr) || pgErr.ConstraintName != "attachments_thumbnail_quota" {
			t.Fatalf("quota marker must not leak into a later legacy transaction: %v", err)
		}
	})
	t.Run("old, invalid or already optimized image has no thumbnail", func(t *testing.T) {
		original := jpg.Bytes()
		old, err := store.Upload(t.Context(), attachmentChat, userA, "old.jpg", "image/jpeg", int64(len(original)), io.NopCloser(bytes.NewReader(original)))
		if err != nil {
			t.Fatal(err)
		}
		incomplete := original[:len(original)/2] // A truncated upload still has a JPEG signature.
		for _, tc := range []struct {
			id string
			b  []byte
		}{
			{old.ID, original},
			{upload(server, "incomplete.jpg", incomplete, false), incomplete},
			{upload(server, "already-small.webp", tinyWebP, false), tinyWebP},
		} {
			path := uploadPath + "/" + tc.id
			save(tc.id, false)
			expectMissing(path+"/thumbnail", tokenB, http.StatusNotFound, "attachment_not_found")
			assertOriginal(path, tokenB, tc.b)
		}
	})
	t.Run("no room for derivative still accepts original", func(t *testing.T) {
		var used int64
		if err := db.QueryRowContext(t.Context(), `SELECT sum(size_bytes + coalesce(octet_length(thumbnail_data), 0)) FROM history.attachments`).Scan(&used); err != nil {
			t.Fatal(err)
		}
		original := jpg.Bytes()
		tight := limits
		tight.MaxFileBytes = int64(len(original))
		restricted := &attachments.Store{DB: db, Dir: store.Dir, Quota: used + tight.MaxFileBytes}
		id := upload(route(tight, restricted), "no-space.jpg", original, false)
		save(id, false)
		expectMissing(uploadPath+"/"+id+"/thumbnail", tokenB, http.StatusNotFound, "attachment_not_found")
		assertOriginal(uploadPath+"/"+id, tokenB, original)
	})
	t.Run("expired pending upload removes derivative with its row", func(t *testing.T) {
		id := upload(server, "not-sent.jpg", jpg.Bytes(), true)
		if _, err := db.ExecContext(t.Context(), `UPDATE history.attachments SET expires_at=$2 WHERE id=$1`, id, time.Now().Add(-time.Hour)); err != nil {
			t.Fatal(err)
		}
		if removed, err := store.Cleanup(t.Context()); !removed || err != nil {
			t.Fatalf("cleanup: %v %v", removed, err)
		}
		var exists bool
		if err := db.QueryRowContext(t.Context(), `SELECT EXISTS (SELECT FROM history.attachments WHERE id=$1)`, id).Scan(&exists); err != nil || exists {
			t.Fatalf("expired attachment row remains: %v %v", exists, err)
		}
		expectMissing(uploadPath+"/"+id+"/thumbnail", tokenA, http.StatusNotFound, "attachment_not_found")
	})
	code, _, data := request(server, http.MethodGet, "/chats/"+attachmentChat+"/messages", tokenB, "", nil)
	if code != http.StatusOK || bytes.Count(data, []byte(`"has_thumbnail":true`)) != 3 || bytes.Contains(data, []byte(`"has_thumbnail":false`)) {
		t.Fatalf("history thumbnail availability not delivered as optional metadata: %d %s", code, data)
	}
}

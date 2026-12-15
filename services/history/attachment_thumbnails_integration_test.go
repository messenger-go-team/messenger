package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/attachments"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

func TestAttachmentThumbnailsIntegration(t *testing.T) {
	db := historyDatabase(t)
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
	webp, err := base64.StdEncoding.DecodeString("UklGRkwAAABXRUJQVlA4IEAAAABQAwCdASooABQAPpFGnkslo6KhpWgAsBIJZwDO3oAAK/fDcAD+8KXX/+1of+rQ/9Wh/Ld/0fmXJzup7p/iAAAA")
	if err != nil {
		t.Fatal(err)
	}
	// A valid JPEG with padded trailing bytes reaches the exact original
	// size cap; the optimized response stays small and the download unchanged.
	exactCap := make([]byte, limits.MaxFileBytes)
	copy(exactCap, jpg.Bytes())
	for _, tc := range []struct {
		name, media string
		original    []byte
		bounds      image.Rectangle
	}{
		{"photo.jpg", "image/jpeg", exactCap, image.Rect(0, 0, 320, 160)},
		{"transparent.png", "image/png", pngImage.Bytes(), image.Rect(0, 0, 320, 160)},
		{"photo.webp", "image/jpeg", webp, image.Rect(0, 0, 40, 20)},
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
				if code != http.StatusOK || len(data) == 0 || len(data) > 48<<10 ||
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
		})
	}

	t.Run("old or invalid image has no thumbnail", func(t *testing.T) {
		original := jpg.Bytes()
		old, err := store.Upload(t.Context(), attachmentChat, userA, "old.jpg", "image/jpeg", int64(len(original)), io.NopCloser(bytes.NewReader(original)))
		if err != nil {
			t.Fatal(err)
		}
		incomplete := original[:len(original)/2] // A truncated upload still has a JPEG signature.
		for _, tc := range []struct {
			id string
			b  []byte
		}{{old.ID, original}, {upload(server, "incomplete.jpg", incomplete, false), incomplete}} {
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

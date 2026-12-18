package main

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/auth/internal/auth"
	"github.com/messenger-go-team/messenger/services/auth/internal/postgres"
)

func avatarRaster(t *testing.T, mediaType string, width, height int) []byte {
	t.Helper()
	picture := image.NewRGBA(image.Rect(0, 0, width, height))
	picture.SetRGBA(0, 0, color.RGBA{R: 32, G: 70, B: 210, A: 255})
	var content bytes.Buffer
	var err error
	if mediaType == auth.AvatarJPEG {
		err = jpeg.Encode(&content, picture, nil)
	} else {
		err = png.Encode(&content, picture)
	}
	if err != nil {
		t.Fatal(err)
	}
	return content.Bytes()
}

func TestAvatarUploadIntegration(t *testing.T) {
	db := authTestDatabase(t)
	repo := postgres.New(db)
	ctx := context.Background()
	seed := func(name string) auth.User {
		t.Helper()
		user, err := repo.CreateUser(ctx, name, "fixture-password-hash-not-for-login")
		if err != nil {
			t.Fatal(err)
		}
		return user
	}
	alice, bob := seed("Alice_1"), seed("Bob_2")
	const secret = "avatar-integration-shared-secret-32-bytes"
	verifier, err := jwtauth.New(secret)
	if err != nil {
		t.Fatal(err)
	}
	routes := http.NewServeMux()
	registerAvatarRoutes(routes, verifier, repo)
	routes.Handle("/", newDirectoryHandler(auth.NewDirectory(repo), verifier))
	var ready atomic.Bool
	ready.Store(true)
	handler := newAuthHandler(&ready, newLogger(io.Discard, "auth", slog.LevelInfo), nil, repo.CheckReady, routes)
	server := httptest.NewTLSServer(handler)
	t.Cleanup(server.Close)

	token := func(id string) string {
		t.Helper()
		return directoryTestJWT(t, secret, id, time.Now().Add(time.Minute))
	}
	aliceToken, bobToken := token(alice.ID), token(bob.ID)
	type bodyReader struct{ io.Reader }
	request := func(method, path, jwt, mediaType string, body []byte, chunked bool) (int, http.Header, []byte) {
		t.Helper()
		var reader io.Reader = bytes.NewReader(body)
		if chunked {
			reader = bodyReader{reader}
		}
		req, err := http.NewRequest(method, server.URL+path, reader)
		if err != nil {
			t.Fatal(err)
		}
		if jwt != "" {
			req.Header.Set("Authorization", "Bearer "+jwt)
		}
		req.Header.Set("Content-Type", mediaType)
		response, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = response.Body.Close() }()
		data, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatal(err)
		}
		return response.StatusCode, response.Header, data
	}
	upload := func(jwt, mediaType string, body []byte, chunked bool, want int) []byte {
		t.Helper()
		status, _, response := request(http.MethodPut, "/me/avatar", jwt, mediaType, body, chunked)
		if status != want {
			t.Fatalf("upload status=%d want=%d response=%s", status, want, response)
		}
		return response
	}
	version := func(response []byte) string {
		t.Helper()
		var avatar struct {
			Version string `json:"avatar_version"`
		}
		if err := json.Unmarshal(response, &avatar); err != nil ||
			!regexp.MustCompile("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$").MatchString(avatar.Version) {
			t.Fatalf("expected avatar_version UUID, got %s (%v)", response, err)
		}
		return avatar.Version
	}
	read := func(owner, expectedVersion, expectedType string) []byte {
		t.Helper()
		var version, mediaType string
		var content []byte
		err := db.QueryRow("SELECT version, content_type, content FROM auth.user_avatars WHERE user_id = $1", owner).
			Scan(&version, &mediaType, &content)
		if err != nil || version != expectedVersion || mediaType != expectedType {
			t.Fatalf("saved avatar metadata=(%s, %s, %v), want (%s, %s)", version, mediaType, err, expectedVersion, expectedType)
		}
		if _, _, err := image.Decode(bytes.NewReader(content)); err != nil {
			t.Fatalf("saved avatar is not a valid raster: %v", err)
		}
		return content
	}

	readAvatar := func(owner, jwt, expectedVersion, expectedType string, expected []byte) {
		t.Helper()
		status, headers, body := request(http.MethodGet, "/users/"+owner+"/avatar", jwt, "", nil, false)
		if status != http.StatusOK {
			t.Fatalf("read avatar: status=%d, want 200", status)
		}
		if headers.Get("Avatar-Version") != expectedVersion ||
			headers.Get("Content-Type") != expectedType ||
			headers.Get("Cache-Control") != "private, no-store" ||
			headers.Get("X-Content-Type-Options") != "nosniff" ||
			headers.Get("Content-Length") != strconv.Itoa(len(expected)) {
			t.Fatalf("unexpected avatar headers: %v", headers)
		}
		if !bytes.Equal(body, expected) {
			t.Fatal("received bytes differ from the stored avatar")
		}
	}

	// Older accounts still have an ordinary /me and no avatar row.
	status, _, oldProfile := request(http.MethodGet, "/me", aliceToken, "", nil, false)
	var profile map[string]json.RawMessage
	if err := json.Unmarshal(oldProfile, &profile); status != http.StatusOK || err != nil ||
		string(profile["avatar_version"]) != "null" {
		t.Fatalf("unexpected existing /me: status=%d body=%s", status, oldProfile)
	}
	const missingUser = "10000000-0000-4000-8000-000000000001"
	for _, owner := range []string{alice.ID, missingUser} {
		status, headers, body := request(http.MethodGet, "/users/"+owner+"/avatar", bobToken, "", nil, false)
		if status != http.StatusNotFound || headers.Get("Cache-Control") != "no-store" {
			t.Fatalf("read missing avatar: status=%d, headers=%v", status, headers)
		}
		requireAvatarError(t, headers, body, "avatar_not_found")
	}
	status, headers, body := request(http.MethodGet, "/users/x%2Fy/avatar", bobToken, "", nil, false)
	if status != http.StatusUnprocessableEntity {
		t.Fatalf("read malformed owner: status=%d, want 422", status)
	}
	var malformed struct {
		Code    string            `json:"code"`
		Details []auth.FieldError `json:"details"`
	}
	if err := json.Unmarshal(body, &malformed); err != nil ||
		headers.Get("Content-Type") != "application/json" || malformed.Code != "validation_error" ||
		len(malformed.Details) != 1 || malformed.Details[0].Field != "user_id" {
		t.Fatalf("unexpected malformed avatar response: %s (%v)", body, err)
	}
	jpegBytes := avatarRaster(t, auth.AvatarJPEG, 10, 10)
	pngBytes := avatarRaster(t, auth.AvatarPNG, 10, 10)
	upload("", "image/svg+xml", pngBytes, false, http.StatusUnauthorized)
	upload(token("10000000-0000-4000-8000-000000000001"), auth.AvatarPNG, pngBytes, false, http.StatusUnauthorized)
	var count int
	if err := db.QueryRow("SELECT count(*) FROM auth.user_avatars").Scan(&count); err != nil || count != 0 {
		t.Fatalf("avatar rows after unauthorized requests: %d (%v)", count, err)
	}

	// The body cap is inclusive. Only the canonical image reaches PostgreSQL.
	limitBody := make([]byte, auth.MaxAvatarBytes)
	copy(limitBody, pngBytes)
	first := version(upload(aliceToken, auth.AvatarPNG, limitBody, true, http.StatusOK))
	firstContent := read(alice.ID, first, auth.AvatarPNG)
	if len(firstContent) >= len(limitBody) {
		t.Fatal("body was not normalized before storage")
	}
	readAvatar(alice.ID, aliceToken, first, auth.AvatarPNG, firstContent)
	readAvatar(alice.ID, bobToken, first, auth.AvatarPNG, firstContent)
	for _, unauthorized := range []string{"", token(missingUser)} {
		status, headers, body := request(http.MethodGet, "/users/"+alice.ID+"/avatar", unauthorized, "", nil, false)
		if status != http.StatusUnauthorized || headers.Get("Avatar-Version") != "" || headers.Get("Cache-Control") != "no-store" {
			t.Fatalf("unauthorized avatar read: status=%d, headers=%v", status, headers)
		}
		var failure struct {
			Code string `json:"code"`
		}
		if err := json.Unmarshal(body, &failure); err != nil || failure.Code != "unauthorized" {
			t.Fatalf("unexpected unauthorized avatar response: %s (%v)", body, err)
		}
	}
	if retry := version(upload(aliceToken, auth.AvatarPNG, pngBytes, false, http.StatusOK)); retry != first {
		t.Fatal("retry changed version for identical normalized image")
	}
	bobVersion := version(upload(bobToken, auth.AvatarPNG, pngBytes, false, http.StatusOK))
	read(bob.ID, bobVersion, auth.AvatarPNG)

	second := version(upload(aliceToken, auth.AvatarJPEG, jpegBytes, false, http.StatusOK))
	if second == first {
		t.Fatal("replacement did not change version")
	}
	previous := read(alice.ID, second, auth.AvatarJPEG)
	readAvatar(alice.ID, bobToken, second, auth.AvatarJPEG, previous)
	for _, test := range []struct {
		name      string
		mediaType string
		body      []byte
		chunked   bool
		want      int
	}{
		{"unsupported type", "image/svg+xml", pngBytes, false, 415},
		{"mismatched type", auth.AvatarJPEG, pngBytes, false, 422},
		{"corrupt raster after valid header", auth.AvatarPNG, pngBytes[:len(pngBytes)-8], false, 422},
		{"side above limit", auth.AvatarPNG, avatarRaster(t, auth.AvatarPNG, 2049, 1), false, 422},
		{"pixel count above limit", auth.AvatarPNG, avatarRaster(t, auth.AvatarPNG, 1024, 1025), false, 422},
		{"known length above limit", auth.AvatarPNG, append(limitBody, 0), false, 413},
		{"chunked body above limit", auth.AvatarPNG, append(limitBody, 0), true, 413},
	} {
		t.Run(test.name, func(t *testing.T) {
			upload(aliceToken, test.mediaType, test.body, test.chunked, test.want)
			if content := read(alice.ID, second, auth.AvatarJPEG); !bytes.Equal(content, previous) {
				t.Fatal("invalid upload changed stored image")
			}
		})
	}
	status, _, _ = request(http.MethodDelete, "/me/avatar", "", "", nil, false)
	if status != http.StatusUnauthorized {
		t.Fatalf("unauthorized delete: status=%d", status)
	}
	status, _, body = request(http.MethodDelete, "/me/avatar", aliceToken, "", nil, false)
	if status != http.StatusNoContent || len(body) != 0 {
		t.Fatalf("delete avatar: status=%d body=%s", status, body)
	}
	status, headers, body = request(http.MethodGet, "/users/"+alice.ID+"/avatar", bobToken, "", nil, false)
	if status != http.StatusNotFound {
		t.Fatalf("read after delete: status=%d", status)
	}
	requireAvatarError(t, headers, body, "avatar_not_found")
	status, headers, body = request(http.MethodDelete, "/me/avatar", aliceToken, "", nil, false)
	if status != http.StatusNotFound {
		t.Fatalf("delete missing avatar: status=%d", status)
	}
	requireAvatarError(t, headers, body, "avatar_not_found")
	second = version(upload(aliceToken, auth.AvatarJPEG, jpegBytes, false, http.StatusOK))
	previous = read(alice.ID, second, auth.AvatarJPEG)

	if _, err := db.Exec("ALTER TABLE auth.user_avatars ADD CHECK (content_type = 'image/jpeg') NOT VALID"); err != nil {
		t.Fatal(err)
	}
	status, errorHeaders, errorBody := request(http.MethodPut, "/me/avatar", aliceToken, auth.AvatarPNG, pngBytes, false)
	if status != http.StatusInternalServerError {
		t.Fatalf("failed database write gave status %d, want 500", status)
	}
	requireAvatarError(t, errorHeaders, errorBody, "internal_error")
	if content := read(alice.ID, second, auth.AvatarJPEG); !bytes.Equal(content, previous) {
		t.Fatal("database failure changed stored image")
	}
	readAvatar(alice.ID, bobToken, second, auth.AvatarJPEG, previous)
	readAvatar(bob.ID, aliceToken, bobVersion, auth.AvatarPNG, read(bob.ID, bobVersion, auth.AvatarPNG))
	if err := db.QueryRow("SELECT count(*) FROM auth.user_avatars").Scan(&count); err != nil || count != 2 {
		t.Fatalf("expected one row per owner, got %d (%v)", count, err)
	}
	// Force a read-side database failure after validating all stored rows.
	if _, err := db.Exec("ALTER TABLE auth.user_avatars RENAME TO unavailable_avatars"); err != nil {
		t.Fatal(err)
	}
	status, headers, body = request(http.MethodGet, "/users/"+alice.ID+"/avatar", bobToken, "", nil, false)
	if status != http.StatusInternalServerError || headers.Get("Cache-Control") != "no-store" {
		t.Fatalf("read error: status=%d, headers=%v", status, headers)
	}
	requireAvatarError(t, headers, body, "internal_error")
	status, headers, body = request(http.MethodDelete, "/me/avatar", aliceToken, "", nil, false)
	if status != http.StatusInternalServerError {
		t.Fatalf("delete error: status=%d, want 500", status)
	}
	requireAvatarError(t, headers, body, "internal_error")

}

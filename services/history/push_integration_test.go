package main

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/later"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	"github.com/messenger-go-team/messenger/services/history/internal/push"
)

type fakeDelivery struct {
	active bool
	status int
	events []push.Event
}

func (d *fakeDelivery) PushSessionActive(context.Context, string, string) (bool, error) {
	return d.active, nil
}
func (d *fakeDelivery) Send(_ context.Context, _ push.Subscription, e push.Event, _ int) (int, error) {
	d.events = append(d.events, e)
	return d.status, nil
}

func TestWebPushDeliveryIntegration(t *testing.T) {
	db := historyDatabase(t)
	applyHistoryMigration(t, db, "000002_later_entries")
	applyHistoryMigration(t, db, "000007_web_push")
	ctx := t.Context()
	repo := &postgres.Repository{DB: db, WebPush: true}
	chat, _, err := repo.Personal(ctx, userA, userB)
	if err != nil {
		t.Fatal(err)
	}
	delivery := &fakeDelivery{active: true, status: 201}
	svc := &push.Service{DB: db, Sessions: delivery, Sender: delivery}
	routes := newHistoryHTTPRoutes()
	verifier, err := jwtauth.New(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	pushRoutes(routes.handle, svc, verifier, "test-public")
	token := func(user, sid string) string {
		raw, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{"sub": user, "sid": sid, "iat": time.Now().Unix(), "exp": time.Now().Add(time.Minute).Unix()}).SignedString([]byte(testSecret))
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}
	request := func(method, bearer, body string, want int) string {
		t.Helper()
		r := httptest.NewRequest(method, "/notifications/push", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer "+bearer)
		w := httptest.NewRecorder()
		routes.mux.ServeHTTP(w, r)
		if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("expected %d, got %d: %s", want, w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	sub := push.Subscription{Endpoint: "https://fcm.googleapis.com/fcm/send/test"}
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	sub.Keys.P256dh = base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes())
	sub.Keys.Auth = base64.RawURLEncoding.EncodeToString(make([]byte, 16))
	b, err := json.Marshal(sub)
	if err != nil {
		t.Fatal(err)
	}
	body := string(b)
	a, bearer := token(userA, userA), token(userB, userB)
	request("GET", "bad", "", 401)
	request("GET", bearer, "", 200)
	request("PUT", historyJWT(t, userB), body, 401)
	request("PUT", bearer, strings.Replace(body, "fcm.googleapis.com", "example.com", 1), 422)
	request("PUT", bearer, body, 204)
	request("PUT", bearer, body, 204)
	hashes, err := svc.EndpointHashes(ctx, userB, userB)
	if err != nil || len(hashes) != 1 || hashes[0] != fmt.Sprintf("%x", sha256.Sum256([]byte(sub.Endpoint))) {
		t.Fatal("subscription fingerprint mismatch", err)
	}
	hashes, err = svc.EndpointHashes(ctx, userB, userA)
	if err != nil || len(hashes) != 0 {
		t.Fatal("subscription exposed to another session", err)
	}
	request("PUT", a, body, 409)
	request("PUT", token(userB, userA), body, 409)
	request("PUT", a, strings.Replace(body, "/test", "/sender", 1), 204)
	run := func(query string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	run("UPDATE history.push_subscriptions SET created_at=now()-interval '10 minutes'")
	flush := func(want bool) {
		t.Helper()
		run("UPDATE history.push_outbox SET next_at=now() WHERE next_at IS NOT NULL")
		ok, err := svc.Dispatch(ctx)
		if err != nil || ok != want {
			t.Fatalf("dispatch got %v want %v: %v", ok, want, err)
		}
	}
	save := func(id string) string {
		t.Helper()
		input := messages.Input{ChatID: chat.ID, SenderID: userA, ClientID: id, Body: "private"}
		m, err := repo.Save(ctx, input)
		if err != nil {
			t.Fatal(err)
		}
		again, err := repo.Save(ctx, input)
		if err != nil || !again.Duplicate {
			t.Fatal("message retry was not idempotent", err)
		}
		return m.ID
	}
	msg := save(userA)
	flush(true)
	flush(false)
	if len(delivery.events) != 1 || delivery.events[0].User != userB || delivery.events[0].Message != msg || delivery.events[0].Type != "message" {
		t.Fatal("wrong message recipient or duplicate")
	}
	save(userB)
	run("UPDATE history.chat_members SET last_read_seq=2,last_delivered_seq=2 WHERE user_id=$1", userB)
	flush(true)
	if len(delivery.events) != 1 {
		t.Fatal("already read message was pushed")
	}
	run("INSERT INTO history.later_entries(user_id,message_id) VALUES($1,$2)", userB, msg)
	schedule := func() {
		t.Helper()
		if err := svc.Schedule(ctx); err != nil {
			t.Fatal(err)
		}
	}
	schedule()
	flush(false)
	run("UPDATE history.later_entries SET due_at=now()-interval '1 minute'")
	schedule()
	schedule()
	run("UPDATE history.later_entries SET due_at=now()+interval '1 hour',updated_at=clock_timestamp()")
	flush(true)
	if len(delivery.events) != 1 {
		t.Fatal("rescheduled reminder was sent")
	}
	run("UPDATE history.later_entries SET due_at=now()-interval '1 minute',updated_at=clock_timestamp()")
	schedule()
	flush(true)
	schedule()
	flush(false)
	if len(delivery.events) != 2 || delivery.events[1].Type != "later" || delivery.events[1].Message != msg || delivery.events[1].User != userB {
		t.Fatal("wrong reminder")
	}
	reminders := postgres.LaterRepository{DB: db}
	var due time.Time
	var laterID string
	if err := db.QueryRow("SELECT id,due_at FROM history.later_entries").Scan(&laterID, &due); err != nil {
		t.Fatal(err)
	}
	if _, _, err := reminders.Save(ctx, later.SaveInput{UserID: userB, ChatID: chat.ID, MessageID: msg, DueAt: &due}); err != nil {
		t.Fatal(err)
	}
	if _, err := reminders.Reschedule(ctx, userB, laterID, &due); err != nil {
		t.Fatal(err)
	}
	schedule()
	flush(false)

	run("UPDATE history.later_entries SET due_at=now()-interval '1 minute',updated_at=clock_timestamp()")
	schedule()
	run("UPDATE history.later_entries SET state='done'")
	flush(true)
	if len(delivery.events) != 2 {
		t.Fatal("completed reminder was sent")
	}
	save(userC)
	run("DELETE FROM history.chat_members WHERE user_id=$1", userB)
	flush(true)
	if len(delivery.events) != 2 {
		t.Fatal("recipient lost membership")
	}
	run("INSERT INTO history.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')", chat.ID, userB)
	save(missing)
	delivery.active = false
	flush(true)
	if len(delivery.events) != 2 {
		t.Fatal("logout did not stop pending push")
	}
	request("PUT", bearer, body, 401)
	delivery.active = true
	request("PUT", bearer, body, 204)
	del := `{"endpoint":"https://fcm.googleapis.com/fcm/send/test"}`
	request("DELETE", a, del, 204)
	request("PUT", a, body, 409)
	// Transient provider failures preserve the same event ID. A definitive
	// expiration removes the binding and queued work from this session.
	save("7721837d-ee58-48fc-9125-26d8584b84e8")
	delivery.status = 503
	run("UPDATE history.push_outbox SET next_at=now() WHERE next_at IS NOT NULL")
	if ok, err := svc.Dispatch(ctx); !ok || err == nil {
		t.Fatal("expected transient delivery failure")
	}
	delivery.status = 410
	flush(true)
	flush(false)
	if len(delivery.events) != 4 || delivery.events[2].ID != delivery.events[3].ID {
		t.Fatal("event_id changed on retry")
	}
	if !strings.Contains(request("GET", bearer, "", 200), `"endpoint_hashes":[]`) {
		t.Fatal("expired subscription still reported")
	}
	request("PUT", bearer, body, 204)
	request("DELETE", bearer, del, 204)
	request("PUT", a, body, 204)
}

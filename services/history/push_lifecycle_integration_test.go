package main

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/messenger-go-team/messenger/services/history/internal/later"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	"github.com/messenger-go-team/messenger/services/history/internal/push"
)

type pushSenderFunc func(context.Context, push.Subscription, push.Event, int) (int, error)

func (f pushSenderFunc) Send(ctx context.Context, sub push.Subscription, event push.Event, ttl int) (int, error) {
	return f(ctx, sub, event, ttl)
}

func TestWebPushRecoveredLeaseRejectsStaleProviderResult(t *testing.T) {
	db := laterDatabase(t)
	applyHistoryMigration(t, db, "000007_web_push")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	repo := &postgres.Repository{DB: db, WebPush: true}
	chat, _, err := repo.Personal(ctx, userA, userB)
	if err != nil {
		t.Fatal(err)
	}
	delivery := &fakeDelivery{active: true, status: http.StatusCreated}
	current := &push.Service{DB: db, Sessions: delivery, Sender: delivery}
	if err := current.Subscribe(ctx, userB, userB, push.Subscription{Endpoint: "https://fcm.googleapis.com/fcm/send/lease"}); err != nil {
		t.Fatal(err)
	}
	saveDue := func(clientID string) string {
		t.Helper()
		msg, err := repo.Save(ctx, messages.Input{ChatID: chat.ID, SenderID: userA, ClientID: clientID, Body: "test"})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.ExecContext(ctx, "UPDATE history.push_outbox SET next_at=now()-interval '1 second' WHERE message_id=$1", msg.ID); err != nil {
			t.Fatal(err)
		}
		return msg.ID
	}
	first := saveDue(userA)
	started := make(chan push.Event, 1)
	release := make(chan struct{})
	slow := &push.Service{DB: db, Sessions: delivery, Sender: pushSenderFunc(func(ctx context.Context, _ push.Subscription, event push.Event, _ int) (int, error) {
		started <- event
		select {
		case <-release:
			return http.StatusGone, nil
		case <-ctx.Done():
			return 0, ctx.Err()
		}
	})}
	type result struct {
		found bool
		err   error
	}
	done := make(chan result, 1)
	go func() {
		found, err := slow.Dispatch(ctx)
		done <- result{found, err}
	}()
	var before push.Event
	select {
	case before = <-started:
	case r := <-done:
		t.Fatalf("worker finished without calling provider: %+v", r)
	case <-ctx.Done():
		t.Fatal("worker never reached provider")
	}
	if found, err := current.Dispatch(ctx); found || err != nil {
		t.Fatalf("another worker claimed a live lease: %v, %v", found, err)
	}
	// Move only this fixture's lease past its deadline, without sleeping or
	// contacting a real provider, while the first attempt is still in flight.
	if _, err := db.ExecContext(ctx, "UPDATE history.push_outbox SET next_at=now()-interval '1 second' WHERE message_id=$1", first); err != nil {
		t.Fatal(err)
	}
	if found, err := current.Dispatch(ctx); !found || err != nil {
		t.Fatalf("next worker did not recover the expired lease: %v, %v", found, err)
	}
	if len(delivery.events) != 1 || delivery.events[0].ID != before.ID || before.Message != first {
		t.Fatal("the recovered attempt did not retain the same event")
	}
	next := saveDue(userB)
	close(release)
	select {
	case r := <-done:
		if !r.found || r.err != nil {
			t.Fatalf("stale worker result: %+v", r)
		}
	case <-ctx.Done():
		t.Fatal("stale worker did not finish")
	}
	hashes, err := current.EndpointHashes(ctx, userB, userB)
	if err != nil || len(hashes) != 1 {
		t.Fatalf("late 410 removed the newer binding: active=%d err=%v", len(hashes), err)
	}
	if found, err := current.Dispatch(ctx); !found || err != nil || len(delivery.events) != 2 || delivery.events[1].Message != next {
		t.Fatalf("late 410 removed the remaining queue: found=%v err=%v", found, err)
	}

	rekeyed := saveDue(userC)
	changed := push.Subscription{Endpoint: "https://fcm.googleapis.com/fcm/send/lease"}
	changed.Keys.Auth = "changed"
	rekey := &push.Service{DB: db, Sessions: delivery, Sender: pushSenderFunc(func(ctx context.Context, _ push.Subscription, _ push.Event, _ int) (int, error) {
		return http.StatusNotFound, current.Subscribe(ctx, userB, userB, changed)
	})}
	if found, err := rekey.Dispatch(ctx); !found || err != nil {
		t.Fatalf("binding rotation did not complete: %v, %v", found, err)
	}
	hashes, err = current.EndpointHashes(ctx, userB, userB)
	if err != nil || len(hashes) != 1 {
		t.Fatalf("late 404 retired replacement keys: active=%d err=%v", len(hashes), err)
	}
	if err := current.Subscribe(ctx, userB, userA, push.Subscription{Endpoint: "https://fcm.googleapis.com/fcm/send/other"}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, "UPDATE history.push_outbox SET next_at=now()-interval '1 second' WHERE message_id=$1", rekeyed); err != nil {
		t.Fatal(err)
	}
	delivery.status = http.StatusGone
	if found, err := current.Dispatch(ctx); !found || err != nil {
		t.Fatalf("incumbent 410 did not finish: %v, %v", found, err)
	}
	hashes, err = current.EndpointHashes(ctx, userB, userB)
	other, otherErr := current.EndpointHashes(ctx, userB, userA)
	if err != nil || otherErr != nil || len(hashes) != 0 || len(other) != 1 {
		t.Fatalf("incumbent 410 did not retire only its binding: claimed=%d other=%d err=%v/%v", len(hashes), len(other), err, otherErr)
	}
}

type pushSessionsFunc func(context.Context, string, string) (bool, error)

func (f pushSessionsFunc) PushSessionActive(ctx context.Context, user, sid string) (bool, error) {
	return f(ctx, user, sid)
}

func TestWebPushDropsEventsInvalidatedDuringAuthCheck(t *testing.T) {
	for _, scenario := range []string{"read", "membership", "unsubscribe", "reschedule", "done", "session ended"} {
		t.Run(scenario, func(t *testing.T) {
			db := laterDatabase(t)
			applyHistoryMigration(t, db, "000007_web_push")
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			deliverReminder := scenario == "reschedule" || scenario == "done"
			repo := &postgres.Repository{DB: db, WebPush: !deliverReminder}
			reminders := &postgres.LaterRepository{DB: db}
			chat, _, err := repo.Personal(ctx, userA, userB)
			if err != nil {
				t.Fatal(err)
			}
			delivery := &fakeDelivery{active: true, status: http.StatusCreated}
			svc := &push.Service{DB: db, Sessions: delivery, Sender: delivery}
			sub := push.Subscription{Endpoint: "https://fcm.googleapis.com/fcm/send/slow-auth"}
			if err := svc.Subscribe(ctx, userB, userB, sub); err != nil {
				t.Fatal(err)
			}
			msg, err := repo.Save(ctx, messages.Input{ChatID: chat.ID, SenderID: userA, ClientID: userA, Body: "test"})
			if err != nil {
				t.Fatal(err)
			}
			var laterID string
			if deliverReminder {
				due := time.Now().Add(-time.Minute).Truncate(time.Microsecond)
				entry, _, err := reminders.Save(ctx, later.SaveInput{UserID: userB, MessageID: msg.ID, ChatID: chat.ID, DueAt: &due})
				if err != nil {
					t.Fatal(err)
				}
				laterID = entry.ID
				if _, err := db.ExecContext(ctx, "UPDATE history.push_subscriptions SET created_at=now()-interval '2 minutes'"); err != nil {
					t.Fatal(err)
				}
				if err := svc.Schedule(ctx); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := db.ExecContext(ctx, "UPDATE history.push_outbox SET next_at=now()-interval '1 second'"); err != nil {
				t.Fatal(err)
			}
			waiting := make(chan struct{})
			resume := make(chan struct{})
			svc.Sessions = pushSessionsFunc(func(ctx context.Context, _, _ string) (bool, error) {
				close(waiting)
				select {
				case <-resume:
					return scenario != "session ended", nil
				case <-ctx.Done():
					return false, ctx.Err()
				}
			})
			done := make(chan error, 1)
			go func() {
				found, err := svc.Dispatch(ctx)
				if err == nil && !found {
					err = errors.New("no notification claimed")
				}
				done <- err
			}()
			select {
			case <-waiting:
			case err := <-done:
				t.Fatal("worker never checked Auth", err)
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			switch scenario {
			case "read":
				err = repo.MarkRead(ctx, chat.ID, userB, msg.Seq)
			case "membership":
				_, err = db.ExecContext(ctx, "DELETE FROM history.chat_members WHERE chat_id=$1 AND user_id=$2", chat.ID, userB)
			case "unsubscribe":
				err = svc.Unsubscribe(ctx, userB, userB, sub.Endpoint)
			case "reschedule":
				future := time.Now().Add(time.Hour).Truncate(time.Microsecond)
				_, err = reminders.Reschedule(ctx, userB, laterID, &future)
			case "done":
				err = reminders.Complete(ctx, userB, laterID)
			}
			if err != nil {
				t.Fatal(err)
			}
			close(resume)
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			if len(delivery.events) != 0 {
				t.Fatal("invalidated event reached provider")
			}
		})
	}
}

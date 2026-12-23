package reading

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
)

type testEventReadRepo struct {
	Repository
	snapshot func(context.Context, string, string, Query) (Snapshot, error)
	events   func(context.Context, string, string, EventQuery) (EventPage, error)
}

func (r testEventReadRepo) MessageSnapshot(ctx context.Context, chat, user string, q Query) (Snapshot, error) {
	return r.snapshot(ctx, chat, user, q)
}

func (r testEventReadRepo) MessageEvents(ctx context.Context, chat, user string, q EventQuery) (EventPage, error) {
	return r.events(ctx, chat, user, q)
}

func TestMessageEventReadsService(t *testing.T) {
	ctx := t.Context()
	before, after, through := int64(4), int64(4), int64(13)
	snapshotQuery := Query{Before: &before, Limit: 1}
	eventQuery := EventQuery{After: &after, Through: &through, Limit: 100}
	var snapshots, pages int
	service := Service{Repo: testEventReadRepo{
		snapshot: func(gotCtx context.Context, chat, user string, q Query) (Snapshot, error) {
			snapshots++
			if gotCtx != ctx || chat != chatID || user != readerID || !reflect.DeepEqual(q, snapshotQuery) {
				t.Fatal(chat, user, q)
			}
			return Snapshot{SnapshotSeq: through}, nil
		},
		events: func(gotCtx context.Context, chat, user string, q EventQuery) (EventPage, error) {
			pages++
			if gotCtx != ctx || chat != chatID || user != readerID || !reflect.DeepEqual(q, eventQuery) {
				t.Fatal(chat, user, q)
			}
			// A business error from the authorized storage survives unchanged.
			return EventPage{}, ErrEventResync
		},
	}}
	s, err := service.MessageSnapshot(ctx, strings.ToUpper(chatID), strings.ToUpper(readerID), snapshotQuery)
	if err != nil || s.SnapshotSeq != through {
		t.Fatal(s, err)
	}
	if _, err := service.MessageEvents(ctx, strings.ToUpper(chatID), strings.ToUpper(readerID), eventQuery); !errors.Is(err, ErrEventResync) {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		chat, user string
		want       error
	}{
		{chatID, "not-a-user", chats.ErrIdentity},
		{"not-a-chat", readerID, chats.ErrInvalid},
	} {
		if _, err := service.MessageSnapshot(ctx, tc.chat, tc.user, snapshotQuery); !errors.Is(err, tc.want) {
			t.Fatal(tc, err)
		}
		if _, err := service.MessageEvents(ctx, tc.chat, tc.user, eventQuery); !errors.Is(err, tc.want) {
			t.Fatal(tc, err)
		}
	}
	zero, minusOne, beyond := int64(0), int64(-1), messages.MaxSeq+1
	for _, q := range []Query{{After: &after, Limit: 1}, {Before: &zero, Limit: 1}, {Limit: 101}} {
		if _, err := service.MessageSnapshot(ctx, chatID, readerID, q); !errors.Is(err, chats.ErrInvalid) {
			t.Fatal(q, err)
		}
	}
	for _, q := range []EventQuery{
		{Limit: 1},
		{After: &minusOne, Limit: 1},
		{After: &beyond, Limit: 1},
		{After: &after, Limit: 0},
		{After: &after, Limit: 101},
		{After: &after, Through: &zero, Limit: 1},
		{After: &after, Through: &beyond, Limit: 1},
	} {
		if _, err := service.MessageEvents(ctx, chatID, readerID, q); !errors.Is(err, chats.ErrInvalid) {
			t.Fatal(q, err)
		}
	}
	maximum := messages.MaxSeq
	for _, q := range []EventQuery{
		{After: &zero, Through: &zero, Limit: 1},
		{After: &maximum, Through: &maximum, Limit: 100},
		{After: &zero, Limit: 50},
	} {
		if err := q.Validate(); err != nil {
			t.Fatal(q, err)
		}
	}
	if snapshots != 1 || pages != 1 {
		t.Fatal("invalid input reached storage", snapshots, pages)
	}
}

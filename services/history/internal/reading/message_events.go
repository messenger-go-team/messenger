package reading

import (
	"context"
	"errors"
	"time"

	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
)

var ErrEventResync = errors.New("message event cursor no longer available")

type EventState struct {
	Status     string     `json:"status"`
	VersionSeq int64      `json:"version_seq"`
	Message    *Message   `json:"message,omitempty"`
	EditedAt   *time.Time `json:"edited_at,omitempty"`
}

type Snapshot struct {
	SnapshotSeq    int64        `json:"snapshot_seq"`
	LastMessageSeq int64        `json:"last_message_seq"`
	Items          []EventState `json:"items"`
	NextBeforeSeq  *int64       `json:"next_before_seq"`
}

type MessageEvent struct {
	Type       string     `json:"type"`
	Seq        int64      `json:"seq"`
	MessageID  string     `json:"message_id"`
	MessageSeq int64      `json:"message_seq"`
	State      EventState `json:"state"`
}

type EventPage struct {
	ThroughSeq   int64          `json:"through_seq"`
	NextAfterSeq int64          `json:"next_after_seq"`
	HasMore      bool           `json:"has_more"`
	Events       []MessageEvent `json:"events"`
}

type EventQuery struct {
	After   *int64
	Through *int64
	Limit   int
}

func (q EventQuery) Validate() error {
	if q.After == nil || *q.After < 0 || *q.After > messages.MaxSeq || q.Limit < 1 || q.Limit > 100 {
		return chats.ErrInvalid
	}
	if q.Through != nil && (*q.Through < *q.After || *q.Through > messages.MaxSeq) {
		return chats.ErrInvalid
	}
	return nil
}

func (s *Service) MessageSnapshot(ctx context.Context, chat, user string, q Query) (Snapshot, error) {
	user, err := identity(user)
	if err != nil {
		return Snapshot{}, err
	}
	chat, err = chats.NormalizeID(chat)
	if err != nil {
		return Snapshot{}, err
	}
	if q.After != nil || q.Validate() != nil {
		return Snapshot{}, chats.ErrInvalid
	}
	return s.Repo.MessageSnapshot(ctx, chat, user, q)
}

func (s *Service) MessageEvents(ctx context.Context, chat, user string, q EventQuery) (EventPage, error) {
	user, err := identity(user)
	if err != nil {
		return EventPage{}, err
	}
	chat, err = chats.NormalizeID(chat)
	if err != nil {
		return EventPage{}, err
	}
	if err = q.Validate(); err != nil {
		return EventPage{}, err
	}
	return s.Repo.MessageEvents(ctx, chat, user, q)
}

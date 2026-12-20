package groups

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

var (
	ErrType  = errors.New("invalid group type")
	ErrTitle = errors.New("invalid group title")
)

type Item struct {
	ID           string           `json:"id"`
	Type         string           `json:"type"`
	Title        string           `json:"title"`
	CreatedAt    time.Time        `json:"created_at"`
	OwnerID      string           `json:"owner_id"`
	MembershipID string           `json:"membership_id"`
	LastMessage  *reading.Message `json:"last_message"`
	Unread       int64            `json:"unread_count"`
}

type Repository interface {
	CreateGroup(ctx context.Context, user, kind, title string) (Item, error)
	ListGroups(ctx context.Context, user string) ([]Item, error)
}

type Service struct {
	Repo Repository
}

func (s Service) Create(ctx context.Context, user, kind, title string) (Item, error) {
	if kind != "open" && kind != "closed" {
		return Item{}, ErrType
	}
	title = strings.TrimSpace(title)
	n := utf8.RuneCountInString(title)
	if !utf8.ValidString(title) || n < 1 || n > 100 || strings.ContainsRune(title, 0) {
		return Item{}, ErrTitle
	}
	return s.Repo.CreateGroup(ctx, user, kind, title)
}

func (s Service) List(ctx context.Context, user string) ([]Item, error) {
	return s.Repo.ListGroups(ctx, user)
}

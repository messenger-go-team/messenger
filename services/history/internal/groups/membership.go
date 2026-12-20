package groups

import (
	"context"
	"errors"

	"github.com/messenger-go-team/messenger/services/history/internal/chats"
)

var (
	ErrNotFound         = errors.New("group or membership not found")
	ErrOwnerRequired    = errors.New("group owner required")
	ErrTypeConflict     = errors.New("not a closed group")
	ErrKeyConflict      = errors.New("accepted invitation key belongs to a different username")
	ErrUserNotFound     = errors.New("invited username not found")
	ErrOwnerExitPending = errors.New("owner exit requires the owner transfer operation")
)

type MemberPeriod struct {
	UserID       string
	MembershipID string
	Role         string
}

type Member struct {
	MembershipID string     `json:"membership_id"`
	User         chats.User `json:"user"`
}

type Members struct {
	OwnerID string   `json:"owner_id"`
	Members []Member `json:"members"`
}

type ResolveUsername func(context.Context, string) (string, error)

type MembershipRepository interface {
	GroupMembers(ctx context.Context, viewer, chat string) ([]MemberPeriod, error)
	AddClosedGroupMember(ctx context.Context, viewer, chat, key, username string, resolve ResolveUsername) error
	EndGroupMembership(ctx context.Context, viewer, chat, membership string) error
}

type MembershipService struct {
	Repo    MembershipRepository
	Users   chats.Users
	Resolve ResolveUsername
}

func (s MembershipService) List(ctx context.Context, viewer, chat string) (Members, error) {
	periods, err := s.Repo.GroupMembers(ctx, viewer, chat)
	if err != nil {
		return Members{}, err
	}
	out := Members{Members: make([]Member, 0, len(periods))}
	for _, period := range periods {
		user, err := s.Users.Lookup(ctx, period.UserID)
		if err != nil {
			return Members{}, err
		}
		if period.Role == "owner" {
			out.OwnerID = period.UserID
		}
		out.Members = append(out.Members, Member{MembershipID: period.MembershipID, User: user})
	}
	if out.OwnerID == "" {
		return Members{}, errors.New("active group lacks an owner")
	}
	return out, nil
}

func (s MembershipService) Add(ctx context.Context, viewer, chat, key, username string) error {
	return s.Repo.AddClosedGroupMember(ctx, viewer, chat, key, username, s.Resolve)
}

func (s MembershipService) End(ctx context.Context, viewer, chat, membership string) error {
	return s.Repo.EndGroupMembership(ctx, viewer, chat, membership)
}

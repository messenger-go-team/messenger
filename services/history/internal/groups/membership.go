package groups

import (
	"context"
	"errors"

	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"golang.org/x/sync/errgroup"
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
	out := Members{Members: make([]Member, len(periods))}
	for _, period := range periods {
		if period.Role == "owner" {
			out.OwnerID = period.UserID
			break
		}
	}
	if out.OwnerID == "" {
		return Members{}, errors.New("active group lacks an owner")
	}

	// Limit in-flight profile calls and retain the UUID order of the SQL
	// snapshot. If any call fails, cancel the rest and return no partial list.
	lookups, lookupCtx := errgroup.WithContext(ctx)
	lookups.SetLimit(4)
	for i, period := range periods {
		if lookupCtx.Err() != nil {
			break
		}
		lookups.Go(func() error {
			if err := lookupCtx.Err(); err != nil {
				return err
			}
			user, err := s.Users.Lookup(lookupCtx, period.UserID)
			if err == nil {
				out.Members[i] = Member{MembershipID: period.MembershipID, User: user}
			}
			return err
		})
	}
	if err := lookups.Wait(); err != nil {
		return Members{}, err
	}
	if err := ctx.Err(); err != nil {
		return Members{}, err
	}
	return out, nil
}

func (s MembershipService) Add(ctx context.Context, viewer, chat, key, username string) error {
	return s.Repo.AddClosedGroupMember(ctx, viewer, chat, key, username, s.Resolve)
}

func (s MembershipService) End(ctx context.Context, viewer, chat, membership string) error {
	return s.Repo.EndGroupMembership(ctx, viewer, chat, membership)
}

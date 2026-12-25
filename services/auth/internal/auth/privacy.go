package auth

import (
	"context"
	"errors"
	"strconv"
)

var ErrPolicyUnavailable = errors.New("DM policy unavailable")

type IncomingMessageMode string

const (
	IncomingAll            IncomingMessageMode = "all"
	IncomingManualContacts IncomingMessageMode = "manual_contacts"
)

type IncomingMessagePolicy struct {
	Mode IncomingMessageMode `json:"mode"`
}

type DirectMessagePair struct {
	SenderID    string `json:"sender_id"`
	RecipientID string `json:"recipient_id"`
}

type DirectMessageDecision struct {
	Decision          string             `json:"decision"`
	PostCommitContact *PostCommitContact `json:"post_commit_contact,omitempty"`
}

type PostCommitContact struct {
	ContactRevision string `json:"contact_revision"`
}

type PolicySnapshot struct {
	Enabled       bool
	AccountsExist bool
	Mode          IncomingMessageMode
	Origin        ContactOrigin
	Revision      int64
}

type PrivacyRepository interface {
	IncomingMessageMode(context.Context, string) (IncomingMessageMode, error)
	SetIncomingMessageMode(context.Context, string, IncomingMessageMode) (IncomingMessageMode, error)
	DirectMessageSnapshot(context.Context, string, string) (PolicySnapshot, error)
}

type Privacy struct{ repo PrivacyRepository }

func NewPrivacy(repo PrivacyRepository) *Privacy { return &Privacy{repo: repo} }

func (p *Privacy) IncomingMessagePolicy(ctx context.Context, owner string) (IncomingMessagePolicy, error) {
	mode, err := p.repo.IncomingMessageMode(ctx, owner)
	if err != nil {
		return IncomingMessagePolicy{}, err
	}
	if !validMode(mode) {
		return IncomingMessagePolicy{}, ErrPolicyUnavailable
	}
	return IncomingMessagePolicy{Mode: mode}, nil
}

func (p *Privacy) ReplaceIncomingMessagePolicy(ctx context.Context, owner string, mode IncomingMessageMode) (IncomingMessagePolicy, error) {
	if !validMode(mode) {
		return IncomingMessagePolicy{}, &ValidationError{Details: []FieldError{{Field: "mode", Reason: "Допустимы all и manual_contacts."}}}
	}
	current, err := p.repo.SetIncomingMessageMode(ctx, owner, mode)
	if err != nil {
		return IncomingMessagePolicy{}, err
	}
	if current != mode {
		return IncomingMessagePolicy{}, ErrPolicyUnavailable
	}
	return IncomingMessagePolicy{Mode: current}, nil
}

func validMode(mode IncomingMessageMode) bool {
	return mode == IncomingAll || mode == IncomingManualContacts
}

func (p *Privacy) CheckDirectMessage(ctx context.Context, pair DirectMessagePair) (DirectMessageDecision, error) {
	sender, err1 := NormalizeUserID(pair.SenderID)
	recipient, err2 := NormalizeUserID(pair.RecipientID)
	if err1 != nil || err2 != nil || sender == recipient {
		return DirectMessageDecision{}, &ValidationError{Details: []FieldError{{Field: "pair", Reason: "Ожидаются два различных UUID."}}}
	}
	snapshot, err := p.repo.DirectMessageSnapshot(ctx, sender, recipient)
	if err != nil || !snapshot.Enabled {
		return DirectMessageDecision{}, ErrPolicyUnavailable
	}
	if !snapshot.AccountsExist {
		return DirectMessageDecision{Decision: "deny"}, nil
	}
	if !validMode(snapshot.Mode) || snapshot.Revision < 0 ||
		(snapshot.Origin != "" && snapshot.Origin != ContactManual && snapshot.Origin != ContactAuto) {
		return DirectMessageDecision{}, ErrPolicyUnavailable
	}

	// #325 will add bilateral block state to the same snapshot. No block
	// storage or accepted-event consumer exists in this release.
	if snapshot.Mode == IncomingManualContacts && snapshot.Origin != ContactManual {
		return DirectMessageDecision{Decision: "deny"}, nil
	}
	decision := DirectMessageDecision{Decision: "allow"}
	if snapshot.Mode == IncomingAll && snapshot.Origin == "" {
		decision.PostCommitContact = &PostCommitContact{ContactRevision: "v1_" + strconv.FormatInt(snapshot.Revision, 10)}
	}
	return decision, nil
}

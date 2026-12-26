package auth

import (
	"context"
	"errors"
	"testing"
)

type privacyFixture struct {
	snapshot PolicySnapshot
	mode     IncomingMessageMode
	err      error
	checks   int
}

func (f *privacyFixture) IncomingMessageMode(context.Context, string) (IncomingMessageMode, error) {
	return f.mode, f.err
}
func (f *privacyFixture) SetIncomingMessageMode(_ context.Context, _ string, mode IncomingMessageMode) (IncomingMessageMode, error) {
	if f.err == nil {
		f.mode = mode
	}
	return f.mode, f.err
}
func (f *privacyFixture) DirectMessageSnapshot(context.Context, string, string) (PolicySnapshot, error) {
	f.checks++
	return f.snapshot, f.err
}
func TestPrivacyDecision(t *testing.T) {
	pair := DirectMessagePair{SenderID: "10000000-0000-4000-8000-000000000001", RecipientID: "10000000-0000-4000-8000-000000000002"}
	for _, v := range []struct {
		name          string
		snapshot      PolicySnapshot
		err           error
		decision, rev string
	}{
		{"disabled", PolicySnapshot{Enabled: false, AccountsExist: true, Mode: IncomingAll}, ErrPolicyUnavailable, "", ""},
		{"unknown", PolicySnapshot{Enabled: true}, nil, "deny", ""},
		{"all absent", PolicySnapshot{Enabled: true, AccountsExist: true, Mode: IncomingAll, Revision: 8}, nil, "allow", "v1_8"},
		{"all manual", PolicySnapshot{Enabled: true, AccountsExist: true, Mode: IncomingAll, Origin: ContactManual}, nil, "allow", ""},
		{"all auto", PolicySnapshot{Enabled: true, AccountsExist: true, Mode: IncomingAll, Origin: ContactAuto}, nil, "allow", ""},
		{"manual absent", PolicySnapshot{Enabled: true, AccountsExist: true, Mode: IncomingManualContacts}, nil, "deny", ""},
		{"manual auto", PolicySnapshot{Enabled: true, AccountsExist: true, Mode: IncomingManualContacts, Origin: ContactAuto}, nil, "deny", ""},
		{"manual contact", PolicySnapshot{Enabled: true, AccountsExist: true, Mode: IncomingManualContacts, Origin: ContactManual}, nil, "allow", ""},
		{"bad mode", PolicySnapshot{Enabled: true, AccountsExist: true, Mode: "unknown"}, ErrPolicyUnavailable, "", ""},
		{"bad origin", PolicySnapshot{Enabled: true, AccountsExist: true, Mode: IncomingAll, Origin: "unknown"}, ErrPolicyUnavailable, "", ""},
		{"bad revision", PolicySnapshot{Enabled: true, AccountsExist: true, Mode: IncomingAll, Revision: -1}, ErrPolicyUnavailable, "", ""},
	} {
		t.Run(v.name, func(t *testing.T) {
			f := &privacyFixture{snapshot: v.snapshot}
			out, err := NewPrivacy(f).CheckDirectMessage(t.Context(), pair)
			if !errors.Is(err, v.err) || out.Decision != v.decision || f.checks != 1 {
				t.Fatalf("%+v %v", out, err)
			}
			if v.rev == "" {
				if out.PostCommitContact != nil {
					t.Fatal("unexpected hint")
				}
			} else if out.PostCommitContact == nil || out.PostCommitContact.ContactRevision != v.rev {
				t.Fatal("wrong hint")
			}
		})
	}
	f := &privacyFixture{err: errors.New("failure")}
	if _, err := NewPrivacy(f).CheckDirectMessage(t.Context(), pair); !errors.Is(err, ErrPolicyUnavailable) {
		t.Fatal(err)
	}
	f.checks = 0
	if _, err := NewPrivacy(f).CheckDirectMessage(t.Context(), DirectMessagePair{SenderID: pair.SenderID, RecipientID: pair.SenderID}); err == nil || f.checks != 0 {
		t.Fatal("invalid id reached database")
	}
}
func TestPrivacyMode(t *testing.T) {
	f := &privacyFixture{mode: IncomingAll}
	p := NewPrivacy(f)
	if out, err := p.IncomingMessagePolicy(t.Context(), "owner"); err != nil || out.Mode != IncomingAll {
		t.Fatal(out, err)
	}
	if out, err := p.ReplaceIncomingMessagePolicy(t.Context(), "owner", IncomingManualContacts); err != nil || out.Mode != IncomingManualContacts {
		t.Fatal(out, err)
	}
	if _, err := p.ReplaceIncomingMessagePolicy(t.Context(), "owner", "bad"); err == nil || f.mode != IncomingManualContacts {
		t.Fatal("invalid mode changed record")
	}
	f.err = ErrPolicyUnavailable
	if _, err := p.IncomingMessagePolicy(t.Context(), "owner"); !errors.Is(err, ErrPolicyUnavailable) {
		t.Fatal(err)
	}
	if _, err := p.ReplaceIncomingMessagePolicy(t.Context(), "owner", IncomingAll); !errors.Is(err, ErrPolicyUnavailable) {
		t.Fatal(err)
	}
	f.err = nil
	f.mode = "bad"
	if _, err := p.IncomingMessagePolicy(t.Context(), "owner"); !errors.Is(err, ErrPolicyUnavailable) {
		t.Fatal(err)
	}
}

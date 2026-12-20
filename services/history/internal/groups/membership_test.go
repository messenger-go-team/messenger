package groups

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/messenger-go-team/messenger/services/history/internal/chats"
)

type testRoster []MemberPeriod

func (p testRoster) GroupMembers(context.Context, string, string) ([]MemberPeriod, error) {
	return p, nil
}
func (testRoster) AddClosedGroupMember(context.Context, string, string, string, string, ResolveUsername) error {
	panic("not used")
}
func (testRoster) EndGroupMembership(context.Context, string, string, string) error {
	panic("not used")
}

type profileLookup func(context.Context, string) (chats.User, error)

func (l profileLookup) Lookup(ctx context.Context, id string) (chats.User, error) { return l(ctx, id) }

func TestRosterLookupBoundOrderAndCancellation(t *testing.T) {
	var roster testRoster
	for i := range 12 {
		id := fmt.Sprint(i)
		roster = append(roster, MemberPeriod{UserID: id, MembershipID: "period_" + id, Role: "member"})
	}
	roster[2].Role = "owner"

	for _, cancelled := range []bool{false, true} {
		t.Run(fmt.Sprint(cancelled), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			release := make(chan struct{})
			entered := make(chan struct{}, len(roster))
			var inFlight, maxInFlight atomic.Int32
			users := profileLookup(func(callCtx context.Context, id string) (chats.User, error) {
				n := inFlight.Add(1)
				defer inFlight.Add(-1)
				for m := maxInFlight.Load(); n > m && !maxInFlight.CompareAndSwap(m, n); m = maxInFlight.Load() {
				}
				entered <- struct{}{}
				select {
				case <-release:
					return chats.User{ID: id}, nil
				case <-callCtx.Done():
					return chats.User{}, callCtx.Err()
				}
			})
			type outcome struct {
				members Members
				err     error
			}
			done := make(chan outcome, 1)
			go func() {
				m, err := (MembershipService{Repo: roster, Users: users}).List(ctx, "viewer", "chat")
				done <- outcome{m, err}
			}()
			for range 4 {
				select {
				case <-entered:
				case <-ctx.Done():
					t.Fatal("lookups were serialized")
				}
			}
			if cancelled {
				cancel()
			} else {
				close(release)
			}
			select {
			case o := <-done:
				if maxInFlight.Load() != 4 || inFlight.Load() != 0 {
					t.Fatalf("unexpected worker count max=%d active=%d", maxInFlight.Load(), inFlight.Load())
				}
				if cancelled {
					if !errors.Is(o.err, context.Canceled) || len(o.members.Members) != 0 || len(entered) != 0 {
						t.Fatalf("cancel returned partial data or started more calls: %+v", o)
					}
					return
				}
				if o.err != nil || o.members.OwnerID != "2" || len(o.members.Members) != len(roster) {
					t.Fatalf("incomplete roster: %+v", o)
				}
				for i, m := range o.members.Members {
					if m.User.ID != roster[i].UserID || m.MembershipID != roster[i].MembershipID {
						t.Fatalf("output lost snapshot order at %d: %+v", i, m)
					}
				}
			case <-time.After(3 * time.Second):
				t.Fatal("workers did not release promptly")
			}
		})
	}
}

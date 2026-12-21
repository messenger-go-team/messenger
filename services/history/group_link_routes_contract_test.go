package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/groups"
)

// Use the same application registrations as History with attachments enabled.
// No repository is needed to register or identify the handlers.
func groupLinkContractRoutes(t *testing.T) *historyHTTPRoutes {
	t.Helper()
	verifier, err := jwtauth.New(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	routes := chatRoutes(nil, verifier, nil, nil)
	groupRoutes(routes, groups.Service{}, verifier)
	groupMembershipRoutes(routes, groups.MembershipService{}, verifier)
	pushRoutes(routes.handle, nil, verifier, "")
	attachmentRoutes(routes.handle, nil, attachmentLimits{}, verifier)
	return routes
}

func TestGroupLinkRouteContract(t *testing.T) {
	// npm run check verifies this fixture against the eight OpenAPI operations.
	data, err := os.ReadFile("../../docs/qa/api-tests/group-link-routes.json")
	if err != nil {
		t.Fatal(err)
	}
	var planned map[string]string
	if err := json.Unmarshal(data, &planned); err != nil {
		t.Fatal(err)
	}
	if len(planned) != 8 {
		t.Fatalf("got %d planned operations, want 8", len(planned))
	}

	routes := groupLinkContractRoutes(t)
	for pattern, operation := range planned {
		routes.handle(pattern, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("X-Test-Operation", operation)
			w.WriteHeader(http.StatusNoContent)
		}))
	}

	const chatID = "00000000-0000-4000-8000-000000000001"
	const attachmentID = "00000000-0000-4000-8000-000000000002"
	target := strings.NewReplacer("{chat_id}", chatID, "{attachment_id}", attachmentID)
	for pattern, operation := range planned {
		t.Run(operation, func(t *testing.T) {
			method, path, ok := strings.Cut(pattern, " ")
			if !ok {
				t.Fatalf("invalid fixture pattern %q", pattern)
			}
			req := httptest.NewRequest(method, target.Replace(path), nil)
			w := httptest.NewRecorder()
			routes.mux.ServeHTTP(w, req)
			if got := w.Header().Get("X-Test-Operation"); got != operation || w.Code != http.StatusNoContent {
				t.Fatalf("%s %s reached %q (status %d), want %q", method, req.URL.Path, got, w.Code, operation)
			}
		})
	}

	for _, pattern := range []string{
		"GET /chats/groups",
		"POST /chats/groups",
		"GET /chats/{chat_id}/messages",
		"GET /chats/{chat_id}/messages/search",
		"GET /chats/{chat_id}/attachments/{attachment_id}",
		"GET /chats/{chat_id}/attachments/{attachment_id}/thumbnail",
	} {
		t.Run(pattern, func(t *testing.T) {
			method, path, _ := strings.Cut(pattern, " ")
			req := httptest.NewRequest(method, target.Replace(path), nil)
			if _, got := routes.mux.Handler(req); got != pattern {
				t.Fatalf("%s %s matched %q, want %q", method, req.URL.Path, got, pattern)
			}
		})
	}
}

func TestPreviousGroupLinkRoutesConflict(t *testing.T) {
	// The overlap is decided before any UUID validation in the handler.
	// Keep the reported collisions as negative controls independent of the fix.
	for _, pattern := range []string{
		"GET /chats/groups/{chat_id}/link",
		"GET /chats/groups/{chat_id}/messages",
		"GET /chats/groups/{chat_id}/attachments/{attachment_id}",
	} {
		t.Run(pattern, func(t *testing.T) {
			routes := groupLinkContractRoutes(t)
			defer func() {
				got := fmt.Sprint(recover())
				if !strings.Contains(got, "conflicts with pattern") || !strings.Contains(got, "/attachments/") {
					t.Fatalf("old pattern accepted or unexpected registration failure: %s", got)
				}
			}()
			routes.mux.HandleFunc(pattern, func(http.ResponseWriter, *http.Request) {})
		})
	}
}

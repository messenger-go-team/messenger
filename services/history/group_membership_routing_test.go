package main

import (
	"io"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"github.com/messenger-go-team/messenger/services/history/internal/groups"
	"github.com/messenger-go-team/messenger/services/history/internal/later"
	"github.com/messenger-go-team/messenger/services/history/internal/push"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

func TestHistoryMembershipRoutesWithAttachments(t *testing.T) {
	verifier, err := jwtauth.New(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	routes := chatRoutes(&chats.Service{}, verifier, &reading.Service{}, &later.Service{})
	groupRoutes(routes, groups.Service{}, verifier)
	groupMembershipRoutes(routes, groups.MembershipService{}, verifier)
	pushRoutes(routes.handle, &push.Service{}, verifier, "")
	attachmentRoutes(routes.handle, nil, attachmentLimits{}, verifier)
	h := newServiceHandlerWithReadiness(&atomic.Bool{}, newLogger(io.Discard, "history", 0), routes, nil)
	for _, tc := range []struct {
		method, path, code string
		auth               bool
		status             int
	}{
		{"GET", "/chats/groups", "unauthorized", false, 401},
		{"POST", "/chats/groups", "unauthorized", false, 401},
		{"GET", "/chats/groups/" + userA + "/members", "unauthorized", false, 401},
		{"POST", "/chats/groups/" + userA + "/members", "unauthorized", false, 401},
		{"DELETE", "/chats/groups/" + userA + "/members/" + userB, "unauthorized", false, 401},
		{"GET", "/chats/groups/attachments/members", "invalid_group_id", true, 422},
		{"GET", "/chats/" + userA + "/attachments/" + userB, "unauthorized", false, 401},
		{"GET", "/chats/" + userA + "/attachments/" + userB + "/thumbnail", "unauthorized", false, 401},
		{"GET", "/attachments/limits", "", true, 200},
	} {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			r := httptest.NewRequest(tc.method, tc.path, nil)
			if tc.auth {
				r.Header.Set("Authorization", "Bearer "+historyJWT(t, userA))
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != tc.status || (tc.code != "" && !strings.Contains(w.Body.String(), tc.code)) {
				t.Fatalf("got %d %s, expected %d %s", w.Code, w.Body, tc.status, tc.code)
			}
		})
	}
}

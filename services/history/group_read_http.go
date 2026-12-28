package main

import (
	"context"
	"net/http"
	"net/url"

	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
)

type groupReadRepository interface {
	GroupHistory(context.Context, string, string, []byte, reading.Query) (reading.Page, error)
	GroupSearch(context.Context, string, string, reading.SearchQuery) (reading.SearchPage, error)
}

func groupReadRoutes(routes *historyHTTPRoutes, repo groupReadRepository, verifier *jwtauth.Verifier) {
	const prefix = "GET /groups/{chat_id}/messages"
	handle := groupLinkHandler(routes, verifier, writeGroupReadValidation)
	handle(prefix, true, func(ctx context.Context, w http.ResponseWriter, r *http.Request, user, chat string) {
		q, err := readGroupPageQuery(r.URL.RawQuery)
		if err != nil {
			writeGroupReadValidation(w)
			return
		}
		// Missing, malformed and repeated tokens are indistinguishable to a
		// nonmember. An active participant's access never depends on the header.
		token, ok := groupLinkToken(r)
		if !ok {
			token = nil
		}
		page, err := repo.GroupHistory(ctx, chat, user, token, q)
		if err != nil {
			writeLinkError(w, r, err)
			return
		}
		writeChatJSON(w, http.StatusOK, page)
	})
	handle(prefix+"/search", true, func(ctx context.Context, w http.ResponseWriter, r *http.Request, user, chat string) {
		q, err := readSearchQuery(r.URL.RawQuery)
		if err != nil || q.Validate() != nil {
			writeGroupReadValidation(w)
			return
		}
		page, err := repo.GroupSearch(ctx, chat, user, q)
		if err != nil {
			writeLinkError(w, r, err)
			return
		}
		writeChatJSON(w, http.StatusOK, page)
	})
}

// Keep the old personal endpoint's handling of unknown fields intact.
func readGroupPageQuery(raw string) (reading.Query, error) {
	values, err := url.ParseQuery(raw)
	if err != nil {
		return reading.Query{}, chats.ErrInvalid
	}
	for name := range values {
		switch name {
		case "before_seq", "after_seq", "limit":
		default:
			return reading.Query{}, chats.ErrInvalid
		}
	}
	return readPageQuery(raw)
}

func writeGroupReadValidation(w http.ResponseWriter) {
	writeGroupError(w, http.StatusUnprocessableEntity, "invalid_pagination", "Некорректные параметры запроса.")
}

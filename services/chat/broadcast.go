package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/pkg/jwtauth"
)

// broadcastChat is called by server-side event handlers with the verified JWT identity.
// History checks that identity's membership and returns the current recipients.
func (ws *wsEndpoint) broadcastChat(ctx context.Context, requester jwtauth.Identity, chatID string, event []byte) error {
	started := time.Now()
	fanoutCtx, cancel := context.WithTimeout(ctx, ws.historyTimeout)
	defer cancel()
	members, err := ws.chatMembers(fanoutCtx, chatID, requester.UserID)
	result := "history_error"
	if err == nil {
		err = ws.broker.Publish(fanoutCtx, members, event)
		switch {
		case err == nil:
			result = "accepted"
		case errors.Is(err, errRedisPublicationQueueFull):
			result = "broker_queue_full"
		default:
			result = "broker_error"
		}
	}
	ws.hub.metrics.fanoutDuration.WithLabelValues(result).Observe(time.Since(started).Seconds())
	return err
}

func (ws *wsEndpoint) chatMembers(ctx context.Context, chatID, requesterID string) ([]string, error) {
	members, err := ws.history.GetChatMembers(ctx, &historyv1.GetChatMembersRequest{
		ChatId: strings.ToLower(chatID), RequesterId: requesterID,
	})
	if err != nil {
		return nil, fmt.Errorf("get chat members: %w", err)
	}
	return members.GetUserIds(), nil
}

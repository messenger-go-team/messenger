package authclient

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
)

func (c *Client) PushSessionActive(ctx context.Context, user, sid string) (bool, error) {
	payload, err := json.Marshal(map[string]string{"user_id": user, "session_id": sid})
	if err != nil {
		return false, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.base+"/internal/push-session", bytes.NewReader(payload))
	if err != nil {
		return false, err
	}
	req.Header.Set("Authorization", "Bearer "+c.secret)
	req.Header.Set("Content-Type", "application/json")
	res, err := c.http.Do(req)
	if err != nil {
		return false, errors.New("session service unavailable")
	}
	defer func() { _ = res.Body.Close() }()
	switch res.StatusCode {
	case http.StatusNoContent:
		return true, nil
	case http.StatusGone:
		return false, nil
	default:
		return false, errors.New("unknown session state")
	}
}

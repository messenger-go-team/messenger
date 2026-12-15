// Package push implements opt-in, private Web Push delivery for History.
package push

import (
	"context"
	"crypto/ecdh"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
)

type Config struct {
	PublicKey           string
	privateKey, subject string
}

func Configure(private, subject string) (Config, error) {
	if private == "" && subject == "" {
		return Config{}, nil
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(private)
	if err != nil {
		return Config{}, errors.New("invalid HISTORY_WEBPUSH_PRIVATE_KEY")
	}
	key, err := ecdh.P256().NewPrivateKey(b)
	if err != nil {
		return Config{}, errors.New("invalid HISTORY_WEBPUSH_PRIVATE_KEY")
	}
	u, err := url.Parse(subject)
	if err != nil || !strings.HasPrefix(subject, "https://") || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return Config{}, errors.New("HISTORY_WEBPUSH_SUBJECT must be a public HTTPS contact URL")
	}
	return Config{base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes()), private, subject}, nil
}

type Subscription = webpush.Subscription
type Event struct {
	Type    string `json:"type"`
	User    string `json:"user_id"`
	ID      string `json:"event_id"`
	Chat    string `json:"chat_id"`
	Message string `json:"message_id"`
}

var trustedHost = regexp.MustCompile(`^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|([a-z0-9-]+\.)+push\.apple\.com|([a-z0-9-]+\.)+notify\.windows\.com)$`)

func ValidEndpoint(endpoint string) bool {
	if len(endpoint) > 2048 || strings.ContainsAny(endpoint, "#\\ \t\r\n") {
		return false
	}
	u, err := url.Parse(endpoint)
	return err == nil && u.Scheme == "https" && u.User == nil && trustedHost.MatchString(u.Host) && len(u.Path) > 1
}
func Valid(s Subscription) bool {
	if !ValidEndpoint(s.Endpoint) {
		return false
	}
	auth, err := base64.RawURLEncoding.Strict().DecodeString(s.Keys.Auth)
	if err != nil || len(auth) != 16 {
		return false
	}
	public, err := base64.RawURLEncoding.Strict().DecodeString(s.Keys.P256dh)
	if err != nil {
		return false
	}
	_, err = ecdh.P256().NewPublicKey(public)
	return err == nil
}

type Provider struct {
	config Config
	client webpush.HTTPClient
}

func NewProvider(c Config) *Provider {
	// No environment proxies, system-wide transport hooks or redirects.
	return &Provider{c, &http.Client{
		Timeout: 6 * time.Second,
		Transport: &http.Transport{DialContext: (&net.Dialer{Timeout: 3 * time.Second}).DialContext,
			TLSHandshakeTimeout: 3 * time.Second, MaxIdleConns: 8, IdleConnTimeout: 60 * time.Second, ForceAttemptHTTP2: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

func (p *Provider) Send(ctx context.Context, s Subscription, event Event, ttl int) (int, error) {
	if !Valid(s) {
		return http.StatusGone, nil
	}
	data, err := json.Marshal(event)
	if err != nil {
		return 0, err
	}
	resp, err := webpush.SendNotificationWithContext(ctx, data, &s, &webpush.Options{
		HTTPClient: p.client, TTL: ttl, Subscriber: p.config.subject,
		VAPIDPublicKey: p.config.PublicKey, VAPIDPrivateKey: p.config.privateKey,
		Topic: strings.ReplaceAll(event.ID, "-", ""),
	})
	if err != nil {
		return 0, errors.New("push provider unavailable")
	}
	_ = resp.Body.Close()
	return resp.StatusCode, nil
}

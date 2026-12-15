package push

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"io"
	"net/http"
	"strings"
	"testing"
)

type capture struct{ r *http.Request }

func (c *capture) Do(r *http.Request) (*http.Response, error) {
	c.r = r
	return &http.Response{StatusCode: 201, Body: http.NoBody}, nil
}

func TestWebPushProvider(t *testing.T) {
	for _, e := range []string{"http://fcm.googleapis.com/x", "https://127.0.0.1/x", "https://example.com/x", "https://fakepush.apple.com/x", "https://fcm.googleapis.com@localhost/x", "https://push.apple.com.local/x", "https://web.push.apple.com:443/x", "https://updates.push.services.mozilla.com/", "https://fcm.googleapis.com/send#fragment"} {
		if ValidEndpoint(e) {
			t.Fatalf("untrusted endpoint accepted: %s", e)
		}
	}
	for _, e := range []string{"https://fcm.googleapis.com/fcm/send/foo", "https://updates.push.services.mozilla.com/wpush/v2/a", "https://web.push.apple.com/q", "https://wns2.notify.windows.com/x"} {
		if !ValidEndpoint(e) {
			t.Fatal(e)
		}
	}
	c, err := Configure("", "")
	if err != nil || c.PublicKey != "" {
		t.Fatal("not disabled by default")
	}
	if _, err = Configure("bad", ""); err == nil {
		t.Fatal("missing validation")
	}
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	private := base64.RawURLEncoding.EncodeToString(k.Bytes())
	if _, err = Configure(private, "http://example.org"); err == nil {
		t.Fatal("non-HTTPS subject")
	}
	c, err = Configure(private, "https://example.org/contact")
	if err != nil {
		t.Fatal(err)
	}
	client := &capture{}
	p := NewProvider(c)
	providerHTTP := p.client.(*http.Client)
	if providerHTTP.Transport.(*http.Transport).Proxy != nil || providerHTTP.CheckRedirect(nil, nil) != http.ErrUseLastResponse {
		t.Fatal("unsafe redirects or proxies")
	}
	p.client = client
	sub := Subscription{Endpoint: "https://web.push.apple.com/test"}
	event := Event{Type: "message", ID: "2bcb0187-dd28-4989-b640-1d3dc159d000", User: "another-user", Chat: "private-chat", Message: "private-message"}
	if status, err := p.Send(t.Context(), sub, event, 60); err != nil || status != 410 || client.r != nil {
		t.Fatal("invalid subscription reached provider")
	}
	sub.Keys.Auth = base64.RawURLEncoding.EncodeToString(make([]byte, 16))
	sub.Keys.P256dh = c.PublicKey
	if status, err := p.Send(t.Context(), sub, event, 60); err != nil || status != 201 || client.r == nil {
		t.Fatal("signing or encryption failed", err)
	}
	r := client.r
	enc, err := io.ReadAll(r.Body)
	if err != nil || len(enc) == 0 || bytes.Contains(enc, []byte(event.Message)) || bytes.Contains(enc, []byte(event.User)) || r.Header.Get("Content-Encoding") != "aes128gcm" || !strings.HasPrefix(r.Header.Get("Authorization"), "vapid t=") || r.Header.Get("TTL") != "60" || len(r.Header.Get("Topic")) != 32 {
		t.Fatal("request did not meet Web Push contract")
	}
}

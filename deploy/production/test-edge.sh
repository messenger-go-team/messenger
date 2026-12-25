#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
image='nginx:alpine@sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae'
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/cert" "$work/acme/.well-known/acme-challenge" \
  "$work/acme/production-web/current/app" "$work/acme/production-web/app/assets"
printf 'acme-check' > "$work/acme/.well-known/acme-challenge/test-token"
printf 'app-check' > "$work/acme/production-web/current/app/index.html"
printf 'body {}' > "$work/acme/production-web/app/assets/test.css"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=tidingm.ru' \
  -addext 'subjectAltName=DNS:tidingm.ru,DNS:staging.tidingm.ru' \
  -keyout "$work/cert/privkey.pem" -out "$work/cert/fullchain.pem" >/dev/null 2>&1
cp "$root"/edge-{http,https,rate-zones}.conf "$work/"
cat > "$work/nginx.conf" <<'EOF'
events {}
http {
    map $http_upgrade $connection_upgrade { default upgrade; '' close; }
    include /test/edge-rate-zones.conf;
    include /test/edge-http.conf;
    include /test/edge-https.conf;
    # A second HTTPS vhost sharing the TLS port must not inherit HTTP/2.
    server {
        listen 443 ssl;
        listen [::]:443 ssl;
        server_name staging.tidingm.ru;
        ssl_certificate /etc/letsencrypt/live/tidingm.ru/fullchain.pem;
        ssl_certificate_key /etc/letsencrypt/live/tidingm.ru/privkey.pem;
        return 200 staging-check;
    }
    server {
        listen 127.0.0.1:18081;
        location = /ws {
            if ($http_upgrade != websocket) { return 426; }
            if ($http_connection != upgrade) { return 400; }
            if ($server_protocol != "HTTP/1.1") { return 400; }
            if ($http_sec_websocket_version != 13) { return 400; }
            if ($http_sec_websocket_key != "dGhlIHNhbXBsZSBub25jZQ==") { return 400; }
            add_header Upgrade websocket always;
            add_header Sec-WebSocket-Accept "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" always;
            return 101;
        }
        location / { return 200 $http_x_forwarded_proto; }
    }
}
EOF

for mode in maintenance route; do
  cp "$root/edge-$mode.conf" "$work/production-route.inc"
  expected_status=503
  expected_https_status=503
  if [ "$mode" = route ]; then
    cp "$root/edge-http-release.conf" "$work/edge-http.conf"
    expected_status=308
    expected_https_status=302
  fi
  docker run --rm --network none \
    --mount "type=bind,src=$work,dst=/test,readonly" \
    --mount "type=bind,src=$work/nginx.conf,dst=/etc/nginx/nginx.conf,readonly" \
    --mount "type=bind,src=$work/production-route.inc,dst=/etc/nginx/messenger-edge/production-route.inc,readonly" \
    --mount "type=bind,src=$work/cert,dst=/etc/letsencrypt/live/tidingm.ru,readonly" \
    --mount "type=bind,src=$work/acme,dst=/var/www/acme,readonly" \
    -e "EXPECTED_STATUS=$expected_status" \
    -e "EXPECTED_HTTPS_STATUS=$expected_https_status" \
    "$image" \
    sh -ec '
      nginx -t
      nginx
      trap "nginx -s quit" EXIT
      challenge=$(wget -qO- --header="Host: tidingm.ru" http://127.0.0.1/.well-known/acme-challenge/test-token)
      test "$challenge" = acme-check
      response=$(curl --noproxy "*" -sS --max-time 3 -D - -o /dev/null --resolve "tidingm.ru:80:127.0.0.1" "http://tidingm.ru/test?x=1")
      printf "%s\n" "$response" | grep -q "HTTP/1.1 $EXPECTED_STATUS"
      if printf "%s\n" "$response" | grep -iq "Strict-Transport-Security:"; then
        echo "HSTS must not be sent over plain HTTP" >&2
        exit 1
      fi
      if [ "$EXPECTED_STATUS" = 308 ]; then
        printf "%s\n" "$response" | grep -iq "Location: https://tidingm.ru/test?x=1"
      fi
      # Trust only the temporary certificate generated for this fixture.
      https_request() {
        curl --noproxy "*" -sS --max-time 3 --resolve "tidingm.ru:443:127.0.0.1" \
          --cacert /etc/letsencrypt/live/tidingm.ru/fullchain.pem "$@"
      }
      https_headers() {
        path=$1
        shift
        https_request "$@" -D - -o /dev/null "https://tidingm.ru$path"
      }
      staging_response=$(https_request --http2 --resolve "staging.tidingm.ru:443:127.0.0.1" \
        -D - -o /dev/null "https://staging.tidingm.ru/")
      printf "%s\n" "$staging_response" | grep -q "^HTTP/1.1 200"

      check_hsts() {
        actual=$(printf "%s\n" "$1" | tr -d "\r" | grep -i "^[[:space:]]*Strict-Transport-Security:" | sed "s/^[[:space:]]*[^:]*:[[:space:]]*//")
        if [ "$actual" != "max-age=300" ]; then
          printf "expected exactly one host-only HSTS policy; got: %s\n" "$actual" >&2
          exit 1
        fi
      }
      # --http2 can fall back to HTTP/1.1; the status line proves negotiation.
      for protocol in 1.1 2; do
        tls_response=$(https_headers / "--http$protocol")
        if ! printf "%s\n" "$tls_response" | grep -q "^HTTP/$protocol $EXPECTED_HTTPS_STATUS"; then
          printf "expected HTTP/%s status %s, got:\n%s\n" "$protocol" "$EXPECTED_HTTPS_STATUS" "$tls_response" >&2
          exit 1
        fi
        check_hsts "$tls_response"

        if [ "$EXPECTED_STATUS" = 308 ]; then
          app=$(https_headers /app/index.html "--http$protocol")
          printf "%s\n" "$app" | grep -q "^HTTP/$protocol 200"
          check_hsts "$app"
          printf "%s\n" "$app" | grep -iq "Cache-Control: no-cache"
          asset=$(https_headers /app/assets/test.css "--http$protocol")
          printf "%s\n" "$asset" | grep -q "^HTTP/$protocol 200"
          check_hsts "$asset"
          printf "%s\n" "$asset" | grep -iq "Cache-Control: public, max-age=31536000, immutable"
          missing_asset=$(https_headers /app/assets/missing.css "--http$protocol")
          printf "%s\n" "$missing_asset" | grep -q "^HTTP/$protocol 404"
          check_hsts "$missing_asset"
          for path in /me /me/avatar /chats/test/attachments; do
            scheme=$(https_request "--http$protocol" --fail "https://tidingm.ru$path")
            test "$scheme" = https
            scheme=$(https_request "--http$protocol" --fail -H "X-Forwarded-Proto: http" "https://tidingm.ru$path")
            if [ "$scheme" != https ]; then
              printf "expected overwritten X-Forwarded-Proto on %s; got: %s\n" "$path" "$scheme" >&2
              exit 1
            fi
          done
        fi
      done
      if [ "$EXPECTED_STATUS" = 308 ]; then
        # The local upstream answers 101 only if the HTTP/1.1 Upgrade reaches it.
        # A successful upgrade keeps the connection open. Curl stops it after
        # the fixture timeout, so accept only success or timeout with the full
        # valid 101 response, not an arbitrary curl failure.
        upgrade_rc=0
        upgrade=$(https_headers /ws --http1.1 -H "Connection: Upgrade" -H "Upgrade: websocket" \
          -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" 2>/dev/null) || upgrade_rc=$?
        if [ "$upgrade_rc" != 0 ] && [ "$upgrade_rc" != 28 ]; then
          printf "unexpected curl exit for WebSocket handshake: %s\n" "$upgrade_rc" >&2
          exit 1
        fi
        printf "%s\n" "$upgrade" | grep -q "^HTTP/1.1 101"
        printf "%s\n" "$upgrade" | grep -iq "^Upgrade: websocket"
        printf "%s\n" "$upgrade" | grep -iq "^Connection: upgrade"
        printf "%s\n" "$upgrade" | tr -d "\r" | grep -qFx "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        check_hsts "$upgrade"
        no_upgrade=$(https_headers /ws --http1.1)
        printf "%s\n" "$no_upgrade" | grep -q "^HTTP/1.1 426"
        printf "%s\n" "PASS: HTTP/1.1 WebSocket Upgrade (fixture upstream, no Chat auth)"
      fi
      printf "PASS: HTTP/ACME, HTTPS HTTP/1.1 + HTTP/2, HSTS and separate vhost (HTTP status %s)\n" "$EXPECTED_STATUS"
    '
done

bash "$root/test-chat-ingress.sh" "$image"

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
  -addext 'subjectAltName=DNS:tidingm.ru' \
  -keyout "$work/cert/privkey.pem" -out "$work/cert/fullchain.pem" >/dev/null 2>&1
cp "$root"/edge-{http,https,rate-zones}.conf "$work/"
cat > "$work/nginx.conf" <<'EOF'
events {}
http {
    map $http_upgrade $connection_upgrade { default upgrade; '' close; }
    include /test/edge-rate-zones.conf;
    include /test/edge-http.conf;
    include /test/edge-https.conf;
    server {
        listen 127.0.0.1:18081;
        return 200 $http_x_forwarded_proto;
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
        https_request -D - -o /dev/null "https://tidingm.ru$1"
      }
      tls_response=$(https_headers /)
      printf "%s\n" "$tls_response" | grep -q "HTTP/1.1 $EXPECTED_HTTPS_STATUS"

      check_hsts() {
        actual=$(printf "%s\n" "$1" | tr -d "\r" | grep -i "^[[:space:]]*Strict-Transport-Security:" | sed "s/^[[:space:]]*[^:]*:[[:space:]]*//")
        if [ "$actual" != "max-age=300" ]; then
          printf "expected exactly one host-only HSTS policy; got: %s\n" "$actual" >&2
          exit 1
        fi
      }
      check_hsts "$tls_response"

      if [ "$EXPECTED_STATUS" = 308 ]; then
        app=$(https_headers /app/index.html)
        printf "%s\n" "$app" | grep -q "HTTP/1.1 200"
        check_hsts "$app"
        printf "%s\n" "$app" | grep -iq "Cache-Control: no-cache"
        asset=$(https_headers /app/assets/test.css)
        printf "%s\n" "$asset" | grep -q "HTTP/1.1 200"
        check_hsts "$asset"
        printf "%s\n" "$asset" | grep -iq "Cache-Control: public, max-age=31536000, immutable"
        missing_asset=$(https_headers /app/assets/missing.css)
        printf "%s\n" "$missing_asset" | grep -q "HTTP/1.1 404"
        check_hsts "$missing_asset"
        for path in /me /me/avatar /chats/test/attachments; do
          scheme=$(https_request --fail "https://tidingm.ru$path")
          test "$scheme" = https
          scheme=$(https_request --fail -H "X-Forwarded-Proto: http" "https://tidingm.ru$path")
          if [ "$scheme" != https ]; then
            printf "expected overwritten X-Forwarded-Proto on %s; got: %s\n" "$path" "$scheme" >&2
            exit 1
          fi
        done
      fi
      printf "PASS: HTTP/ACME, HTTPS and HSTS (HTTP status %s)\n" "$EXPECTED_STATUS"
    '
done

bash "$root/test-chat-ingress.sh" "$image"

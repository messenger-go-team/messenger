#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
image='nginx:alpine@sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae'
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/cert" "$work/acme/.well-known/acme-challenge"
printf 'acme-check' > "$work/acme/.well-known/acme-challenge/test-token"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=tidingm.ru' \
  -keyout "$work/cert/privkey.pem" -out "$work/cert/fullchain.pem" >/dev/null 2>&1
cp "$root"/edge-{http,https,rate-zones}.conf "$work/"
cat > "$work/nginx.conf" <<'EOF'
events {}
http {
    map $http_upgrade $connection_upgrade { default upgrade; '' close; }
    include /test/edge-rate-zones.conf;
    include /test/edge-http.conf;
    include /test/edge-https.conf;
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
      response=$(wget -T 3 -S -O /dev/null --header="Host: tidingm.ru" "http://127.0.0.1/test?x=1" 2>&1 || true)
      printf "%s\n" "$response" | grep -q "HTTP/1.1 $EXPECTED_STATUS"
      if [ "$EXPECTED_STATUS" = 308 ]; then
        printf "%s\n" "$response" | grep -iq "Location: https://tidingm.ru/test?x=1"
      fi
      # The certificate is temporary and self-signed; verify TLS termination
      # and the response while deliberately skipping CA verification here.
      tls_response=$(wget --no-check-certificate -T 3 -S -O /dev/null --header="Host: tidingm.ru" https://127.0.0.1/ 2>&1 || true)
      printf "%s\n" "$tls_response" | grep -q "HTTP/1.1 $EXPECTED_HTTPS_STATUS"
    '
done

bash "$root/test-chat-ingress.sh" "$image"

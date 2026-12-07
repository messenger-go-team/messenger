#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/cert"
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
  docker run --rm --network none \
    --mount "type=bind,src=$work,dst=/test,readonly" \
    --mount "type=bind,src=$work/nginx.conf,dst=/etc/nginx/nginx.conf,readonly" \
    --mount "type=bind,src=$work/production-route.inc,dst=/etc/nginx/messenger-edge/production-route.inc,readonly" \
    --mount "type=bind,src=$work/cert,dst=/etc/letsencrypt/live/tidingm.ru,readonly" \
    nginx:alpine nginx -t
done

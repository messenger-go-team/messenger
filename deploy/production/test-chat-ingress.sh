#!/usr/bin/env bash
# Exercise the exact production Nginx config against disposable Docker DNS peers.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
snippets=$(cd "$root/../nginx/snippets" && pwd)
image=${1:?pass the pinned production nginx image}
run_id=prod-chat-test-$(openssl rand -hex 6)
work=$(mktemp -d)
chmod a+rx "$work"
cleanup() {
  docker rm -f "$run_id-ingress" "$run_id-a" "$run_id-b" "$run_id-c" >/dev/null 2>&1 || true
  docker network rm "$run_id" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
cat > "$work/backend.conf" <<'EOF'
events {}
http {
    server {
        listen 8080;
        location = /ws {
            if (-f /check/not-ready-$hostname) { return 503; }
            return 200 $hostname;
        }
    }
}
EOF

docker network create "$run_id" >/dev/null
backend() {
  local name=$1
  shift
  docker run -d --name "$run_id-$name" --hostname "$name" --network "$run_id" \
    --network-alias chat "$@" \
    --mount "type=bind,src=$work/backend.conf,dst=/etc/nginx/nginx.conf,readonly" \
    --mount "type=bind,src=$work,dst=/check,readonly" \
    "$image" >/dev/null
}
backend a
backend b --network-alias auth --network-alias history
docker run -d --name "$run_id-ingress" --network "$run_id" \
  --mount "type=bind,src=$root/nginx.conf,dst=/etc/nginx/nginx.conf,readonly" \
  --mount "type=bind,src=$snippets,dst=/etc/nginx/messenger/snippets,readonly" \
  "$image" >/dev/null

expect_peers() {
  local expected=$1 actual attempt
  for attempt in {1..18}; do
    actual=$(docker exec "$run_id-ingress" sh -ec '
      for i in 1 2 3 4 5 6; do
        peer=$(wget -qO- -T 2 http://127.0.0.1:8080/ws)
        printf "%s\n" "$peer"
      done
    ' 2>/dev/null | sort -u | paste -sd, -) || actual=
    if [[ $actual == "$expected" ]]; then return 0; fi
    sleep 1
  done
  printf 'expected upstreams %s, observed %s\n' "$expected" "$actual" >&2
  docker logs "$run_id-ingress" >&2 || true
  return 1
}

expect_peers a,b
docker exec "$run_id-ingress" nginx -t
touch "$work/not-ready-a"
expect_peers b
logs=$(docker logs "$run_id-ingress" 2>&1)
if ! grep -Fq 'status=200 upstream_status="503, 200"' <<< "$logs"; then
  printf '%s\n' 'No retry from the running unready Chat peer was observed' >&2
  exit 1
fi
printf '%s\n' 'PASS: Nginx retries a running unready Chat peer and logs both upstream statuses'
touch "$work/not-ready-b"
docker exec "$run_id-ingress" sh -ec '
  for attempt in 1 2 3; do
    response=$(wget -S -O /dev/null -T 2 http://127.0.0.1:8080/ws 2>&1 || true)
    if ! printf "%s\n" "$response" | grep -q "HTTP/1.1 503 "; then
      printf "expected 503 from two unready Chat peers, got %s\n" "$response" >&2
      exit 1
    fi
  done
'
logs=$(docker logs "$run_id-ingress" 2>&1)
if ! grep -Fq 'status=503 upstream_status="503, 503"' <<< "$logs"; then
  printf '%s\n' 'Nginx did not retry 503 on both Chat peers' >&2
  exit 1
fi
rm "$work/not-ready-b"
recovered=$(docker exec "$run_id-ingress" wget -qO- -T 2 http://127.0.0.1:8080/ws)
if [[ $recovered != b ]]; then
  printf 'expected the recovered Chat peer b immediately, observed %s\n' "$recovered" >&2
  exit 1
fi
printf '%s\n' 'PASS: successive requests receive 503 and retry the recovered Chat peer immediately'

docker rm -f "$run_id-a" >/dev/null
expect_peers b
backend c
expect_peers b,c
printf '%s\n' 'PASS: production ingress serves both Chat peers and discovers removal and replacement without reload'

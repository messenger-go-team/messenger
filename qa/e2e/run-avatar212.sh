#!/usr/bin/env bash
set -Eeuo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
e2e="$root/qa/e2e"
if [[ ! -x "$e2e/node_modules/.bin/playwright" ]]; then
    echo 'Install the locked qa/e2e dependencies and Chromium before running #212.' >&2
    exit 1
fi

scratch=$(mktemp -d "${TMPDIR:-/tmp}/messenger-avatar212-XXXXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
suffix=${scratch##*-}
project="avatar212-${suffix,,}"
compose=(docker compose --env-file /dev/null --project-name "$project" --file "$e2e/compose.yaml")
started=false

cleanup() {
    local status=$?
    trap - EXIT
    if "$started"; then
        "${compose[@]}" down --volumes --remove-orphans || status=1
    fi
    rm -f -- "$scratch/"*.png "$scratch/"*.jpg "$scratch/"*.gif "$scratch/SHA256SUMS"
    rmdir -- "$scratch" || true
    exit "$status"
}
trap cleanup EXIT

cd -- "$root"
go run docs/qa/fixtures/t212/generate.go "$scratch"
(cd -- "$scratch" && sha256sum -c SHA256SUMS)

started=true
"${compose[@]}" up -d --build --wait --wait-timeout 120
address=$("${compose[@]}" port gateway 8080)
if [[ ! $address =~ ^127\.0\.0\.1:[1-9][0-9]{0,4}$ ]]; then
    echo 'The #212 gateway must publish only on IPv4 loopback.' >&2
    exit 1
fi

export E2E_BASE_URL="http://$address"
export E2E_AVATAR_FIXTURES="$scratch"
export E2E_RUN="$project"
printf 'Local JUnit: %s/test-results/%s.xml\n' "$e2e" "$E2E_RUN"
cd -- "$e2e"
npx --no-install playwright test --config avatar212.local.config.ts
test -s "test-results/$E2E_RUN.xml"

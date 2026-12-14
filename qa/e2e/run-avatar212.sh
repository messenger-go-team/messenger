#!/usr/bin/env bash
set -Eeuo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
e2e="$root/qa/e2e"
if [[ ! -x "$e2e/node_modules/.bin/playwright" ]]; then
    echo 'Install the locked qa/e2e dependencies and Chromium before running #212.' >&2
    exit 1
fi
if ! command -v timeout >/dev/null; then
    echo 'The #212 runner requires GNU timeout (coreutils).' >&2
    exit 1
fi
build_budget=${E2E_AVATAR_BUILD_TIMEOUT_SECONDS:-600}
if [[ ! $build_budget =~ ^[1-9][0-9]{0,2}$ ]] || (( build_budget > 900 )); then
    echo 'E2E_AVATAR_BUILD_TIMEOUT_SECONDS must be an integer from 1 to 900.' >&2
    exit 64
fi

scratch=$(mktemp -d "${TMPDIR:-/tmp}/messenger-avatar212-XXXXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
suffix=${scratch##*-}
project="avatar212-${suffix,,}"
compose=(docker compose --env-file /dev/null --project-name "$project" --file "$e2e/compose.yaml")
started=false
active_pid=

run_stage() {
    local label=$1 seconds=$2 status=0
    shift 2
    # Waiting on a background timeout lets Bash process INT/TERM immediately.
    timeout --kill-after=10s "${seconds}s" "$@" &
    active_pid=$!
    wait "$active_pid" || status=$?
    active_pid=
    case $status in
        0) ;;
        124|137) printf '%s timed out after %s seconds (exit %s).\n' "$label" "$seconds" "$status" >&2 ;;
        *) printf '%s failed (exit %s).\n' "$label" "$status" >&2 ;;
    esac
    return "$status"
}

cleanup() {
    local status=$?
    trap - EXIT
    trap '' HUP INT TERM
    if [[ -n $active_pid ]]; then
        kill -TERM "$active_pid" 2>/dev/null || true
        wait "$active_pid" 2>/dev/null || true
    fi
    if "$started" && ! timeout --kill-after=5s 45s "${compose[@]}" down --volumes --remove-orphans; then
        printf 'Could not clean up the isolated Compose project %s.\n' "$project" >&2
        if (( status == 0 )); then status=1; fi
    fi
    rm -f -- "$scratch/"*.png "$scratch/"*.jpg "$scratch/"*.gif "$scratch/SHA256SUMS"
    rmdir -- "$scratch" || true
    exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

cd -- "$root"
run_stage 'Avatar fixture generation' 120 go run docs/qa/fixtures/t212/generate.go "$scratch"
(cd -- "$scratch" && sha256sum -c SHA256SUMS)

started=true
run_stage 'Local Compose build' "$build_budget" "${compose[@]}" build
run_stage 'Local Compose startup' 150 "${compose[@]}" up -d --no-build --wait --wait-timeout 120
if ! address=$(timeout --kill-after=5s 15s "${compose[@]}" port gateway 8080); then
    echo 'Could not read the loopback gateway port for #212.' >&2
    exit 1
fi
if [[ ! $address =~ ^127\.0\.0\.1:[1-9][0-9]{0,4}$ ]]; then
    echo 'The #212 gateway must publish only on IPv4 loopback.' >&2
    exit 1
fi

export E2E_BASE_URL="http://$address"
export E2E_AVATAR_FIXTURES="$scratch"
export E2E_RUN="$project"
printf 'Local JUnit: %s/test-results/%s.xml\n' "$e2e" "$E2E_RUN"
cd -- "$e2e"
run_stage 'Avatar Playwright suite' 180 npx --no-install playwright test --config avatar212.local.config.ts
test -s "test-results/$E2E_RUN.xml"

#!/usr/bin/env bash
set -Eeuo pipefail

here=$(cd -- "$(dirname -- "$0")" && pwd -P)
: "${QA_ENV_FILE:?set the disposable stack env file}"
: "${QA_COMPOSE_PROJECT:?set the disposable stack project}"
[[ $QA_COMPOSE_PROJECT =~ ^messenger-qa-staging-[a-z0-9]+$ ]] || {
    echo 'Faults readiness test requires a dedicated disposable QA project' >&2
    exit 1
}
grep -Eq '^QA_ORIGIN=https?://127\.0\.0\.1:[0-9]+$' "$QA_ENV_FILE" || {
    echo 'Faults readiness test requires a loopback QA origin' >&2
    exit 1
}

compose() {
    docker compose --env-file "$QA_ENV_FILE" --project-name "$QA_COMPOSE_PROJECT" --file "$here/compose.yaml" "$@"
}

[[ -n $(compose ps --status running -q faults) ]] || {
    echo 'Start the disposable QA stack before testing faults readiness' >&2
    exit 1
}
trap 'compose start faults' EXIT
compose stop faults
if output=$(bash "$here/qa.sh" restart-chat 2>&1); then
    printf 'restart-chat succeeded while faults was stopped\n%s\n' "$output" >&2
    exit 1
fi
printf '%s\n' "$output"
if grep -Eq '^READY( |$)' <<<"$output"; then
    echo 'restart-chat printed READY while faults was stopped' >&2
    exit 1
fi
grep -qx 'QA-staging: faults is not running' <<<"$output"
compose start faults
trap - EXIT

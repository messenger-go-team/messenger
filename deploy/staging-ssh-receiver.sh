#!/usr/bin/env bash
# Install as a root-owned forced command for the unprivileged staging account.
set -Eeuo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
repo=messenger-go-team/messenger

die() { printf 'staging receiver: %s\n' "$*" >&2; exit 1; }
[[ $(id -un) == messenger-stage && $EUID != 0 ]] || die 'expected unprivileged messenger-stage account'
unset DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH
export XDG_RUNTIME_DIR=/run/user/$EUID
export DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock
[[ -S $XDG_RUNTIME_DIR/docker.sock ]] || die 'rootless Docker socket is unavailable'
docker info --format '{{range .SecurityOptions}}{{println .}}{{end}}' | grep -Fx 'name=rootless' >/dev/null \
    || die 'Docker daemon must be rootless'

[[ $(docker version --format '{{.Server.Os}}/{{.Server.Arch}}') == linux/amd64 ]] ||
    die 'expected a linux/amd64 Docker daemon'

command=${SSH_ORIGINAL_COMMAND:-}
if [[ $command == probe ]]; then
    printf 'staging receiver ready (rootless, deploy-bundle)\n'
    exit 0
fi
[[ $command =~ ^deploy-bundle\ ([a-f0-9]{40})$ ]] || die 'expected deploy-bundle followed by the full SHA'
sha=${BASH_REMATCH[1]}
root="$HOME/messenger36-stage"

github() {
    curl -fsS --proto '=https' --max-time 20 --retry 2 -H 'Cache-Control: no-cache' \
        "https://api.github.com/repos/$repo/$1"
}

verify_release() {
    local current ci line result ci_id ci_attempt
    current=$(github git/ref/heads/main | python3 -c 'import json,sys; print(json.load(sys.stdin)["object"]["sha"])') \
        || die 'cannot verify main on GitHub'
    [[ $current =~ ^[a-f0-9]{40}$ ]] || die 'GitHub returned an invalid main SHA'
    if [[ $current != "$sha" ]]; then
        printf 'STAGING_RESULT skipped %s\n' "$sha"
        exit 0
    fi
    for ci in ci.yml frontend-ci.yml; do
        line=$(github "actions/workflows/$ci/runs?branch=main&event=push&head_sha=$sha&per_page=1" |
            python3 -c 'import json,sys
runs = json.load(sys.stdin)["workflow_runs"]
r = runs[0] if runs else {}
valid = (r.get("head_sha") == sys.argv[1] and r.get("event") == "push"
         and r.get("head_branch") == "main" and r.get("status") == "completed")
print(r.get("conclusion") if valid else "not_verified", r.get("id", ""), r.get("run_attempt", ""))' "$sha") \
            || die "cannot verify $ci for $sha"
        read -r result ci_id ci_attempt <<< "$line"
        [[ $result == success ]] || die "$ci is not successful for $sha ($result)"
        [[ $ci_id =~ ^[0-9]+$ && $ci_attempt =~ ^[0-9]+$ ]] || die "invalid run metadata for $ci"
        case "$ci" in
            ci.yml) go_run=$ci_id; go_attempt=$ci_attempt ;;
            frontend-ci.yml) frontend_run=$ci_id; frontend_attempt=$ci_attempt ;;
        esac
    done
}

receive_artifact() {
    local run=$1 name=$2 target=$3 limit=$4 metadata digest bytes
    metadata=$(github "actions/runs/$run/artifacts?name=$name" |
        python3 -c 'import json,sys
items = [a for a in json.load(sys.stdin)["artifacts"] if a["name"] == sys.argv[1] and a["expired"] is False]
if len(items) != 1:
    sys.exit("expected one current CI artifact")
print(items[0]["digest"], items[0]["size_in_bytes"])' "$name") || die "cannot verify artifact metadata: $name"
    read -r digest bytes <<< "$metadata"
    [[ $digest =~ ^sha256:[0-9a-f]{64}$ && $bytes =~ ^[1-9][0-9]{0,8}$ ]] || die "invalid artifact metadata: $name"
    (( bytes <= limit )) || die "archive exceeds size limit: $name"
    head -c "$bytes" > "$target"
    [[ $(wc -c < "$target") -eq $bytes ]] || die "archive size mismatch: $name"
    printf '%s  %s\n' "${digest#sha256:}" "$target" | sha256sum --status -c - || die "archive digest mismatch: $name"
    printf '%s\n' "${digest#sha256:}" > "${target%.zip}.digest"
    printf 'staging receiver: verified %s (%s)\n' "$name" "$digest"
}

receive_bundle() {
    # The two pinned artifact sizes frame SSH stdin. There is no caller-supplied length.
    receive_artifact "$go_run" "staging-backend-$sha-attempt-$go_attempt" "$release/backend.zip" "$((64 * 1024 * 1024))"
    receive_artifact "$frontend_run" "web-dist-$sha-attempt-$frontend_attempt" "$release/web.zip" "$((64 * 1024 * 1024))"
    [[ $(head -c 1 | wc -c) -eq 0 ]] || die 'unexpected bytes after release bundle'
}

prepare_backend() {
    local images service digest ref metadata i
    local -a refs=() services=()
    images=$(python3 "$release/deploy/staging-backend.py" unpack "$sha" "$release" "$release/backend.zip") ||
        die 'invalid staging backend bundle'
    while read -r service digest; do
        ref="ghcr.io/$repo-$service@$digest"
        timeout --kill-after=10s 180s docker pull --platform linux/amd64 "$ref" || die "cannot pull $ref"
        metadata=$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$ref")
        [[ $metadata == "linux/amd64 $sha" ]] || die "image platform or revision mismatch: $ref"
        refs+=("$ref")
        services+=("$service")
    done <<< "$images"

    # Only expose the local SHA tags once every pinned image has been verified.
    for i in "${!refs[@]}"; do
        docker image tag "${refs[i]}" "messenger36-stage-${services[i]}:$sha"
    done
}

install -d -m 0700 "$root/releases"
exec 9>"$root/releases/.receiver.lock"
flock -w 1200 9 || die 'timed out waiting for another deployment'
verify_release
selected_runs="$go_run/$go_attempt $frontend_run/$frontend_attempt"

release=$(mktemp -d "$root/releases/$sha.XXXXXX")
keep_release=false
cleanup() {
    if [[ $keep_release == true ]]; then
        rm -f "$release/backend.zip" "$release/web.zip"
    else
        rm -rf -- "$release"
    fi
}
trap cleanup EXIT
receive_bundle

curl -fsSL --proto '=https' --proto-redir '=https' --max-time 120 --retry 2 \
    "https://codeload.github.com/$repo/tar.gz/$sha" -o "$release/source.tar.gz"
tar -xzf "$release/source.tar.gz" -C "$release" --strip-components=1
rm "$release/source.tar.gz"
printf '%s\n' "$sha" > "$release/REVISION"
prepare_backend

verify_release
if [[ $selected_runs != "$go_run/$go_attempt $frontend_run/$frontend_attempt" ]]; then
    die 'CI runs changed while preparing the release'
fi
# Keep the probe and source for an operator rollback, including after a failed switch.
keep_release=true
env -i PATH="$PATH" HOME="$HOME" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" DOCKER_HOST="$DOCKER_HOST" \
    bash "$release/deploy/staging-release.sh" deploy "$sha" "$release"

#!/usr/bin/env bash
# Install as a root-owned forced command for the unprivileged staging account.
# Actions sources the same selectors the installed receiver uses.
# The caller supplies github() with the appropriate API credentials.
staging_ci_run() {
    local workflow=$1 sha=$2 repo=$3
    github "actions/workflows/$workflow/runs?branch=main&head_sha=$sha&per_page=100" |
        python3 -c 'import json,sys
sha, repo = sys.argv[1:]
runs = [r for r in json.load(sys.stdin)["workflow_runs"]
        if r["head_sha"] == sha and r["head_branch"] == "main"
        and r["event"] in ("push", "workflow_dispatch")
        and (r.get("head_repository") or {}).get("full_name") == repo]
if not runs:
    print("missing 0 0")
else:
    run = max(runs, key=lambda r: (r["created_at"], r["id"]))
    result = run["conclusion"] if run["status"] == "completed" else "pending"
    print(result, run["id"], run["run_attempt"])' "$sha" "$repo"
}

staging_ci_runs() {
    local sha=$1 repo=$2 ci line result id attempt
    local -a runs=()
    for ci in ci.yml frontend-ci.yml; do
        line=$(staging_ci_run "$ci" "$sha" "$repo") || return 1
        read -r result id attempt <<< "$line"
        if [[ $result != success ]]; then
            printf 'Skipping %s: %s is %s\n' "$sha" "$ci" "$result" >&2
            return 2
        fi
        [[ $id =~ ^[1-9][0-9]*$ && $attempt =~ ^[1-9][0-9]*$ ]] || return 1
        runs+=("$id" "$attempt")
    done
    printf '%s %s %s %s\n' "${runs[@]}"
}

staging_backend_attempt() {
    local run=$1 final_attempt=$2 sha=$3 page=1 line count attempt success started
    local newest=0 published=false newest_started=''
    # Partial reruns copy successful jobs with a new run_attempt but preserve
    # their execution timestamps. Use the first attempt of the latest execution.
    while true; do
        line=$(github "actions/runs/$run/jobs?filter=all&per_page=100&page=$page" |
            python3 -c 'import json,sys
run, sha = sys.argv[1:]
jobs = json.load(sys.stdin)["jobs"]
publishers = [j for j in jobs if j["name"] == "Publish staging backend bundle"]
if any(str(j["run_id"]) != run or j["head_sha"] != sha for j in publishers):
    sys.exit("backend publisher does not match the verified run")
if any(not j.get("started_at") for j in publishers):
    sys.exit("backend publisher has no execution timestamp")
job = None
if publishers:
    latest = max(j["started_at"] for j in publishers)
    job = min((j for j in publishers if j["started_at"] == latest),
              key=lambda j: j["run_attempt"])
if job is None:
    print(len(jobs), 0, "false", "-")
else:
    succeeded = job["status"] == "completed" and job["conclusion"] == "success"
    print(len(jobs), job["run_attempt"], str(succeeded).lower(), job["started_at"])' "$run" "$sha") || return 1
        read -r count attempt success started <<< "$line"
        [[ $count =~ ^[0-9]+$ && $attempt =~ ^[0-9]+$ ]] || return 1
        (( attempt <= final_attempt )) || return 1
        if (( attempt > 0 )) && { [[ -z $newest_started || $started > $newest_started ]] ||
            { [[ $started == "$newest_started" ]] && (( attempt < newest )); }; }; then
            newest=$attempt
            published=$success
            newest_started=$started
        fi
        (( count < 100 )) && break
        (( page += 1 ))
    done
    [[ $published == true ]] || return 1
    printf 'Backend publication: run %s, execution %s, artifact attempt %s (CI attempt %s)\n' \
        "$run" "$newest_started" "$newest" "$final_attempt" >&2
    printf '%s\n' "$newest"
}

staging_artifact_metadata() {
    local run=$1 name=$2
    github "actions/runs/$run/artifacts?name=$name" |
        python3 -c 'import json,re,sys
items = [a for a in json.load(sys.stdin)["artifacts"] if a["name"] == sys.argv[1] and a["expired"] is False]
if len(items) != 1:
    sys.exit("expected one current CI artifact")
item = items[0]
artifact_id, digest, size = item["id"], item["digest"], item["size_in_bytes"]
if type(artifact_id) is not int or artifact_id <= 0 or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest or ""):
    sys.exit("invalid artifact identity")
if type(size) is not int or not 0 < size <= 64 * 1024 * 1024:
    sys.exit("invalid artifact size")
print(artifact_id, digest, size)' "$name"
}

die() { printf 'staging receiver: %s\n' "$*" >&2; exit 1; }

verify_release() {
    local current
    current=$(github git/ref/heads/main | python3 -c 'import json,sys; print(json.load(sys.stdin)["object"]["sha"])') \
        || die 'cannot verify main on GitHub'
    [[ $current =~ ^[a-f0-9]{40}$ ]] || die 'GitHub returned an invalid main SHA'
    if [[ $current != "$sha" ]]; then
        printf 'STAGING_RESULT skipped %s\n' "$sha"
        exit 0
    fi
    ci_runs=$(staging_ci_runs "$sha" "$repo") || die "CI is not verified for $sha"
    read -r go_run go_attempt frontend_run frontend_attempt <<< "$ci_runs"
}

receive_artifact() {
    local run=$1 name=$2 target=$3 metadata id digest bytes
    metadata=$(staging_artifact_metadata "$run" "$name") || die "cannot verify artifact metadata: $name"
    read -r id digest bytes <<< "$metadata"
    head -c "$bytes" > "$target"
    [[ $(wc -c < "$target") -eq $bytes ]] || die "archive size mismatch: $name"
    printf '%s  %s\n' "${digest#sha256:}" "$target" | sha256sum --status -c - || die "archive digest mismatch: $name"
    printf '%s\n' "${digest#sha256:}" > "${target%.zip}.digest"
    printf 'staging receiver: verified %s (artifact %s, %s)\n' "$name" "$id" "$digest"
}

receive_bundle() {
    # The two pinned artifact sizes frame SSH stdin. There is no caller-supplied length.
    receive_artifact "$go_run" "staging-backend-$sha-attempt-$backend_attempt" "$release/backend.zip"
    receive_artifact "$frontend_run" "web-dist-$sha-attempt-$frontend_attempt" "$release/web.zip"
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

if [[ ${BASH_SOURCE[0]} != "$0" ]]; then
    return
fi

set -Eeuo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
repo=messenger-go-team/messenger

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

install -d -m 0700 "$root/releases"
exec 9>"$root/releases/.receiver.lock"
flock -w 1200 9 || die 'timed out waiting for another deployment'
verify_release
selected_runs=$ci_runs
backend_attempt=$(staging_backend_attempt "$go_run" "$go_attempt" "$sha") ||
    die 'cannot verify the backend publication attempt'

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
if [[ $selected_runs != "$ci_runs" ]]; then
    die 'CI runs changed while preparing the release'
fi
# Keep the probe and source for an operator rollback, including after a failed switch.
keep_release=true
env -i PATH="$PATH" HOME="$HOME" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" DOCKER_HOST="$DOCKER_HOST" \
    bash "$release/deploy/staging-release.sh" deploy "$sha" "$release"

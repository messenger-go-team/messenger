#!/usr/bin/env bash
# Deploy prepared images to the existing staging Compose project.
set -Eeuo pipefail
umask 077

die() { printf 'staging: %s\n' "$*" >&2; exit 1; }
log() { printf 'staging: %s\n' "$*"; }

case "${1:-}:$#" in
    deploy:3|rollback:1) ;;
    *) die 'usage: staging-release.sh deploy SHA RELEASE_DIR | rollback' ;;
esac
root=$(realpath -e "${STAGING_ROOT:-$HOME/messenger36-stage}")
project=${STAGING_PROJECT:-messenger36-stage}
ingress=${STAGING_INGRESS:-messenger36-ingress}
snippets=$(realpath -e "${STAGING_SNIPPETS:-$root/nginx/snippets}")
url=${STAGING_URL:-https://staging.tidingm.ru}
tool_root=$(dirname "$(realpath "$0")")
wss_probe=${STAGING_WSS_PROBE:-$tool_root/../staging-wss-probe}
wss_credentials=${STAGING_WSS_CREDENTIALS:-$root/wss-probe.json}
[[ $project =~ ^messenger36-stage(-[a-z0-9]+)*$ ]] || die 'expected a staging Compose project'
[[ $url =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?$ ]] || die 'expected an HTTPS origin'
active_snippet="$snippets/public-locations.conf"
marker_snippet="$snippets/release-marker.conf"
[[ -f $root/compose.yaml && -f $active_snippet ]] || die 'existing staging Compose and Nginx config required'
[[ -x $wss_probe && -r $wss_credentials ]] || die 'WSS probe executable and staging test credentials required'
network="${project}_default"
services=(auth chat history)
compose=(docker compose --project-name "$project" --project-directory "$root")
# CD can be called from outside the Compose directory. Prefer this project's
# operator settings over an unrelated working-directory .env.
if [[ -f $root/.env ]]; then compose+=(--env-file "$root/.env"); fi
compose+=(--file "$root/compose.yaml")
overlay="$root/compose.release.yaml"
state="$root/.release-state"
web_root=${STAGING_WEB_ROOT:-/var/lib/messenger/acme/staging-web}
install -d -m 0700 "$state"
exec 9>"$state/lock"
flock -n 9 || die 'another deployment or rollback is running'

db() {
    "${compose[@]}" exec -T postgres sh -ec '
        test "$POSTGRES_DB" = messenger_stage
        exec psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 "$@"
    ' sh "$@"
}

schema() {
    db -Atc "
        SELECT (SELECT version::text || ':' || dirty::text FROM public.auth_schema_migrations)
            || ',' ||
            (SELECT version::text || ':' || dirty::text FROM public.history_schema_migrations)
    "
}

chat_replicas() {
    local revision=$1 replicas=1
    if [[ -f $revision/chat.replicas ]]; then
        replicas=$(<"$revision/chat.replicas") || return 1
    fi
    [[ $replicas == 1 || $replicas == 2 ]] || return 1
    printf '%s\n' "$replicas"
}

running_containers() {
    local service=$1 replicas=$2 ids
    local -a containers
    ids=$("${compose[@]}" ps --status running -q "$service") || return 1
    [[ -n $ids ]] || return 1
    mapfile -t containers <<< "$ids"
    [[ ${#containers[@]} == "$replicas" ]] || return 1
    printf '%s\n' "${containers[@]}"
}

container_image() {
    local service=$1 replicas=$2 expected_sha=${3:-unknown} containers container details image sha common=
    containers=$(running_containers "$service" "$replicas") || return 1
    while IFS= read -r container; do
        details=$(docker inspect --format '{{.Image}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$container") || return 1
        read -r image sha <<< "$details"
        [[ -n $image && ( -z $common || $common == "$image" ) ]] || return 1
        [[ $expected_sha == unknown || $sha == "$expected_sha" ]] || return 1
        common=$image
    done <<< "$containers"
    printf '%s\n' "$common"
}

atomic_copy() {
    local tmp
    tmp=$(mktemp "${2}.XXXXXX") || return 1
    install -m "$3" "$1" "$tmp" && mv -fT "$tmp" "$2"
}

# Privacy is a floor, not a feature of the selected application image.
# Legacy snapshots remain byte-for-byte unchanged on disk. Only the effective
# Nginx snippet gets a deterministic, deny-only namespace when it did not yet
# route group links. The marker covers the effective bytes.
render_public_snippet() {
    python3 - "$@" <<'PYTHON'
import re
import sys
from pathlib import Path

proxy = b"""location ~ ^/groups/(?:link|[^/]+/(?:link|join))$ {
    access_log off;
    error_log stderr emerg;
    proxy_cache off;
    proxy_next_upstream off;
    proxy_hide_header Cache-Control;
    add_header Cache-Control 'private, no-store' always;
    proxy_pass http://history_backend;
}

location ~ ^/groups(?:/|$) {
    access_log off;
    error_log stderr emerg;
    add_header Cache-Control 'private, no-store' always;
    return 404;
}
"""
proxy_reads = proxy.replace(b"^/groups/(?:link|[^/]+/(?:link|join))$", b"^/groups/(?:link|[^/]+/(?:link|join|messages(?:/search)?))$", 1)
deny = b"""# #354 privacy floor for pre-link History images (also used on recovery).
location = /groups {
    access_log off;
    error_log stderr emerg;
    add_header Cache-Control 'private, no-store' always;
    return 404;
}

location ^~ /groups/ {
    access_log off;
    error_log stderr emerg;
    add_header Cache-Control 'private, no-store' always;
    return 404;
}
"""
try:
    raw = Path(sys.argv[1]).read_bytes()
    if not raw:
        raise ValueError()
    known = [block for block in (proxy, proxy_reads, deny) if block in raw]
    if len(known) > 1 or (known and raw.count(known[0]) != 1):
        raise ValueError()
    rest = raw.replace(known[0], b"", 1) if known else raw
    # The supported snapshots use literal group locations. Refuse an
    # unrecognized override of this namespace instead of enabling it or
    # silently masking it. Longer literal prefix/exact locations could take
    # precedence over an appended deny; the entire snippet must be tested
    # by nginx -t as well.
    if re.search(rb"(?i)\blocation\s+(?:(?:=|\^~|~\*?)\s+)?['\"]?\^?/groups(?=[/\s($'\"?])", rest):
        raise ValueError()
    # Both canonical proxy blocks can serve matching snapshots: v16 did
    # not route group reads. Old deny-only snapshots remain rollbackable,
    # never forward deploys. A new candidate must route group reads.
    mode = sys.argv[2:] or ["effective"]
    if mode == ["require-group-reads"]:
        if known != [proxy_reads]:
            raise ValueError()
    elif mode == ["require-routing"]:
        if known not in ([proxy], [proxy_reads]):
            raise ValueError()
    elif mode == ["deny-routing"]:
        if known in ([proxy], [proxy_reads]):
            raw = raw.replace(known[0], deny, 1)
    elif mode != ["effective"]:
        raise ValueError()
    sys.stdout.buffer.write(raw if known else raw + b"\n" + deny)
except (OSError, ValueError):
    sys.exit("cannot render a privacy-safe group namespace from the release snapshot")
PYTHON
}

install_public_snippet() {
    local revision=$1 tmp
    tmp=$(mktemp "$snippets/.privacy.XXXXXXXX") || return 1
    if render_public_snippet "$revision/public-locations.conf" > "$tmp" &&
        chmod 0644 "$tmp" && mv -fT "$tmp" "$active_snippet"; then
        return 0
    fi
    rm -f "$tmp"
    return 1
}

effective_snippet_matches() {
    local revision=$1 tmp rc=1
    tmp=$(mktemp "$state/.privacy-check.XXXXXXXX") || return 1
    if render_public_snippet "$revision/public-locations.conf" > "$tmp" &&
        cmp -s "$tmp" "$active_snippet"; then
        rc=0
    fi
    rm -f "$tmp"
    return "$rc"
}

snapshot_signature() {
    local revision=$1 form=${2:-effective} replicas digest lines
    replicas=$(chat_replicas "$revision") || return 1
    if [[ $form == original ]]; then
        digest=$(sha256sum "$revision/public-locations.conf") || return 1
    else
        digest=$(render_public_snippet "$revision/public-locations.conf" | sha256sum) || return 1
    fi
    lines=$(cd "$revision" &&
        printf '%s  public-locations.conf\n' "${digest%% *}" &&
        sha256sum auth.image chat.image history.image &&
        if [[ $replicas == 2 ]]; then sha256sum chat.replicas; fi) || return 1
    printf '%s\n' "$lines" | sha256sum | cut -d ' ' -f 1
}

write_overlay() {
    local tag=$1 replicas=$2 send_interval=$3 send_burst=$4 service
    printf 'services:\n'
    for service in "${services[@]}"; do
        printf '  %s:\n    image: %s\n    pull_policy: never\n' "$service" "$project-cd-$service:$tag"
        if [[ $service == history ]]; then
            # Match both deployed Nginx layers even on installed pre-attachments Compose.
            printf "    environment:\n      HISTORY_ATTACHMENTS_MAX_FILE_BYTES: '10485760'\n"
            # Keep interpolation in the saved overlay: the operator must be
            # able to change the flag without building or redeploying a release.
            printf '%s\n' '      HISTORY_ATTACHMENTS_UPLOADS_ENABLED: "${HISTORY_ATTACHMENTS_UPLOADS_ENABLED:-true}"'
            printf '%s\n' '      HISTORY_WEBPUSH_PRIVATE_KEY: "${HISTORY_WEBPUSH_PRIVATE_KEY:-}"'
            printf '%s\n' '      HISTORY_WEBPUSH_SUBJECT: "${HISTORY_WEBPUSH_SUBJECT:-}"'
            printf '    volumes:\n      - attachments_data:/var/lib/messenger/attachments\n'
        fi
        if [[ $service == chat ]]; then
            printf "    environment:\n      WS_SEND_INTERVAL: '%s'\n      WS_SEND_BURST: '%s'\n" \
                "$send_interval" "$send_burst"
            if [[ $replicas == 2 ]]; then
                printf '      CHAT_BROKER: redis\n      REDIS_URL: redis://redis:6379/0\n'
            fi
        fi
        if [[ $service == chat && $replicas == 2 ]]; then
            cat <<'YAML'
    scale: 2
    healthcheck:
      test: ["CMD", "/chat", "healthcheck"]
      interval: 5s
      timeout: 3s
      retries: 6
YAML
        fi
    done
    printf 'volumes:\n  attachments_data:\n'
}

running_chat_setting() {
    local setting=$1 replicas=$2 containers container value common=
    containers=$(running_containers chat "$replicas") || return 1
    while IFS= read -r container; do
        value=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$container" |
            sed -n "s/^${setting}=//p") || return 1
        if [[ -z $value ]]; then
            case "$setting" in
                WS_SEND_INTERVAL) value=200ms ;;
                WS_SEND_BURST) value=10 ;;
                *) return 1 ;;
            esac
        fi
        [[ -z $common || $common == "$value" ]] || return 1
        common=$value
    done <<< "$containers"
    printf '%s\n' "$common"
}

configured_chat_setting() {
    local setting=$1
    "${compose[@]}" config --format json | python3 -c '
import json, sys
service = json.load(sys.stdin)["services"]["chat"]
value = service["environment"].get(sys.argv[1])
if not isinstance(value, str) or not value or "\n" in value or "\r" in value or "\047" in value:
    raise SystemExit("invalid Chat setting")
print(value)
' "$setting"
}

history_volume_mounted() {
    docker inspect --format '{{range .Mounts}}{{if and (eq .Destination "/var/lib/messenger/attachments") (eq .Type "volume") .RW}}{{println .Name}}{{end}}{{end}}' "$1" |
        grep -Fx "${project}_attachments_data" >/dev/null
}
health() {
    local revision=$1 service path attempt replicas chat_count containers container data name sha address
    shift
    if [[ $# == 0 ]]; then set -- "${services[@]}"; fi
    chat_count=$(chat_replicas "$revision") || return 1
    for service in "$@"; do
        replicas=1
        if [[ $service == chat ]]; then replicas=$chat_count; fi
        containers=$(running_containers "$service" "$replicas") || return 1
        while IFS= read -r container; do
            if [[ $service == history ]]; then
                history_volume_mounted "$container" || {
                    log 'History attachment volume missing or not writable' >&2
                    return 1
                }
            fi
            data=$(docker inspect --format "{{.Name}} {{(index .NetworkSettings.Networks \"$network\").IPAddress}} {{index .Config.Labels \"org.opencontainers.image.revision\"}}" "$container") || return 1
            read -r name address sha <<< "$data"
            [[ $address =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
            name=${name#/}
            for path in healthz readyz; do
                for ((attempt=1; attempt<=20; attempt++)); do
                    if docker exec "$ingress" wget -T 2 -qO /dev/null "http://$address:8080/$path"; then break; fi
                    sleep 1
                done
                (( attempt <= 20 )) || { log "$name /$path failed" >&2; return 1; }
                log "$name /$path OK (revision ${sha:-unknown})"
            done
        done <<< "$containers"
    done
}

https_status() {
    local path=$1 expected=$2 actual attempt
    for ((attempt=1; attempt<=10; attempt++)); do
        actual=$(curl --silent --show-error --proto '=https' --max-time 5 \
            --output /dev/null --write-out '%{http_code}' "$url$path") || actual=000
        if [[ $actual == "$expected" ]]; then
            log "HTTPS $path -> $actual"
            return 0
        fi
        sleep 1
    done
    log "HTTPS $path -> $actual, expected $expected" >&2
    return 1
}

valid_web_ref() {
    [[ $1 =~ ^releases/([a-f0-9]{40})(-[a-f0-9]{64})?(~[a-zA-Z0-9_]+)?$ ]]
}

valid_web_release() {
    valid_web_ref "$1" || return 1
    local expected=${BASH_REMATCH[1]}
    [[ -s $web_root/$1/app/index.html && -f $web_root/$1/REVISION &&
        $(<"$web_root/$1/REVISION") == "$expected" ]]
}

probe_web() {
    valid_web_release "$1" || return 1
    python3 "$tool_root/staging-web.py" probe "$web_root" "$1" "$url"
}

activate_web() {
    local revision=$1 ref incoming
    [[ -f $revision/web.release ]] || return 0
    ref=$(<"$revision/web.release") || return 1
    valid_web_release "$ref" || return 1
    if [[ $(readlink "$web_root/current") == "$ref" ]]; then return 0; fi
    incoming=$(mktemp -d "$web_root/.switch.XXXXXXXX") || return 1
    if ln -s "$ref" "$incoming/current" && mv -fT "$incoming/current" "$web_root/current"; then
        rmdir "$incoming"
    else
        rm -f "$incoming/current"
        rmdir "$incoming"
        return 1
    fi
}

prepare_web_rollback() {
    local revision=$1 ref ready
    [[ -f $revision/web.release ]] || return 0
    ref=$(<"$revision/web.release") || return 1
    valid_web_ref "$ref" || return 1
    ready=$(python3 "$tool_root/staging-web.py" prepare-rollback "$web_root" "$ref") || return 1
    valid_web_release "$ready" || return 1
    if [[ $ready != "$ref" ]]; then
        local pointer
        pointer=$(mktemp "$revision/.web.XXXXXXXX") || return 1
        printf '%s\n' "$ready" > "$pointer" && mv -fT "$pointer" "$revision/web.release" || return 1
        log "prepared rollback from verified web snapshot $ready"
    fi
}

confirm_web() {
    local revision=$1
    [[ -f $revision/web.release ]] || return 0
    python3 "$tool_root/staging-web.py" confirm "$web_root" "$(<"$revision/web.release")"
}

runtime_matches() {
    local revision=$1 service expected replicas chat_count sha
    shift
    if [[ $# == 0 ]]; then set -- "${services[@]}"; fi
    chat_count=$(chat_replicas "$revision") || return 1
    for service in "$@"; do
        replicas=1
        sha=unknown
        if [[ $service == chat ]]; then
            replicas=$chat_count
            if [[ $replicas == 2 ]]; then
                sha=$(<"$revision/REVISION") || return 1
                [[ $sha =~ ^[a-f0-9]{40}$ ]] || return 1
            fi
        fi
        expected=$(<"$revision/$service.image") || return 1
        [[ $(container_image "$service" "$replicas" "$sha") == "$expected" ]] || {
            log "$service: expected $replicas running container(s) with the selected image" >&2
            return 1
        }
    done
}

chat_configuration_matches() (
    local revision=$1 replicas containers container image_ref config_hash actual_hash override
    replicas=$(chat_replicas "$revision") || return 1
    runtime_matches "$revision" chat || return 1
    containers=$(running_containers chat "$replicas") || return 1
    image_ref=$(docker inspect --format '{{.Config.Image}}' "${containers%%$'\n'*}") || return 1
    [[ $image_ref == "$project-cd-chat:"* && ${image_ref#*:} =~ ^[a-zA-Z0-9._-]+$ ]] || return 1
    while IFS= read -r container; do
        [[ $(docker inspect --format '{{.Config.Image}}' "$container") == "$image_ref" ]] || return 1
    done <<< "$containers"

    # Snapshot tags are unique per release. Normalize only the image reference
    # to the running tag, then compare Compose's full service hash so drift in
    # environment, healthcheck, networks or other Chat settings still triggers an update.
    override=$(mktemp "$root/.compose-chat-image.XXXXXXXX.yaml") || return 1
    trap 'rm -f "$override"' EXIT
    printf 'services:\n  chat:\n    image: %s\n' "$image_ref" > "$override" || return 1
    config_hash=$("${compose[@]}" --file "$revision/compose.yaml" --file "$override" config --hash chat) || return 1
    config_hash=${config_hash##* }
    [[ $config_hash =~ ^[a-f0-9]{64}$ ]] || return 1
    while IFS= read -r container; do
        actual_hash=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$container") || return 1
        [[ $actual_hash == "$config_hash" ]] || return 1
    done <<< "$containers"
)

verify_replica_ingress() {
    local config
    config=$(docker exec "$ingress" nginx -T 2>&1) || return 1
    [[ $config == *"server chat:8080 resolve;"* && $config == *"least_conn;"* ]] || {
        log 'install the rootless Nginx replica configuration before deploying two Chat replicas' >&2
        return 1
    }
}

redis_ready() {
    local redis
    redis=$(running_containers redis 1) &&
        [[ $(docker inspect --format '{{.State.Health.Status}}' "$redis") == healthy ]] || {
        log 'Redis is unavailable or unhealthy' >&2
        return 1
    }
}

reload_ingress() {
    docker exec "$ingress" nginx -t &&
        docker exec "$ingress" nginx -s reload
}

probe_assetlinks() {
    local snippet=$1 output metadata
    output=$(curl --silent --show-error --proto '=https' --max-time 5 \
        --header 'Host: staging.tidingm.ru' --write-out '\n%{http_code} %{content_type}' \
        "$url/.well-known/assetlinks.json") || return 1
    metadata=${output##*$'\n'}
    if [[ $metadata == '200 application/json' ]] &&
        printf '%s' "${output%$'\n'*}" | python3 -c '
import json, re, sys
from pathlib import Path

def unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate key")
    return obj

def fingerprint(payload):
    statement, = json.loads(payload, object_pairs_hook=unique_object)
    target = statement["target"]
    fingerprints = target["sha256_cert_fingerprints"]
    value, = fingerprints
    if not (
        statement["relation"] == ["delegate_permission/common.handle_all_urls"]
        and target["namespace"] == "android_app"
        and target["package_name"] == "ru.tidingm.staging"
        and isinstance(fingerprints, list)
        and re.fullmatch(r"[0-9A-F]{2}(?::[0-9A-F]{2}){31}", value)
    ):
        raise ValueError("invalid association")
    return value

try:
    snippet = Path(sys.argv[1]).read_text()
    location, = re.findall(
        r"^location = /\.well-known/assetlinks\.json \{\n(.*?)^\}", snippet, re.M | re.S
    )
    association, = re.findall(r"^[ \t]*return 200 \x27(.*?)\x27;[ \t]*$", location, re.M | re.S)
    ok = fingerprint(association) == fingerprint(sys.stdin.read())
except (OSError, KeyError, TypeError, ValueError):
    ok = False
sys.exit(not ok)
' "$snippet"; then
        log 'HTTPS /.well-known/assetlinks.json -> 200 application/json'
        return 0
    fi
    log 'staging Android association failed public HTTPS smoke' >&2
    return 1
}

# Read the actual worker generations, not just the configuration on disk.
# The installed staging ingress uses one worker and the default PID-1 master.
ingress_worker_generation() {
    local generation row
    generation=$(docker exec "$ingress" sh -ec '
        set -efu
        title() { tr "\000" "\n" < "/proc/$1/cmdline" | sed -n "1p"; }
        starttime() { sed "s/^.*) //" "/proc/$1/stat" | awk "NF >= 20 {print \$20}"; }
        [ "$(title 1)" = "nginx: master process nginx -g daemon off;" ] || exit 78
        printf "m %s\n" "$(starttime 1)"
        for p in $(cat /proc/1/task/1/children); do
            case "$(title "$p")" in
                "nginx: worker process") printf "w %s %s\n" "$p" "$(starttime "$p")" ;;
                "nginx: worker process is shutting down") printf "d %s %s\n" "$p" "$(starttime "$p")" ;;
                "nginx: cache manager process"|"nginx: cache loader process") ;;
                *) exit 78 ;;
            esac
        done
    ') || return 1
    [[ ${generation%%$'\n'*} =~ ^m\ [0-9]+$ ]] || return 1
    local accepting=0
    while IFS= read -r row; do
        [[ $row =~ ^[wd]\ [0-9]+\ [0-9]+$ ]] || return 1
        if [[ $row == w\ * ]]; then accepting=$((accepting + 1)); fi
    done <<< "${generation#*$'\n'}"
    (( accepting > 0 )) || return 1
    printf '%s\n' "$generation"
}

# Restore the selected legacy snapshot's routes with a deny-only group
# namespace. Do not copy the candidate's active file: a failed activation
# can leave invalid, unverified bytes there. A reload signal alone is not
# proof: let all pre-fence workers (including draining workers on previously
# accepted connections) exit before old History can receive requests.
# An undrained/unknown generation blocks the switch.
deny_groups_before_legacy() (
    local revision=$1 before after worker marker tmp challenge actual attempt
    before=$(ingress_worker_generation) || return 1
    tmp=$(mktemp "$snippets/.privacy.XXXXXXXX") || return 1
    marker=$(mktemp "$snippets/.release.XXXXXXXX") || { rm -f "$tmp"; return 1; }
    trap 'rm -f "$tmp" "$marker"' EXIT
    render_public_snippet "$revision/public-locations.conf" deny-routing > "$tmp" || return 1
    # Use a fresh transition marker. It must not be confused with a verified
    # release digest (the selected images are not running yet).
    challenge=$(printf '%s\n' "$marker" | sha256sum | cut -d ' ' -f 1) || return 1
    printf 'return 200 "%s";\n' "$challenge" > "$marker" &&
        chmod 0644 "$tmp" "$marker" && mv -fT "$tmp" "$active_snippet" &&
        mv -fT "$marker" "$marker_snippet" && reload_ingress || return 1
    for ((attempt=1; attempt<=30; attempt++)); do
        actual=$(docker exec "$ingress" wget -T 2 -qO- http://127.0.0.1:8081/) || actual=
        if [[ $actual == "$challenge" ]] && after=$(ingress_worker_generation); then
            worker=${after#*$'\n'}
            # Exactly one accepting worker, same master, no draining workers,
            # and the accepting worker did not exist before the reload.
            if [[ ${after%%$'\n'*} == "${before%%$'\n'*}" &&
                $worker =~ ^w\ [0-9]+\ [0-9]+$ ]] &&
                ! grep -Fxq "w ${worker#* }" <<< "$before" &&
                ! grep -Fxq "d ${worker#* }" <<< "$before" &&
                [[ $(docker exec "$ingress" wget -T 2 -qO- http://127.0.0.1:8081/) == "$challenge" &&
                    $(ingress_worker_generation) == "$after" ]]; then
                log 'group routes closed and previous Nginx workers drained before legacy History'
                return 0
            fi
        fi
        sleep 1
    done
    log 'group privacy fence not confirmed or previous Nginx workers still draining; legacy switch refused' >&2
    return 1
)

verify_runtime() {
    local revision=$1 expected recorded original actual attempt later_status receipts_status=404 web_ref
    runtime_matches "$revision" && effective_snippet_matches "$revision" || return 1
    local replicas
    replicas=$(chat_replicas "$revision") || return 1
    if [[ $replicas == 2 ]]; then
        verify_replica_ingress || return 1
        redis_ready || return 1
    fi
    expected=$(snapshot_signature "$revision") || return 1
    recorded=$(<"$revision/marker") || return 1
    if [[ $recorded != "$expected" ]]; then
        # A failed first #354 activation can restore the effective legacy
        # snippet while current still points to an old, verified snapshot.
        # Accept its original marker only if the ORIGINAL snapshot digest
        # matches; the live marker must still match the effective digest.
        original=$(snapshot_signature "$revision" original) || return 1
        [[ $recorded == "$original" ]] || return 1
    fi
    for ((attempt=1; attempt<=10; attempt++)); do
        actual=$(docker exec "$ingress" wget -T 2 -qO- http://127.0.0.1:8081/) || actual=
        if [[ -n $expected && $actual == "$expected" ]]; then break; fi
        sleep 1
    done
    (( attempt <= 10 )) || { log 'Nginx did not load the selected config' >&2; return 1; }
    health "$revision" || return 1
    later_status=$(<"$revision/later.status") || return 1
    https_status /me 401 && https_status /chats 401 && https_status /internal/users/test 404 &&
        https_status /later "$later_status" || return 1
    if [[ -f $revision/receipts.status ]]; then
        receipts_status=$(<"$revision/receipts.status") || return 1
    fi
    https_status /chats/00000000-0000-4000-8000-000000000001/receipts "$receipts_status" || return 1
    # Snapshots from before the Android pilot do not expose this endpoint.
    if grep -Fqx 'location = /.well-known/assetlinks.json {' "$revision/public-locations.conf"; then
        probe_assetlinks "$revision/public-locations.conf" || return 1
    fi
    if [[ -f $revision/web.release ]]; then
        web_ref=$(<"$revision/web.release") || return 1
        [[ $(readlink "$web_root/current") == "$web_ref" ]] && probe_web "$web_ref" || return 1
    fi
    local authenticated_later=200 probe_attempts=1
    if [[ $later_status == 404 ]]; then authenticated_later=404; fi
    # After restoring the previous containers, allow Nginx's cached Chat
    # upstream and workers from the failed release to settle before retrying.
    if [[ ${2:-deploy} == recover ]]; then probe_attempts=3; fi
    for ((attempt=1; attempt<=probe_attempts; attempt++)); do
        if STAGING_EXPECT_LATER_STATUS=$authenticated_later "$wss_probe" "$url" "$wss_credentials"; then
            runtime_matches "$revision"
            return
        fi
        if (( attempt < probe_attempts )); then
            log 'rollback smoke failed; retrying after ingress reload'
            sleep 2
        fi
    done
    return 1
}

activate() {
    local revision=$1 mode=${2:-deploy} marker signature replicas
    replicas=$(chat_replicas "$revision") || return 1
    # Validate the namespace before changing containers or the active file.
    signature=$(snapshot_signature "$revision") || return 1
    atomic_copy "$revision/compose.yaml" "$overlay" 0600 || return 1
    local target=("${compose[@]}" --file "$overlay")
    local up=(up -d --no-deps --no-build --pull never --force-recreate)
    local recover_up=(up -d --no-deps --no-build --pull never)
    "${target[@]}" config --quiet || return 1
    # A legacy target has no safe group request logger. Before starting any
    # of its containers, prove that the *running* ingress no longer routes
    # that namespace. This applies to explicit rollback and pending recovery.
    if ! render_public_snippet "$revision/public-locations.conf" require-routing >/dev/null 2>&1; then
        deny_groups_before_legacy "$revision" || return 1
    fi
    if [[ $mode == recover ]]; then
        local service
        for service in auth history; do
            if ! runtime_matches "$revision" "$service" || {
                [[ $service == history ]] && ! history_volume_mounted "$(running_containers history 1)"
            }; then
                "${target[@]}" "${recover_up[@]}" "$service" || return 1
            fi
        done
        runtime_matches "$revision" auth history && health "$revision" auth history || return 1
        install_public_snippet "$revision" && reload_ingress || return 1
        if chat_configuration_matches "$revision"; then
            log 'Chat already matches the recovery snapshot; preserving running replicas'
        else
            "${target[@]}" "${recover_up[@]}" --scale "chat=$replicas" chat || return 1
        fi
        if [[ $replicas == 2 ]] && ! redis_ready; then
            log 'Auth and History restored and Nginx reloaded; rollback incomplete until Chat is ready' >&2
            return 1
        fi
    else
        "${target[@]}" "${up[@]}" --wait --wait-timeout 60 --scale "chat=$replicas" "${services[@]}" || return 1
        if [[ $replicas == 2 ]]; then redis_ready || return 1; fi
    fi
    runtime_matches "$revision" && health "$revision" || return 1
    install_public_snippet "$revision" || return 1
    # Equivalent recovery snapshots must report the same active marker,
    # including the deny-only privacy floor on a legacy snapshot.
    marker=$(mktemp "$snippets/.release.XXXXXXXX") || return 1
    printf '%s\n' "$signature" > "$revision/marker" &&
        printf 'return 200 "%s";\n' "$signature" > "$marker" &&
        chmod 0644 "$marker" && mv -fT "$marker" "$marker_snippet" || return 1
    reload_ingress || return 1
    activate_web "$revision" || return 1
    verify_runtime "$revision" "$mode"
}

migrate() {
    local release=$1 postgres
    postgres=$("${compose[@]}" ps --status running -q postgres)
    [[ -n $postgres ]] || die 'PostgreSQL is not running'
    # Feed the admin credentials to the temporary migrator over stdin.
    "${compose[@]}" exec -T --interactive=false postgres sh -ec '
        test "$POSTGRES_DB" = messenger_stage
        test -n "$POSTGRES_USER" && test -n "$POSTGRES_PASSWORD"
        cr=$(printf "\r")
        case "$POSTGRES_USER$POSTGRES_PASSWORD" in *"$cr"*|*"
"*) exit 1;; esac
        printf "POSTGRES_USER=%s\nPOSTGRES_PASSWORD=%s\n" "$POSTGRES_USER" "$POSTGRES_PASSWORD"
    ' | docker run --rm --network "$network" --env-file /dev/stdin \
        -e POSTGRES_HOST=postgres -e POSTGRES_PORT=5432 -e POSTGRES_DB=messenger_stage \
        -e POSTGRES_SSLMODE=disable -e 'PGOPTIONS=-c lock_timeout=10s -c statement_timeout=60s' \
        --mount "type=bind,source=$release,target=/release,readonly" --workdir /release \
        --entrypoint /release/migrate "$(docker inspect --format '{{.Image}}' "$postgres")" \
        -service=all -direction=up
    [[ $(schema) == '5:false,16:false' ]] || die 'expected Auth schema 5 and History schema 16, both clean'
    local auth_runtime
    auth_runtime=$("${compose[@]}" config --format json | python3 -c '
import json
import sys
from urllib.parse import unquote, urlsplit

try:
    dsn = json.load(sys.stdin)["services"]["auth"]["environment"]["AUTH_DATABASE_URL"]
    role = unquote(urlsplit(dsn).username or "")
    if not role or not role.isprintable():
        sys.exit(1)
except (KeyError, TypeError, ValueError):
    sys.exit(1)
print(role)
') || die 'cannot resolve Auth runtime role from Compose'
    db -v "auth_runtime=$auth_runtime" <<'SQL'
BEGIN;
GRANT SELECT, INSERT ON auth.user_avatars TO :"auth_runtime";
GRANT UPDATE (version, content_type, content) ON auth.user_avatars TO :"auth_runtime";
GRANT DELETE ON auth.user_avatars TO :"auth_runtime";
GRANT UPDATE (origin) ON auth.contacts TO :"auth_runtime";
GRANT UPDATE (incoming_message_mode) ON auth.users TO :"auth_runtime";
GRANT SELECT ON auth.dm_policy_activation TO :"auth_runtime";
GRANT SELECT, INSERT ON auth.contact_revisions TO :"auth_runtime";
GRANT UPDATE (revision) ON auth.contact_revisions TO :"auth_runtime";
GRANT EXECUTE ON FUNCTION auth.lock_dm_contact_writer(uuid) TO :"auth_runtime";
GRANT SELECT, INSERT ON history.later_entries TO messenger36_history;
GRANT SELECT, INSERT, UPDATE, DELETE ON history.push_subscriptions, history.push_outbox TO messenger36_history;
GRANT SELECT, INSERT, UPDATE, DELETE ON history.attachments TO messenger36_history;
GRANT SELECT, INSERT, DELETE ON history.presence_deliveries TO messenger36_history;
GRANT UPDATE (due_at, state, updated_at) ON history.later_entries TO messenger36_history;
GRANT UPDATE (id) ON history.messages TO messenger36_history;
GRANT UPDATE (public_last_delivered_seq, public_last_read_seq) ON history.chat_members TO messenger36_history;
GRANT SELECT ON history.group_member_state, history.group_membership_periods TO messenger36_history;
GRANT SELECT, INSERT ON history.group_invite_commands, history.group_join_commands TO messenger36_history;
GRANT SELECT, INSERT, UPDATE (token, revision) ON history.group_links TO messenger36_history;
GRANT SELECT ON history.message_events TO messenger36_history;
GRANT EXECUTE ON FUNCTION history.message_frame_enabled(),
    history.register_message_frame_owner(uuid,uuid,uuid,bigint,bigint,bigint,bigint,bytea),
    history.open_message_frame(uuid,bytea,smallint,bigint,uuid,uuid,uuid),
    history.close_message_frame(uuid,bytea,smallint,bigint),
    history.active_message_frame_owners(uuid),
    history.retire_message_frame_owner(uuid,uuid,uuid,bigint,bigint,bigint,bigint),
    history.message_frame_pending(uuid,uuid), history.lock_message_frame_schema(),
    history.message_frame_owner_ready(uuid,uuid,uuid,bigint,bigint,bigint,bigint,bytea) TO messenger36_history;
GRANT EXECUTE ON FUNCTION history.message_edit_enabled(), history.message_edit_frame_pending(uuid,uuid),
    history.check_original_personal_send(uuid,uuid,uuid,text,uuid,uuid[]),
    history.edit_personal_message(uuid,uuid,uuid,uuid,text,boolean) TO messenger36_history;
GRANT EXECUTE ON FUNCTION history.start_group_membership(uuid, uuid, text),
    history.end_group_membership(uuid, uuid, uuid) TO messenger36_history;
COMMIT;
SQL
}

valid_ref() {
    [[ $1 =~ ^rel\.[a-zA-Z0-9]+/(previous|next)$ && -d $state/$1 ]]
}

recovery_ref() {
    case "$1" in
        */next) printf '%s/previous\n' "${1%/*}" ;;
        */previous) printf '%s/next\n' "${1%/*}" ;;
    esac
}

# A pending switch points at its target. Its sibling already contains the
# prepared recovery reference and can be activated without reading verified/.
# The current pointer changes only after verification. A crash after that
# atomic commit needs only marker cleanup, never another switch.
recover_pending() {
    local target recovery active
    target=$(<"$state/pending")
    valid_ref "$target" || die 'invalid pending switch'
    if [[ -f $state/current && $(<"$state/current") == "$target" ]]; then
        rm -f "$state/pending"
        return
    fi
    recovery=$(recovery_ref "$target")
    valid_ref "$recovery" || die 'invalid recovery snapshot'
    log "restoring $recovery and preserving the current DB schema"
    # Restore the web pointer even if the subsequent backend recovery fails.
    activate_web "$state/$recovery" || die "web recovery failed; snapshot retained at $state/$recovery"
    activate "$state/$recovery" recover || die "rollback incomplete; retry rollback; snapshot retained at $state/$recovery"
    if [[ -f $state/current && -f $state/$recovery/web.release ]]; then
        active=$(<"$state/current")
        valid_ref "$active" || die 'invalid active release after recovery'
        atomic_copy "$state/$recovery/web.release" "$state/$active/web.release" 0600
    fi
    rm -f "$state/pending"
}

switch_to() {
    local target=$1 pointer recovery replicas
    valid_ref "$target" || die 'invalid switch target'
    replicas=$(chat_replicas "$state/$target") || die 'invalid target Chat replica count'
    recovery=$(recovery_ref "$target")
    valid_ref "$recovery" || die 'invalid recovery snapshot'
    prepare_web_rollback "$state/$recovery" || die "cannot prepare recovery snapshot at $state/$recovery"
    # A rejected switch must not leave a pending transaction or restart the current Chat.
    if [[ $replicas == 2 ]]; then
        redis_ready || die 'switch not started: the two-replica target requires healthy Redis'
    fi
    pointer=$(mktemp "$state/.switch.XXXXXX")
    printf '%s\n' "$target" > "$pointer"
    mv -fT "$pointer" "$state/pending"
    if ! activate "$state/$target" || ! confirm_web "$state/$target"; then
        log 'switch failed; restoring previous running configuration' >&2
        recover_pending
        return 1
    fi
    atomic_copy "$state/pending" "$state/current" 0600
    rm -f "$state/pending"
}

rollback() {
    if [[ -f $state/pending ]]; then
        recover_pending
        return
    fi
    [[ -f $state/current ]] || die 'no rollback snapshot'
    local current target
    current=$(<"$state/current")
    valid_ref "$current" && [[ $current == */next ]] || die 'no rollback snapshot'
    target="${current%/*}/previous"
    valid_ref "$target" || die 'invalid rollback snapshot'
    prepare_web_rollback "$state/$target" || die 'cannot prepare web rollback snapshot'
    switch_to "$target"
    log "previous images, Nginx snippet and saved web version restored (revision $(<"$state/$target/REVISION"))"
}

docker network inspect "$network" --format '{{index .Labels "com.docker.compose.project"}}' | grep -Fx "$project" >/dev/null \
    || die 'network is not owned by this staging project'
docker inspect "$ingress" --format '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}' | grep -Fx "$network" >/dev/null \
    || die 'ingress does not use the staging network'
docker inspect "$ingress" --format '{{range .Mounts}}{{if eq .Destination "/etc/nginx/messenger/snippets"}}{{println .Source}}{{end}}{{end}}' | grep -Fx "$snippets" >/dev/null \
    || die 'ingress is not using the configured snippet directory'

# This script only maintains the default (legacy) transport. It recreates
# replicas without the strict settings, so it must not run a forward switch,
# pending recovery or rollback against an enabled guarded deployment.
frame_gate=$(db -Atc "SELECT to_regclass('history.message_frame_gate') IS NOT NULL
    OR to_regprocedure('history.message_frame_enabled()') IS NOT NULL") || die 'cannot confirm message transport mode'
case "$frame_gate" in
    f) ;; # pre-v14
    t) [[ $(db -Atc 'SELECT history.message_frame_enabled()') == f ]] ||
        die 'guarded or unknown message transport mode; use the cold cutover runbook' ;;
    *) die 'cannot confirm message transport mode' ;;
esac

# #324 only ships the dormant Auth decision. An ordinary switch or
# rollback is not an activation/cutover procedure.
privacy_gate=$(db -Atc "SELECT to_regclass('auth.dm_policy_activation') IS NOT NULL
    OR to_regprocedure('auth.lock_dm_contact_writer(uuid)') IS NOT NULL
    OR EXISTS (SELECT FROM public.auth_schema_migrations WHERE version >= 5)") ||
    die 'cannot confirm DM policy activation state'
case "$privacy_gate" in
    f) ;;
    t) [[ $(db -Atc 'SELECT enabled FROM auth.dm_policy_activation WHERE singleton') == f ]] ||
        die 'active or unknown DM policy; ordinary release and rollback are disabled' ;;
    *) die 'cannot confirm DM policy activation state' ;;
esac

if [[ $1 == rollback ]]; then
    rollback
    exit
fi
if [[ -f $state/pending ]]; then
    if [[ -f $state/current && $(<"$state/current") == "$(<"$state/pending")" ]]; then
        recover_pending
    else
        die 'incomplete switch; run rollback before deploying again'
    fi
fi

sha=$2
[[ $sha =~ ^[a-f0-9]{40}$ ]] || die 'expected full lowercase Git SHA'
release=$(realpath -e "$3")
[[ -f $release/REVISION && $(<"$release/REVISION") == "$sha" && -x $release/migrate ]] || die 'release SHA or migrator missing'
candidate="$release/deploy/nginx/snippets/public-locations.conf"
[[ -s $candidate ]] || die 'release is missing the public Nginx snippet'
assetlinks="$release/deploy/staging-rootless/assetlinks-location.conf"
[[ -s $assetlinks ]] || die 'release is missing the staging Android association'
with_web=false
if [[ -e $release/web.zip || -e $release/web.digest ]]; then
    [[ -s $release/web.zip && -s $release/web.digest ]] || die 'incomplete staging web artifact'
    with_web=true
fi
if [[ $with_web == true ]]; then
    web_digest=$(<"$release/web.digest")
    [[ $web_digest =~ ^[a-f0-9]{64}$ ]] || die 'invalid web digest'
    printf '%s  %s\n' "$web_digest" "$release/web.zip" | sha256sum --status -c - || die 'web archive digest mismatch'
fi
backend_digest=
if [[ -e $release/backend.digest ]]; then
    backend_digest=$(<"$release/backend.digest")
    [[ $backend_digest =~ ^[a-f0-9]{64}$ ]] || die 'invalid backend digest'
fi
if [[ -f $state/current ]]; then
    current=$(<"$state/current")
    valid_ref "$current" || die 'invalid current release'
    active_backend_digest=
    if [[ -f $state/$current/backend.digest ]]; then
        active_backend_digest=$(<"$state/$current/backend.digest")
    fi
    if [[ $(<"$state/$current/REVISION") == "$sha" && $active_backend_digest == "$backend_digest" ]]; then
        if [[ $with_web == false ]]; then
            verify_runtime "$state/$current"
            printf 'STAGING_RESULT already_active %s %s\n' "$sha" "$current"
            exit 0
        fi
        if [[ -f $state/$current/web.release ]]; then
            active_web=$(<"$state/$current/web.release")
            if valid_web_release "$active_web" && [[ -f $web_root/$active_web/ARTIFACT_SHA256 ]]; then
                active_digest=$(<"$web_root/$active_web/ARTIFACT_SHA256")
                if [[ $active_digest == "sha256:$web_digest" ]] && verify_runtime "$state/$current"; then
                    confirm_web "$state/$current"
                    printf 'STAGING_RESULT already_active %s %s\n' "$sha" "$current"
                    exit 0
                fi
                log "staging web replacement for $sha: active $active_digest, requested sha256:$web_digest"
            fi
        fi
    fi
fi

# Future schema changes need their own compatibility review before deployment.
for service in auth history; do
    files=("$release/services/$service/migrations/"*.up.sql)
    case "$service:${#files[@]}:${files[-1]##*/}" in
        auth:5:000005_incoming_message_policy.up.sql|history:16:000016_group_links.up.sql) ;;
        *) die "unsupported $service migrations in release" ;;
    esac
done
before=$(schema)
case "$before" in
    [1-5]:false,[1-9]:false|[1-5]:false,10:false|[1-5]:false,11:false|[1-5]:false,12:false|[1-5]:false,13:false|[1-5]:false,14:false|[1-5]:false,15:false|[1-5]:false,16:false) ;;
    *) die "unexpected DB schema: $before" ;;
esac
verify_replica_ingress
redis_ready

run=$(mktemp -d "$state/rel.XXXXXXXX")
id=${run##*/}
mkdir "$run/previous" "$run/next"
if [[ $with_web == true ]]; then
    previous_web=$(readlink "$web_root/current") || previous_web=
    if probe_web "$previous_web"; then
        python3 "$tool_root/staging-web.py" confirm "$web_root" "$previous_web"
    else
        [[ -n ${current:-} && -f $state/$current/web.release ]] || die 'no confirmed web snapshot for recovery'
        confirmed_web=$(<"$state/$current/web.release")
        valid_web_ref "$confirmed_web" ||
            die 'invalid confirmed web snapshot reference'
        previous_web=$(python3 "$tool_root/staging-web.py" restore "$web_root" "$confirmed_web") ||
            die 'cannot restore confirmed web snapshot'
        log "web baseline failed smoke; rollback will use confirmed snapshot $previous_web"
    fi
    next_web=$(python3 "$tool_root/staging-web.py" install "$web_root" "$sha" "$web_digest" "$release/web.zip") \
        || die 'could not install staging web artifact'
    valid_web_release "$next_web" || die 'invalid prepared staging web release'
    printf '%s\n' "$previous_web" > "$run/previous/web.release"
    printf '%s\n' "$next_web" > "$run/next/web.release"
fi
install -m 0600 "$active_snippet" "$run/previous/public-locations.conf"
install -m 0600 "$candidate" "$run/next/public-locations.conf"
# Keep the stage-only endpoint in the same activation/rollback snapshot as
# public routing; the shared snippet and production ingress remain unchanged.
{ printf '\n'; cat "$assetlinks"; } >> "$run/next/public-locations.conf"
# Refuse ambiguous group policy before migrations or container switches.
render_public_snippet "$run/previous/public-locations.conf" >/dev/null ||
    die 'cannot prepare a privacy-safe rollback snapshot'
render_public_snippet "$run/next/public-locations.conf" require-group-reads >/dev/null ||
    die 'cannot prepare a privacy-safe release snapshot'
previous_revision=unknown
previous_replicas=1
if [[ -n ${current:-} ]]; then
    previous_replicas=$(chat_replicas "$state/$current") || die 'invalid previous Chat replica count'
fi
if [[ -f $state/current ]] && runtime_matches "$state/$current" &&
    { cmp -s "$state/$current/public-locations.conf" "$active_snippet" ||
      effective_snippet_matches "$state/$current"; }; then
    previous_revision=$(<"$state/$current/REVISION")
fi
if [[ $previous_replicas == 2 && $previous_revision == unknown ]]; then
    die 'cannot capture the verified two-replica rollback target'
fi
printf '%s\n' "$previous_revision" > "$run/previous/REVISION"
printf '%s\n' "$sha" > "$run/next/REVISION"
printf '%s\n' "$previous_replicas" > "$run/previous/chat.replicas"
printf '2\n' > "$run/next/chat.replicas"
if [[ -n $backend_digest ]]; then
    printf '%s\n' "$backend_digest" > "$run/next/backend.digest"
fi
if [[ $previous_revision != unknown && -f $state/$current/backend.digest ]]; then
    install -m 0600 "$state/$current/backend.digest" "$run/previous/backend.digest"
fi
previous_later=$(curl --silent --show-error --proto '=https' --max-time 5 \
    --output /dev/null --write-out '%{http_code}' "$url/later")
[[ $previous_later == 401 || $previous_later == 404 ]] || die 'unexpected /later baseline status'
printf '%s\n' "$previous_later" > "$run/previous/later.status"
printf '401\n' > "$run/next/later.status"
previous_receipts=$(curl --silent --show-error --proto '=https' --max-time 5 \
    --output /dev/null --write-out '%{http_code}' "$url/chats/00000000-0000-4000-8000-000000000001/receipts")
[[ $previous_receipts == 401 || $previous_receipts == 404 ]] || die 'unexpected chat receipts baseline status'
printf '%s\n' "$previous_receipts" > "$run/previous/receipts.status"
printf '401\n' > "$run/next/receipts.status"
for service in "${services[@]}"; do
    image="$project-$service:$sha"
    replicas=1
    if [[ $service == chat ]]; then replicas=$previous_replicas; fi
    previous=$(container_image "$service" "$replicas") || die "$service must have $replicas matching running container(s) to capture rollback"
    revision=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")
    [[ $revision == "$sha" ]] || die "$image has a missing or mismatched revision label"
    next=$(docker image inspect --format '{{.Id}}' "$image")
    printf '%s\n' "$previous" > "$run/previous/$service.image"
    printf '%s\n' "$next" > "$run/next/$service.image"
    docker image tag "$previous" "$project-cd-$service:$id-previous"
    docker image tag "$next" "$project-cd-$service:$id-next"
done
previous_send_interval=$(running_chat_setting WS_SEND_INTERVAL "$previous_replicas") || die 'cannot capture previous Chat send interval'
previous_send_burst=$(running_chat_setting WS_SEND_BURST "$previous_replicas") || die 'cannot capture previous Chat send burst'
next_send_interval=$(configured_chat_setting WS_SEND_INTERVAL) || die 'cannot resolve next Chat send interval'
next_send_burst=$(configured_chat_setting WS_SEND_BURST) || die 'cannot resolve next Chat send burst'
[[ $previous_send_burst =~ ^[0-9]+$ && $next_send_burst =~ ^[0-9]+$ ]] || die 'invalid Chat send burst'
write_overlay "$id-previous" "$previous_replicas" "$previous_send_interval" "$previous_send_burst" > "$run/previous/compose.yaml"
write_overlay "$id-next" 2 "$next_send_interval" "$next_send_burst" > "$run/next/compose.yaml"
"${compose[@]}" --file "$run/next/compose.yaml" config --quiet

if [[ $before != '5:false,16:false' ]]; then
    "${compose[@]}" exec -T --interactive=false postgres sh -ec \
        'exec pg_dump -Fc -U "$POSTGRES_USER" -d messenger_stage' > "$run/before-migration.dump"
    test -s "$run/before-migration.dump"
    "${compose[@]}" exec -T postgres pg_restore --list < "$run/before-migration.dump" > "$run/dump-contents.txt"
    log "saved DB dump at $run/before-migration.dump"
fi
log "applying migrations before switching services ($before)"
migrate "$release"

log "switching staging services to $sha"
switch_to "$id/next"
log "deployed $sha; rollback snapshot is $run/previous"
printf 'STAGING_RESULT deployed %s %s/next\n' "$sha" "$id"

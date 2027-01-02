#!/usr/bin/env python3
"""Exercise the actual staging snapshot/rollback shell with isolated runtime stubs.

Nginx/Compose runtime behavior is covered separately by test-staging-release.py.
This fixture checks the exact file bytes, marker and recovery pointers, including
a failure after v16 has become active but before its switch is committed.
"""
import hashlib
import pathlib
import subprocess
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = (ROOT / "deploy/staging-release.sh").read_text()
CURRENT = (ROOT / "deploy/nginx/snippets/public-locations.conf").read_bytes()
LEGACY = subprocess.check_output(
    ["git", "show", "6a337c08e5ef8cc518ff8359f58cac9563776fab:deploy/nginx/snippets/public-locations.conf"], cwd=ROOT
)
DENY = b"""# #354 privacy floor for pre-link History images (also used on recovery).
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
EFFECTIVE = LEGACY + b"\n" + DENY


def section(start, end):
    return SCRIPT[SCRIPT.index(f"\n{start}") + 1:SCRIPT.index(f"\n{end}")]


FUNCTIONS = "\n".join((
    section("chat_replicas() {", "running_containers() {"),
    section("atomic_copy() {", "write_overlay() {"),
    section("ingress_worker_generation() {", "migrate() {"),
    section("valid_ref() {", 'docker network inspect "$network"'),
))

STUBS = r"""
set -Eeuo pipefail
state=$1/state
snippets=$1/snippets
active_snippet=$snippets/public-locations.conf
marker_snippet=$snippets/release-marker.conf
overlay=$1/compose.release.yaml
root=$1
url=https://fixture.invalid
wss_probe=true
wss_credentials=$1/credentials
ingress=fixture-only
compose=(fixture_compose)
services=(auth chat history)
fail_confirm=no
fail_reload=no
fail_marker=no
undrained=no
die() { printf '%s\n' "$*" >&2; exit 1; }
log() { printf '%s\n' "$*"; }
runtime_matches() {
    local revision=$1 service selected
    shift
    if [[ $# == 0 ]]; then set -- "${services[@]}"; fi
    selected=$(sed -n 's/^# //p' "$revision/compose.yaml")
    for service in "$@"; do
        [[ $(<"$root/running-$service") == "$selected" ]] || return 1
    done
}
health() { true; }
redis_ready() { true; }
verify_replica_ingress() { true; }
https_status() { true; }
probe_assetlinks() { true; }
prepare_web_rollback() { true; }
activate_web() { true; }
confirm_web() { [[ $fail_confirm == no || $1 != "$state/rel.first/next" ]]; }
chat_configuration_matches() { runtime_matches "$1" chat; }
history_volume_mounted() { true; }
running_containers() { printf 'fixture-container\n'; }
fixture_compose() {
    [[ $1 == --file && $2 == "$overlay" ]] || return 1
    [[ $3 == config || $3 == up ]] || return 1
    [[ $3 == up ]] || return 0
    local selected service
    selected=$(sed -n 's/^# //p' "$overlay")
    for service in "$@"; do
        case "$service" in auth|history|chat)
            # Observe the boundary at the actual Compose start, not the
            # eventual on-disk snippet. The old History must never start
            # until a loaded deny-only generation has been proved.
            if [[ $service == history && $selected == a ]]; then
                if ! grep -Fqx 'location ^~ /groups/ {' "$root/live-public.conf" ||
                    grep -Fq 'location ~ ^/groups/' "$root/live-public.conf" ||
                    grep -q '^d ' "$root/live-generation" ||
                    ! cmp -s "$root/live-marker" "$root/observed-marker"; then
                    printf 'unsafe legacy History start\n' | tee -a "$root/events" >&2
                    return 1
                fi
            fi
            printf '%s\n' "$selected" > "$root/running-$service"
            printf 'up:%s:%s\n' "$service" "$selected" >> "$root/events"
        ;; esac
    done
}
docker() {
    [[ $1 == exec && $2 == fixture-only ]] || return 1
    if [[ $3 == sh ]]; then
        cat "$root/live-generation"
        return
    fi
    [[ $3 == wget ]] || return 1
    cp "$root/live-marker" "$root/observed-marker"
    sed -n 's/^return 200 "\([a-f0-9]\{64\}\)";$/\1/p' "$root/live-marker"
}
reload_ingress() {
    # Disk and running configuration are distinct. A reload that returns
    # success can still leave an older generation alive.
    local count previous
    [[ $fail_reload == no ]] || return 1
    ! grep -Fq invalid_staging_test_directive "$active_snippet" || return 1
    count=$(find "$root/reloads" -maxdepth 1 -name '*.conf' | wc -l)
    cp "$active_snippet" "$root/reloads/$count.conf"
    cp "$active_snippet" "$root/live-public.conf"
    if [[ $fail_marker == no ]]; then
        cp "$marker_snippet" "$root/live-marker"
    fi
    previous=$(grep '^w ' "$root/live-generation")
    printf 'm 1\nw %s 1\n' "$((100 + count + 1))" > "$root/live-generation"
    if [[ $undrained == yes ]]; then
        printf 'd %s\n' "${previous#* }" >> "$root/live-generation"
    fi
    printf 'reload:%s\n' "$count" >> "$root/events"
}
sleep() { :; }
"""


def digest(snapshot, snippet):
    files = ("public-locations.conf", "auth.image", "chat.image", "history.image", "chat.replicas")
    lines = "".join(
        f"{hashlib.sha256(snippet if name == 'public-locations.conf' else (snapshot / name).read_bytes()).hexdigest()}  {name}\n"
        for name in files
    )
    return hashlib.sha256(lines.encode()).hexdigest()


def snapshot(path, snippet, version):
    path.mkdir(parents=True)
    (path / "public-locations.conf").write_bytes(snippet)
    for service in ("auth", "chat", "history"):
        (path / f"{service}.image").write_text(f"{service}-{version}\n")
    (path / "chat.replicas").write_text("2\n")
    (path / "REVISION").write_text(version * 40 + "\n")
    (path / "compose.yaml").write_text(f"# {version}\n")
    (path / "later.status").write_text("401\n")
    (path / "receipts.status").write_text("401\n")
    (path / "marker").write_text(digest(path, snippet) + "\n")


def shell(work, code, expect=0):
    proc = subprocess.run(
        ["bash", "-c", STUBS + "\n" + FUNCTIONS + "\n" + code, "privacy-test", str(work)],
        text=True, capture_output=True, timeout=30,
    )
    assert proc.returncode == expect, (proc.returncode, proc.stdout, proc.stderr)
    return proc


def setup(work):
    state = work / "state"
    (work / "snippets").mkdir()
    (work / "reloads").mkdir()
    snapshot(state / "rel.old/next", LEGACY, "a")
    snapshot(state / "rel.first/previous", LEGACY, "a")
    snapshot(state / "rel.first/next", CURRENT, "b")
    (state / "current").write_text("rel.old/next\n")
    (work / "snippets/public-locations.conf").write_bytes(LEGACY)
    original = digest(state / "rel.old/next", LEGACY)
    (work / "snippets/release-marker.conf").write_text(f'return 200 "{original}";\n')
    (work / "live-public.conf").write_bytes(LEGACY)
    (work / "live-marker").write_bytes((work / "snippets/release-marker.conf").read_bytes())
    (work / "live-generation").write_text("m 1\nw 100 1\n")
    (work / "events").touch()
    for service in ("auth", "history", "chat"):
        (work / f"running-{service}").write_text("a\n")
    return state


def assert_recovered(work, state, pointer, count):
    assert (state / "current").read_text() == pointer + "\n"
    assert not (state / "pending").exists()
    assert (work / "snippets/public-locations.conf").read_bytes() == EFFECTIVE
    assert (state / "rel.first/previous/public-locations.conf").read_bytes() == LEGACY
    assert (state / "rel.old/next/public-locations.conf").read_bytes() == LEGACY
    assert (state / "rel.old/next/marker").read_text().strip() == digest(state / "rel.old/next", LEGACY)
    signature = digest(state / "rel.first/previous", EFFECTIVE)
    assert (work / "snippets/release-marker.conf").read_text() == f'return 200 "{signature}";\n'
    reloads = sorted((work / "reloads").glob("*.conf"))
    assert len(reloads) == count, reloads
    assert reloads[0].read_bytes() == CURRENT
    assert all(f.read_bytes() == EFFECTIVE for f in reloads[1:])
    events = (work / "events").read_text().splitlines()
    assert "unsafe legacy History start" not in events
    assert events.index("reload:1") < events.index("up:history:a")
    assert events.index("up:history:a") < events.index("reload:2")


def main():
    with tempfile.TemporaryDirectory(prefix="staging-privacy-group-read-") as temp:
        work = pathlib.Path(temp)
        newer = b"^/groups/(?:link|[^/]+/(?:link|join|messages(?:/search)?))$"
        older = b"^/groups/(?:link|[^/]+/(?:link|join))$"
        assert CURRENT.count(newer) == 1
        compatibility = CURRENT.replace(newer, older)
        (work / "new.conf").write_bytes(CURRENT)
        (work / "v16.conf").write_bytes(compatibility)
        for name, config in (("new.conf", CURRENT), ("v16.conf", compatibility)):
            out = shell(work, f'render_public_snippet "$root/{name}" require-routing')
            assert out.stdout.encode() == config
            out = shell(work, f'render_public_snippet "$root/{name}" deny-routing')
            assert DENY in out.stdout.encode() and older not in out.stdout.encode() and newer not in out.stdout.encode()
        shell(work, 'render_public_snippet "$root/new.conf" require-group-reads')
        shell(work, 'render_public_snippet "$root/v16.conf" require-group-reads', expect=1)
    with tempfile.TemporaryDirectory(prefix="staging-privacy-") as temp:
        work = pathlib.Path(temp)
        state = setup(work)
        shell(work, 'switch_to rel.first/next; verify_runtime "$state/rel.first/next"; rollback')
        assert_recovered(work, state, "rel.first/previous", 3)
        shell(work, 'verify_runtime "$state/rel.first/previous"')
        shell(work, 'verify_runtime "$state/rel.old/next"')
        # An actually protected snapshot remains exact; rendering is idempotent.
        shell(work, 'render_public_snippet "$state/rel.first/next/public-locations.conf" | cmp - "$state/rel.first/next/public-locations.conf"')
        shell(work, 'render_public_snippet "$active_snippet" | cmp - "$active_snippet"')
        shell(work, 'render_public_snippet "$state/rel.first/next/public-locations.conf" require-routing | cmp - "$state/rel.first/next/public-locations.conf"')
        shell(work, '! render_public_snippet "$state/rel.first/previous/public-locations.conf" require-routing')
        shell(work, '! render_public_snippet "$active_snippet" require-routing')
        # A manual drift and a stale/forged live marker must not count as a
        # verified active configuration even if the image IDs are unchanged.
        shell(work, 'printf "\\n# unexpected drift\\n" >> "$active_snippet"; ! effective_snippet_matches "$state/rel.old/next"')
        (work / "snippets/public-locations.conf").write_bytes(EFFECTIVE)
        (work / "live-marker").write_text('return 200 "incorrect";\n')
        shell(work, 'sleep() { :; }; ! verify_runtime "$state/rel.old/next"')
        (state / "rel.old/next/marker").write_text("0" * 64 + "\n")
        shell(work, '! verify_runtime "$state/rel.old/next"')
        # Any unrecognized group location must fail before a copy can replace
        # the active file. This is a negative control for a longer prefix.
        candidate = work / "ambiguous"
        candidate.mkdir()
        (candidate / "public-locations.conf").write_bytes(LEGACY + b"\nlocation = /groups/link { return 200; }\n")
        shell(work, '! install_public_snippet "$root/ambiguous"')
        assert (work / "snippets/public-locations.conf").read_bytes() == EFFECTIVE
        (candidate / "public-locations.conf").write_bytes(LEGACY + b"\nlocation /fixture { return 200; } location = /groups/link { return 200; }\n")
        shell(work, '! install_public_snippet "$root/ambiguous"')
        assert (work / "snippets/public-locations.conf").read_bytes() == EFFECTIVE

    with tempfile.TemporaryDirectory(prefix="staging-privacy-recovery-") as temp:
        work = pathlib.Path(temp)
        state = setup(work)
        shell(work, 'fail_confirm=yes; ! switch_to rel.first/next')
        assert_recovered(work, state, "rel.old/next", 4)
        shell(work, 'verify_runtime "$state/rel.old/next"')
        # Subsequent capture from a legacy current pointer must use the exact
        # effective bytes; a recovery does not strand a verified dual release.
        capture = section('if [[ -f $state/current ]] && runtime_matches "$state/$current" &&',
                          'if [[ $previous_replicas == 2 && $previous_revision == unknown ]]')
        shell(work, 'current=$(<"$state/current"); previous_revision=unknown\n' + capture +
              '\n[[ $previous_revision == aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ]]')
        # Prove the fixture detects the original defect: replacing the live
        # snippet with the raw old snapshot fails exact effective validation.
        (work / "snippets/public-locations.conf").write_bytes(LEGACY)
        shell(work, '! effective_snippet_matches "$state/rel.old/next"')
    with tempfile.TemporaryDirectory(prefix="staging-privacy-invalid-candidate-") as temp:
        work = pathlib.Path(temp)
        state = setup(work)
        shell(work, 'switch_to rel.first/next')
        (state / "pending").write_text("rel.first/next\n")
        (state / "current").write_text("rel.old/next\n")
        (work / "snippets/public-locations.conf").write_bytes(CURRENT + b"\ninvalid_staging_test_directive;\n")
        shell(work, 'recover_pending')
        assert_recovered(work, state, "rel.old/next", 4)

    for fault, mode in (
        (fault, mode) for fault in ("fail_reload", "fail_marker", "undrained") for mode in ("deploy", "recover")
    ):
        with tempfile.TemporaryDirectory(prefix="staging-privacy-fault-") as temp:
            work = pathlib.Path(temp)
            state = setup(work)
            shell(work, 'switch_to rel.first/next')
            shell(work, f'{fault}=yes; ! activate "$state/rel.first/previous" {mode}')
            events = (work / "events").read_text().splitlines()
            assert "up:history:a" not in events
            assert "unsafe legacy History start" not in events
            assert (work / "running-history").read_text() == "b\n"
            assert (work / "running-auth").read_text() == "b\n"
            assert (work / "running-chat").read_text() == "b\n"
            # Retry a genuine rollback after the injected barrier failure.
            shell(work, 'rollback')
            assert (work / "running-history").read_text() == "a\n"
            assert (work / "live-public.conf").read_bytes() == EFFECTIVE

    print("PASS: actual snapshot switch, rollback, failed activation/recovery, pre-History deny/loaded marker/worker drain and refusal controls; runtime stubs only")


if __name__ == "__main__":
    main()

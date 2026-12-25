"""Fail closed unless the running production components match the prepared QA bundle."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sys

from diagnostics import OperationError, ValidationError, run_checked

WEB_ROOT = Path("/var/lib/messenger/acme/production-web")
REVISION_LABEL = "org.opencontainers.image.revision"
CHAT_COUNTS = {"two": (2,), "rollback-preflight": (1, 2), "rollback-postflight": (1,)}
CHAT_DESCRIPTIONS = {
    "two": ", two Chat replicas",
    "rollback-preflight": ", remaining Chat replicas before rollback",
    "rollback-postflight": ", one Chat replica after rollback",
}


def docker(*args):
    return run_checked("Docker verification", ["docker", *args], capture_output=True, text=True).stdout.strip()


def require(condition, message):
    if not condition:
        raise ValidationError(message)


def verify(sha, digest, release, web_root, chat_check=None):
    digest = digest.removeprefix("sha256:")
    require(re.fullmatch(r"[a-f0-9]{40}", sha) and re.fullmatch(r"[a-f0-9]{64}", digest),
            "expected the full QA SHA and verified web artifact SHA-256")
    manifest = json.loads((release / "release-manifest.json").read_text())
    require(manifest["revision"] == (release / "REVISION").read_text().strip() == sha,
            "prepared release does not match the accepted SHA")
    for filename in ("images.env", "web.zip"):
        with (release / filename).open("rb") as source:
            checksum = hashlib.file_digest(source, "sha256").hexdigest()
        require(checksum == manifest["files"][filename], f"prepared {filename} differs from its manifest")
        if filename == "web.zip":
            require(checksum == digest, "prepared web.zip differs from the accepted web artifact")

    current = web_root / "current"
    active = current.resolve(strict=True)
    require(current.is_symlink() and active.parent == (web_root / "releases").resolve(strict=True)
            and re.fullmatch(rf"{sha}-{digest}(?:~[a-z0-9_]+)?", active.name)
            and (active / "app" / "index.html").is_file()
            and (active / "REVISION").read_text().strip() == sha
            and (active / "ARTIFACT_SHA256").read_text().strip() == "sha256:" + digest,
            "active web release does not match the accepted SHA and artifact")

    images = dict(line.split("=", 1) for line in (release / "images.env").read_text().splitlines())
    compose = ("compose", "--project-name", "messenger-production",
               "--env-file", str(Path.home() / "messenger-production" / "secrets.env"),
               "--env-file", str(release / "images.env"), "-f", str(Path(__file__).with_name("compose.yaml")))
    # The ordinary production Compose and update steps are legacy-only.
    # This local owner query reads no application content or secret values.
    def query(statement):
        return docker(*compose, "exec", "-T", "postgres", "sh", "-ec",
                      'test "$POSTGRES_DB" = messenger_production; '
                      'exec psql -XAt -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "$1"',
                      "sh", statement)

    installed = query("SELECT to_regclass('history.message_frame_gate') IS NOT NULL "
                      "OR to_regprocedure('history.message_frame_enabled()') IS NOT NULL")
    require(installed == "f" or (installed == "t" and query("SELECT history.message_frame_enabled()") == "f"),
            "guarded or unknown message transport mode; use the cold cutover runbook")
    policy = query("SELECT to_regclass('auth.dm_policy_activation') IS NOT NULL "
                   "OR to_regprocedure('auth.lock_dm_contact_writer(uuid)') IS NOT NULL "
                   "OR EXISTS (SELECT FROM public.auth_schema_migrations WHERE version >= 5)")
    require(policy == "f" or (policy == "t" and
            query("SELECT enabled FROM auth.dm_policy_activation WHERE singleton") == "f"),
            "active or unknown DM policy; ordinary release and rollback are disabled")
    service_counts = {"auth": (1,), "history": (1,)}
    if chat_check is not None:
        service_counts["chat"] = CHAT_COUNTS[chat_check]
    for service, counts in service_counts.items():
        ref = images[service.upper() + "_IMAGE"]
        require(re.fullmatch(rf"ghcr\.io/messenger-go-team/messenger-{service}@sha256:[a-f0-9]{{64}}", ref),
                f"{service}: expected a pinned image digest")
        expected, revision = docker("image", "inspect", "--format",
                                    '{{.Id}} {{index .Config.Labels "' + REVISION_LABEL + '"}}', ref).split(maxsplit=1)
        require(revision == sha, f"{service}: OCI image revision differs from the accepted SHA")
        running = docker(*compose, "ps", "--status", "running", "-q", service).splitlines()
        allowed = " or ".join(map(str, counts))
        require(len(running) in counts, f"{service}: expected {allowed} running container(s)")
        if service == "chat" and chat_check == "rollback-postflight":
            # A stopped or restarting extra replica must not survive the scale-down.
            selected = docker(*compose, "ps", "-a", "-q", service).splitlines()
            require(selected == running, "chat: expected only the one running container after rollback")
        for container in running:
            actual = docker("inspect", "--format", "{{.Image}}", container)
            require(actual == expected, f"{service}: running container differs from the pinned image")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sha")
    parser.add_argument("web_artifact_digest")
    parser.add_argument("release_dir", type=Path)
    chat = parser.add_mutually_exclusive_group()
    chat.add_argument("--include-chat", dest="chat_check", action="store_const", const="two",
                      help="verify the normal two-replica release")
    chat.add_argument("--rollback-chat-preflight", dest="chat_check", action="store_const",
                      const="rollback-preflight", help="verify one or two running legacy replicas before scale-down")
    chat.add_argument("--rollback-chat-postflight", dest="chat_check", action="store_const",
                      const="rollback-postflight", help="verify exactly one legacy replica after scale-down")
    args = parser.parse_args()
    try:
        verify(args.sha, args.web_artifact_digest, args.release_dir, WEB_ROOT, args.chat_check)
    except (OperationError, ValidationError) as error:
        sys.exit(f"production release verification: {error}")
    except (OSError, ValueError, KeyError, TypeError):
        sys.exit("production release verification: missing or invalid release metadata")
    print(f"Production: active web, Auth and History{CHAT_DESCRIPTIONS.get(args.chat_check, '')} match {args.sha}")


if __name__ == "__main__":
    main()

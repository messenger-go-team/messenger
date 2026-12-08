#!/usr/bin/env python3
"""Verify a release bundle and fetch its pinned images for production."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import subprocess
import sys
import tempfile

from diagnostics import OperationError, ValidationError, run_checked


def ci_metadata(revision):
    helper = Path(__file__).resolve().parents[1] / "staging-ssh-receiver.sh"
    script = r'''set -euo pipefail
source "$1"
sha=$2
repo=messenger-go-team/messenger
github() { curl -fsS --proto '=https' --max-time 20 --retry 2 -H 'Cache-Control: no-cache' "https://api.github.com/repos/$repo/$1"; }
runs=$(staging_ci_runs "$sha" "$repo") || exit 21
read -r go_run go_attempt frontend_run frontend_attempt <<< "$runs"
backend_attempt=$(staging_backend_attempt "$go_run" "$go_attempt" "$sha") || exit 22
backend=$(staging_artifact_metadata "$go_run" "staging-backend-$sha-attempt-$backend_attempt") || exit 23
frontend=$(staging_artifact_metadata "$frontend_run" "web-dist-$sha-attempt-$frontend_attempt") || exit 24
printf '%s\n%s\n%s\n' "$runs" "$backend" "$frontend"
'''
    try:
        return subprocess.run(["bash", "-c", script, "verify-ci", str(helper), revision],
            capture_output=True, text=True, check=True).stdout.splitlines()
    except subprocess.CalledProcessError as error:
        stage = {21: "CI run selection", 22: "backend publication selection",
                 23: "backend artifact metadata", 24: "frontend artifact metadata"}.get(error.returncode, "CI metadata helper")
        raise OperationError(f"{stage} failed (exit {error.returncode})") from None
    except OSError as error:
        raise OperationError(f"CI metadata helper could not start ({type(error).__name__})") from None


def copy_migrations(repository, revision, destination):
    paths = run_checked("list Git migrations",
        ["git", "-C", str(repository), "ls-tree", "-r", "-z", "--name-only", revision, "--",
         "services/auth/migrations", "services/history/migrations"],
        capture_output=True,
    ).stdout.split(b"\0")
    counts = {"auth": 0, "history": 0}
    for raw in paths:
        if not raw:
            continue
        name = raw.decode("utf-8")
        match = re.fullmatch(r"services/(auth|history)/migrations/[A-Za-z0-9_]+\.(up|down)\.sql", name)
        if not match:
            raise ValidationError("unexpected migration path")
        content = run_checked(f"read {match.group(1)} migration", ["git", "-C", str(repository), "show", f"{revision}:{name}"],
            capture_output=True).stdout
        if not content or len(content) > 1024 * 1024:
            raise ValidationError("invalid migration size")
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
        counts[match.group(1)] += 1
    if not all(counts.values()):
        raise ValidationError("missing migration files")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("revision")
    parser.add_argument("backend", type=Path)
    parser.add_argument("backend_digest")
    parser.add_argument("web", type=Path)
    parser.add_argument("web_digest")
    parser.add_argument("output", type=Path, help="new release directory")
    parser.add_argument("--repository", type=Path, default=Path(__file__).resolve().parents[2],
                        help="Git repository containing the requested commit")
    args = parser.parse_args()
    if pwd.getpwuid(os.getuid()).pw_name != "messenger-production":
        parser.error("run as messenger-production")
    if args.output.exists() or args.output.is_symlink():
        parser.error("output directory already exists")
    if not re.fullmatch(r"[0-9a-f]{40}", args.revision):
        parser.error("revision must be a full lowercase commit SHA")

    selected_ci = ci_metadata(args.revision)
    if len(selected_ci) != 3:
        raise ValidationError("could not verify CI metadata")
    backend_meta, frontend_meta = selected_ci[1].split(), selected_ci[2].split()
    if len(backend_meta) != 3 or len(frontend_meta) != 3 or backend_meta[1] != args.backend_digest or frontend_meta[1] != args.web_digest:
        raise ValidationError("artifact digest differs from verified CI metadata")

    docker = ["/opt/messenger-production-rootless/bin/docker", "--host", f"unix:///run/user/{os.getuid()}/docker.sock"]
    environment = os.environ.copy()
    for key in ("DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"):
        environment.pop(key, None)
    verifier = Path(__file__).with_name("verify-bundle.py")
    with tempfile.TemporaryDirectory(prefix=".production-release-", dir=args.output.parent) as temp:
        temp_path = Path(temp)
        shutil.copyfile(args.backend, temp_path / "backend.zip")
        shutil.copyfile(args.web, temp_path / "web.zip")
        try:
            verification = subprocess.run(
                [sys.executable, str(verifier), args.revision, str(temp_path / "backend.zip"), args.backend_digest,
                 str(temp_path / "web.zip"), args.web_digest, "--output", str(temp_path / "binaries")],
                capture_output=True, text=True, check=True,
            )
        except subprocess.CalledProcessError as error:
            stage = {11: "backend artifact digest", 12: "web artifact digest",
                     13: "backend bundle unpack"}.get(error.returncode, "release artifact verification")
            if error.returncode == 13:
                match = re.fullmatch(r"backend bundle unpack failed \(exit -?[0-9]+; ([a-z ]+)\)\s*", error.stderr or "")
                reasons = {"unexpected archive contents", "invalid archive entry", "duplicate manifest field",
                           "invalid manifest fields", "revision mismatch", "invalid image digests",
                           "invalid binary checksums", "binary checksum mismatch", "invalid or unreadable archive"}
                if match and match.group(1) in reasons:
                    stage += f" ({match.group(1)})"
            raise OperationError(f"{stage} failed (exit {error.returncode})") from None
        except OSError as error:
            raise OperationError(f"release artifact verifier could not start ({type(error).__name__})") from None
        (temp_path / "backend.zip").unlink()
        images = {}
        for line in verification.stdout.splitlines():
            service, reference = line.split()
            if service == "web":
                continue
            expected = rf"ghcr\.io/messenger-go-team/messenger-{service}@sha256:[0-9a-f]{{64}}"
            if service not in ("auth", "chat", "history") or service in images or not re.fullmatch(expected, reference):
                raise ValidationError("unexpected image reference")
            images[service] = reference
        if set(images) != {"auth", "chat", "history"}:
            raise ValidationError("incomplete image set")

        copy_migrations(args.repository, args.revision, temp_path)

        with (temp_path / "web.zip").open("rb") as archive:
            if hashlib.file_digest(archive, "sha256").hexdigest() != args.web_digest.removeprefix("sha256:"):
                raise ValidationError("web archive changed after verification")

        for service, reference in images.items():
            run_checked(f"pull {service} image", docker + ["pull", "--platform", "linux/amd64", reference], env=environment,
                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            inspected = run_checked(f"inspect {service} image", docker + ["image", "inspect", "--format",
                '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}', reference],
                env=environment, capture_output=True, text=True)
            if inspected.stdout.strip() != f"linux/amd64 {args.revision}":
                raise ValidationError(f"image revision or platform mismatch: {service}")
        if ci_metadata(args.revision) != selected_ci:
            raise ValidationError("CI or artifact metadata changed during preparation")
        with (temp_path / "images.env").open("x") as output:
            for service in ("auth", "chat", "history"):
                output.write(f"{service.upper()}_IMAGE={images[service]}\n")
        (temp_path / "images.env").chmod(0o600)
        (temp_path / "REVISION").write_text(args.revision + "\n")
        checksums = {}
        for path in sorted(temp_path.rglob("*")):
            if path.is_file():
                with path.open("rb") as source:
                    checksums[path.relative_to(temp_path).as_posix()] = hashlib.file_digest(source, "sha256").hexdigest()
        (temp_path / "release-manifest.json").write_text(json.dumps({"revision": args.revision, "files": checksums}) + "\n")
        # A rename within the parent publishes the complete image set atomically.
        os.rename(temp_path, args.output)
    print(f"verified production images prepared for {args.revision}")


def cli():
    try:
        main()
    except OperationError as error:
        print(f"production image preparation failed: {error}", file=sys.stderr)
        sys.exit(1)
    except ValidationError as error:
        print(f"production image preparation failed: {error}", file=sys.stderr)
        sys.exit(1)
    except (OSError, ValueError):
        print("production image preparation failed: invalid release data or file access", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    cli()

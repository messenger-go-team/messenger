#!/usr/bin/env python3
"""Verify CI artifacts against independently obtained GitHub artifact digests."""

import argparse
import hashlib
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


def sha256_file(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def unpack_reason(stderr):
    # Archive names and subprocess diagnostics are untrusted, so emit only
    # fixed categories rather than echoing them into logs.
    reasons = {
        "expected exactly one manifest": "unexpected archive contents",
        "invalid archive entry": "invalid archive entry",
        "duplicate manifest field": "duplicate manifest field",
        "invalid manifest fields": "invalid manifest fields",
        "manifest revision differs": "revision mismatch",
        "invalid image digests": "invalid image digests",
        "invalid binary checksums": "invalid binary checksums",
        "binary checksum mismatch": "binary checksum mismatch",
    }
    return next((reason for marker, reason in reasons.items() if marker in (stderr or "")), "invalid or unreadable archive")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("revision", help="full commit SHA from the accepted CI runs")
    parser.add_argument("backend", type=Path, help="backend ZIP downloaded from GitHub Actions")
    parser.add_argument("backend_digest", help="sha256 digest from GitHub Actions artifact metadata")
    parser.add_argument("web", type=Path, help="web ZIP downloaded from GitHub Actions")
    parser.add_argument("web_digest", help="sha256 digest from GitHub Actions artifact metadata")
    parser.add_argument("--output", type=Path, help="new directory for verified binaries")
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9a-f]{40}", args.revision):
        parser.error("revision must be a full lowercase commit SHA")
    for label, path, digest, failure_code in (("backend", args.backend, args.backend_digest, 11),
                                               ("web", args.web, args.web_digest, 12)):
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
            parser.error("artifact digest must be a lowercase sha256 digest")
        try:
            actual = sha256_file(path)
        except OSError as error:
            parser.exit(14, f"{label} artifact could not be read ({type(error).__name__})\n")
        if actual != digest.removeprefix("sha256:"):
            parser.exit(failure_code, f"{label} artifact digest mismatch\n")

    verifier = Path(__file__).resolve().parents[1] / "staging-backend.py"
    with tempfile.TemporaryDirectory(prefix="production-bundle-") as temporary:
        try:
            result = subprocess.run(
                [sys.executable, str(verifier), "unpack", args.revision, temporary, str(args.backend.resolve())],
                check=True,
                text=True,
                capture_output=True,
            )
        except subprocess.CalledProcessError as error:
            parser.exit(13, f"backend bundle unpack failed (exit {error.returncode}; {unpack_reason(error.stderr)})\n")
        except OSError:
            parser.exit(13, "backend bundle unpack could not start\n")
        if args.output is not None:
            args.output.mkdir(mode=0o700)
            try:
                for name in ("migrate", "staging-wss-probe"):
                    shutil.copy2(Path(temporary) / name, args.output / name)
            except OSError:
                shutil.rmtree(args.output)
                raise
        for line in result.stdout.splitlines():
            service, digest = line.split()
            print(f"{service} ghcr.io/messenger-go-team/messenger-{service}@{digest}")
    print(f"web {args.web_digest}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError):
        print("release artifact file verification failed", file=sys.stderr)
        sys.exit(14)

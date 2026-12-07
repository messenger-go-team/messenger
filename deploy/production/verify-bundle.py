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
    for path, digest in ((args.backend, args.backend_digest), (args.web, args.web_digest)):
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
            parser.error("artifact digest must be a lowercase sha256 digest")
        if sha256_file(path) != digest.removeprefix("sha256:"):
            parser.exit(1, f"artifact digest mismatch: {path.name}\n")

    verifier = Path(__file__).resolve().parents[1] / "staging-backend.py"
    with tempfile.TemporaryDirectory(prefix="production-bundle-") as temporary:
        result = subprocess.run(
            [sys.executable, str(verifier), "unpack", args.revision, temporary, str(args.backend.resolve())],
            check=True,
            text=True,
            capture_output=True,
        )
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
    main()

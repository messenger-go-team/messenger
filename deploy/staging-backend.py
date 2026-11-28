"""Write and verify the Go CI artifact manifest for one staging commit."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import stat
from zipfile import BadZipFile, ZipFile


SERVICES = ("auth", "chat", "history")
BINARIES = ("migrate", "staging-wss-probe")
MANIFEST = "manifest.json"
BINARY_LIMIT = 64 * 1024 * 1024


def image_digest(value):
    return isinstance(value, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", value)


def checksum(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate manifest field")
    return result


def write_manifest(sha, directory, digests):
    images = dict(zip(SERVICES, digests, strict=True))
    if not all(map(image_digest, images.values())):
        raise ValueError("invalid image digest")
    binaries = {}
    for name in BINARIES:
        binary = directory / name
        if not 0 < binary.stat().st_size <= BINARY_LIMIT:
            raise ValueError(f"invalid binary size: {name}")
        binaries[name] = checksum(binary)
    manifest = {"revision": sha, "images": images, "binaries": binaries}
    (directory / MANIFEST).write_text(json.dumps(manifest) + "\n", encoding="ascii")


def unpack(sha, directory, archive):
    with ZipFile(archive) as bundle:
        names = bundle.namelist()
        if sorted(names) != sorted((*BINARIES, MANIFEST)):
            raise ValueError("expected exactly one manifest and both binaries")
        for entry in bundle.infolist():
            limit = 4096 if entry.filename == MANIFEST else BINARY_LIMIT
            kind = stat.S_IFMT(entry.external_attr >> 16)
            if kind not in (0, stat.S_IFREG) or not 0 < entry.file_size <= limit:
                raise ValueError(f"invalid archive entry: {entry.filename}")

        manifest = json.loads(bundle.read(MANIFEST), object_pairs_hook=unique_fields)
        if not isinstance(manifest, dict) or set(manifest) != {"revision", "images", "binaries"}:
            raise ValueError("invalid manifest fields")
        if manifest["revision"] != sha:
            raise ValueError("manifest revision differs from requested SHA")
        images, binaries = manifest["images"], manifest["binaries"]
        if not isinstance(images, dict) or set(images) != set(SERVICES) or not all(map(image_digest, images.values())):
            raise ValueError("invalid image digests")
        if not isinstance(binaries, dict) or set(binaries) != set(BINARIES):
            raise ValueError("invalid binary checksums")
        # The archive controls bytes, while the destination names and modes are fixed.
        for name in BINARIES:
            binary = directory / name
            with bundle.open(name) as source, binary.open("xb") as target:
                shutil.copyfileobj(source, target)
            if checksum(binary) != binaries[name]:
                raise ValueError(f"binary checksum mismatch: {name}")
        for name in BINARIES:
            (directory / name).chmod(0o500)
    for service in SERVICES:
        print(service, images[service])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("manifest", "unpack"))
    parser.add_argument("sha")
    parser.add_argument("directory", type=Path)
    parser.add_argument("args", nargs="+")
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9a-f]{40}", args.sha):
        parser.error("expected a full lowercase SHA")
    try:
        if args.mode == "manifest":
            write_manifest(args.sha, args.directory, args.args)
        elif len(args.args) == 1:
            unpack(args.sha, args.directory, Path(args.args[0]))
        else:
            parser.error("unpack expects one ZIP path")
    except (OSError, ValueError, RuntimeError, BadZipFile) as error:
        parser.exit(1, f"staging backend bundle: {error}\n")


if __name__ == "__main__":
    main()

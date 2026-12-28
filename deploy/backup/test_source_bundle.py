import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

import source_bundle


class SourceBundleTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.pg_restore = self.root / "fixture-pg-restore"
        self.pg_restore.write_text(
            "#!/usr/bin/env python3\n"
            "import pathlib, sys\n"
            "assert sys.argv[1:3] == ['--exit-on-error', '--file=/dev/null']\n"
            "assert pathlib.Path(sys.argv[3]).read_bytes() == b'PGDMP synthetic-data-only'\n"
        )
        self.pg_restore.chmod(0o700)
        self.dump = self.root / "source.dump"
        self.write_private(self.dump, b"PGDMP synthetic-data-only")
        self.attachments = self.root / "files.tar.gz"
        self.make_attachment()
        self.meta = self.root / "meta.json"
        self.out = self.root / "first.tar"
        self.sha = "a" * 40
        self.metadata = {
            "backup_id": "20261221T131500Z-1234567890abcdef",
            "snapshot_at": "2026-12-21T13:15:00Z",
            "app_sha": self.sha,
            "config_sha": "b" * 40,
            "runtime": {
                "postgres_version": "18.7",
                "auth_schema": 3,
                "history_schema": 11,
                "component_shas": {
                    "auth": self.sha, "history": self.sha, "chat": [self.sha, self.sha],
                    "web": self.sha,
                },
            },
            "release": {"id": "test-release", "manifest_sha256": "c" * 64},
            "config_checksums": {"nginx/proxy.conf": "d" * 64},
        }
        self.write_meta()

    def make_attachment(self, name="./chat/attachment", kind=tarfile.REGTYPE):
        content = b"synthetic attachment"
        raw = io.BytesIO()
        with tarfile.open(fileobj=raw, mode="w", format=tarfile.USTAR_FORMAT) as archive:
            root = tarfile.TarInfo(".")
            root.type = tarfile.DIRTYPE
            archive.addfile(root)
            member = tarfile.TarInfo(name)
            member.type = kind
            if kind == tarfile.REGTYPE:
                member.size = len(content)
                archive.addfile(member, io.BytesIO(content))
            else:
                member.linkname = "/outside"
                archive.addfile(member)
        self.write_private(self.attachments, gzip.compress(raw.getvalue(), mtime=0))

    @staticmethod
    def write_private(path, data):
        import os

        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as target:
            target.write(data)

    def write_meta(self):
        self.write_private(self.meta, json.dumps(self.metadata).encode())

    def build(self, output=None):
        return source_bundle.build(self.meta, self.dump, self.attachments, output or self.out,
                                   pg_restore=self.pg_restore)

    def test_effective_config_producer_feeds_strict_bundle_packaging(self):
        import active_config
        from types import SimpleNamespace
        from test_active_config import ComposeFixture

        # Test the actual producer and consumer together. Only the unrelated
        # Nginx attestation and Docker calls are synthetic.
        fixture_home = tempfile.TemporaryDirectory(dir=Path.home())
        self.addCleanup(fixture_home.cleanup)
        compose = ComposeFixture(Path(fixture_home.name))
        with patch.object(active_config, "verify_nginx", return_value="b" * 64):
            sums = active_config.active_checksums(
                SimpleNamespace(tool=("docker",)), compose.rows, None, 0,
                run=compose.run, edge=lambda _deadline: ("c" * 64, "d" * 64),
            )
        self.assertEqual(set(sums), {"compose/01.yaml", "compose/02.yaml", "compose/effective-settings.json",
                                     "nginx/inner-effective.conf", "nginx/edge-effective.conf",
                                     "nginx/edge-image.json"})
        self.metadata["config_checksums"] = sums
        self.write_meta()
        raw = io.BytesIO()
        with source_bundle.prepare_bundle(self.meta, self.dump, self.attachments,
                                          pg_restore=self.pg_restore) as write:
            self.assertEqual(write(raw)["config_checksums"], sums)
        self.build()
        self.assertEqual(raw.getvalue(), self.out.read_bytes())
        self.metadata["config_checksums"] = {name.removesuffix(".conf").removesuffix(".json"): val
                                            for name, val in sums.items() if name.startswith("nginx/")}
        self.write_meta()
        with self.assertRaisesRegex(source_bundle.BundleError, "invalid configuration hash reference"):
            self.build(self.root / "old-names.tar")

    def test_exact_manifest_contents_hashes_permissions_and_determinism(self):
        m = self.build()
        second = self.root / "second.tar"
        self.build(second)
        self.assertEqual(self.out.read_bytes(), second.read_bytes())
        self.assertEqual(self.out.stat().st_mode & 0o777, 0o600)
        with tarfile.open(self.out) as t:
            self.assertEqual(t.getnames(), ["postgres.dump", "attachments.tar.gz", "manifest.json"])
            self.assertEqual(json.load(t.extractfile("manifest.json")), m)
            for name, file in [("postgres.dump", self.dump), ("attachments.tar.gz", self.attachments)]:
                raw = t.extractfile(name).read()
                self.assertEqual(raw, file.read_bytes())
                self.assertEqual(m["payloads"][name], {
                    "sha256": hashlib.sha256(raw).hexdigest(), "size_bytes": len(raw),
                })
            self.assertTrue(all(x.mode == 0o600 for x in t))

    def test_outer_pax_large_payload_header_is_deterministic(self):
        # Serialize just the header; a bag of zeros/sparse 9 GiB file is unnecessary.
        size = 9 * 1024**3
        entry = source_bundle.info("attachments.tar.gz", size)
        fmt = source_bundle.OUTER_ARCHIVE_FORMAT
        header = entry.tobuf(fmt)
        self.assertEqual(header, source_bundle.info("attachments.tar.gz", size).tobuf(fmt))
        self.assertLessEqual(len(header), 2048)
        self.assertIn(f"size={size}\n".encode(), header)
        with tarfile.open(fileobj=io.BytesIO(header), mode="r:") as archive:
            decoded = archive.next()
            self.assertEqual(decoded.name, "attachments.tar.gz")
            self.assertEqual(decoded.size, size)
            self.assertEqual(decoded.mode, 0o600)
            self.assertEqual(decoded.mtime, 0)

    def test_invalid_metadata_does_not_publish(self):
        for name, value in [("snapshot_at", "2026-12-21T13:15:00+00:00"),
                            ("backup_id", "20261221T131501Z-1234567890abcdef"),
                            ("config_sha", "abc"),
                            ("password", "do-not-read")]:
            with self.subTest(field=name):
                old = dict(self.metadata)
                self.metadata[name] = value
                self.write_meta()
                with self.assertRaises(source_bundle.BundleError):
                    self.build()
                self.metadata = old
        self.assertFalse(self.out.exists())

    def test_duplicate_fields_and_mixed_runtime_rejected(self):
        self.meta.write_text('{"snapshot_at":1,"snapshot_at":2}')
        with self.assertRaisesRegex(source_bundle.BundleError, "duplicate"):
            self.build()
        self.metadata["runtime"]["component_shas"]["chat"][1] = "e" * 40
        self.write_meta()
        with self.assertRaisesRegex(source_bundle.BundleError, "runtime"):
            self.build()

    def test_invalid_dump_and_attachment_trailer_do_not_publish(self):
        saved = self.dump.read_bytes()
        self.dump.write_bytes(b"plain SQL")
        with self.assertRaisesRegex(source_bundle.BundleError, "PostgreSQL"):
            self.build()
        self.dump.write_bytes(saved)
        self.attachments.write_bytes(self.attachments.read_bytes()[:-4])
        with self.assertRaises(source_bundle.BundleError):
            self.build()
        self.assertFalse(self.out.exists())

    def test_dump_validation_tool_failure_and_timeout_fail_closed(self):
        for content, pattern, deadline in (
            ("raise SystemExit(1)", "read completely", 5),
            ("import time; time.sleep(20)", "exceeded its deadline", 0.1),
        ):
            with self.subTest(pattern=pattern):
                self.pg_restore.write_text("#!/usr/bin/env python3\n" + content + "\n")
                with self.assertRaisesRegex(source_bundle.BundleError, pattern):
                    source_bundle.build(self.meta, self.dump, self.attachments, self.out,
                                        pg_restore=self.pg_restore,
                                        validation_timeout_seconds=deadline)
                self.assertFalse(self.out.exists())
        with self.assertRaisesRegex(source_bundle.BundleError, "could not be started"):
            source_bundle.build(self.meta, self.dump, self.attachments, self.out,
                                pg_restore=self.root / "missing")
        self.assertFalse(self.out.exists())

    def test_real_postgres_rejects_truncated_data_despite_readable_toc(self):
        if os.geteuid() == 0 or shutil.which("pg_config") is None:
            self.skipTest("an unprivileged user and PostgreSQL toolchain are required")
        bin_dir = Path(subprocess.check_output(["pg_config", "--bindir"], text=True).strip())
        if not all((bin_dir / name).is_file()
                   for name in ("initdb", "pg_ctl", "psql", "pg_dump", "pg_restore")):
            self.skipTest("PostgreSQL server and client binaries are required")
        data = self.root / "pg"
        log = self.root / "postgres.log"

        def run(*argv, **kw):
            return subprocess.run([bin_dir / argv[0], *argv[1:]], timeout=30, **kw)

        run("initdb", "-D", data, "--auth=trust", "--no-locale", check=True, capture_output=True)
        run("pg_ctl", "-D", data, "-l", log, "-o", f"-h '' -k '{self.root}'", "-w", "start",
            check=True, capture_output=True)
        self.addCleanup(run, "pg_ctl", "-D", data, "-m", "fast", "-w", "stop",
                        check=True, capture_output=True)
        conn = ("-h", self.root, "-d", "postgres")
        run("psql", *conn, "-v", "ON_ERROR_STOP=1", "-qc",
            "CREATE TABLE witness AS SELECT md5(i::text) AS t FROM generate_series(1,10000) i",
            check=True, capture_output=True)
        run("pg_dump", *conn, "--format=custom", "--file", self.dump, check=True, capture_output=True)
        real_restore = bin_dir / "pg_restore"
        source_bundle.build(self.meta, self.dump, self.attachments, self.out, pg_restore=real_restore)
        self.assertTrue(self.out.is_file())
        raw = self.dump.read_bytes()
        self.dump.write_bytes(raw[:len(raw) // 2])
        run("pg_restore", "--list", self.dump, check=True, capture_output=True)
        bad = self.root / "corrupt.tar"
        with self.assertRaisesRegex(source_bundle.BundleError, "read completely"):
            source_bundle.build(self.meta, self.dump, self.attachments, bad, pg_restore=real_restore)
        self.assertFalse(bad.exists())

    def test_invalid_deflate_does_not_publish(self):
        # gzip header, reserved DEFLATE block type, placeholder trailer.
        self.attachments.write_bytes(bytes.fromhex("1f8b0800000000000000070000000000000000"))
        with self.assertRaisesRegex(source_bundle.BundleError, "gzip tar"):
            self.build()
        self.assertFalse(self.out.exists())

    def test_tar_requires_end_markers(self):
        self.attachments.write_bytes(gzip.compress(gzip.decompress(self.attachments.read_bytes())[:1536]))
        with self.assertRaisesRegex(source_bundle.BundleError, "tar end marker"):
            self.build()
        self.assertFalse(self.out.exists())

    def test_traversal_and_link_tar_entries_rejected(self):
        for name, kind in [("../outside", tarfile.REGTYPE), ("/outside", tarfile.REGTYPE),
                           ("file", tarfile.SYMTYPE)]:
            with self.subTest(name=name, kind=kind):
                self.make_attachment(name, kind)
                with self.assertRaisesRegex(source_bundle.BundleError, "archive entry"):
                    self.build()
        self.assertFalse(self.out.exists())

    def test_no_overwrite_symlink_input_or_public_directory(self):
        self.out.write_bytes(b"previous")
        with self.assertRaises(FileExistsError):
            self.build()
        self.assertEqual(self.out.read_bytes(), b"previous")
        self.assertFalse(list(self.root.glob(".source-bundle-*")))
        public = self.root / "public"
        public.mkdir(mode=0o755)
        with self.assertRaisesRegex(source_bundle.BundleError, "private"):
            self.build(public / "plain.tar")
        symlink = self.root / "link"
        symlink.symlink_to(self.dump)
        with self.assertRaises(OSError):
            source_bundle.build(self.meta, symlink, self.attachments, self.root / "other.tar")

    def test_group_other_readability_rejected_for_all_inputs(self):
        for path in (self.meta, self.dump, self.attachments):
            with self.subTest(path=path.name):
                path.chmod(0o640)
                with self.assertRaisesRegex(source_bundle.BundleError, "inputs must be private"):
                    self.build()
                self.assertFalse(self.out.exists())
                path.chmod(0o600)

    def test_rejects_nonowner_plaintext_input(self):
        from unittest.mock import patch

        owner = self.dump.stat().st_uid
        real_fstat = source_bundle.os.fstat
        inode = self.dump.stat().st_ino

        def fake_fstat(fd):
            st = real_fstat(fd)
            if st.st_ino == inode and st.st_uid == owner:
                import os

                attrs = list(st)
                attrs[4] = owner + 1
                return os.stat_result(attrs)
            return st

        with patch.object(source_bundle.os, "fstat", side_effect=fake_fstat):
            with self.assertRaisesRegex(source_bundle.BundleError, "inputs must be private"):
                self.build()
        self.assertFalse(self.out.exists())

    def test_input_parent_must_be_private_and_not_symlink(self):
        public = self.root / "shared"
        public.mkdir(mode=0o755)
        dump = public / "source.dump"
        self.write_private(dump, self.dump.read_bytes())
        with self.assertRaisesRegex(source_bundle.BundleError, "directories must be private"):
            source_bundle.build(self.meta, dump, self.attachments, self.out)
        public.chmod(0o700)
        alias = self.root / "alias"
        alias.symlink_to(public, target_is_directory=True)
        with self.assertRaises(OSError):
            source_bundle.build(self.meta, alias / dump.name, self.attachments, self.out)
        self.assertFalse(self.out.exists())

    def test_rejects_regular_file_as_containing_directory_in_either_order(self):
        for names in [("entry", "entry/file"), ("entry/file", "entry")]:
            with self.subTest(names=names):
                raw = io.BytesIO()
                with tarfile.open(fileobj=raw, mode="w") as archive:
                    for name in names:
                        entry = tarfile.TarInfo(name)
                        entry.size = 1
                        archive.addfile(entry, io.BytesIO(b"x"))
                self.write_private(self.attachments, gzip.compress(raw.getvalue(), mtime=0))
                with self.assertRaisesRegex(source_bundle.BundleError, "file as a directory"):
                    self.build()
                self.assertFalse(self.out.exists())

    def test_cli_build(self):
        project = Path(source_bundle.__file__).parent
        p = subprocess.run(
            [sys.executable, "-B", str(project / "source_bundle.py"), "--metadata", str(self.meta),
             "--dump", str(self.dump), "--attachments", str(self.attachments), "--output", str(self.out),
             "--pg-restore", str(self.pg_restore)],
            capture_output=True, check=True, text=True,
        )
        self.assertIn("encrypt before transfer", p.stdout)
        self.assertTrue(self.out.is_file())


if __name__ == "__main__":
    unittest.main()

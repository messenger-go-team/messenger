from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import freshness
import receiver_monitor
import receiver_state
from receive_backup import ATTEMPT, FINALIZE, RECEIVE, SUPERSEDED, VERIFY_RELEASE


HERE = Path(__file__).resolve().parent
RELEASE = "release-1"
CIPHER = receiver_state.AGE_PREFIX + b"encrypted fixture bytes"
T0 = datetime(2026, 12, 21, 14, tzinfo=timezone.utc)
HEALTH = "https://source.example.net/health"
A, B = "https://alerts.example.net/ant", "https://alerts.example.net/vit"
CONFIG = {"source_health_url": HEALTH, "source_status": 204, "operator_webhooks": [A, B]}


def dump(obj):
    return json.dumps(obj, sort_keys=True).encode("ascii") + b"\n"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def write(path, data):
    path.write_bytes(data)
    path.chmod(0o640)
    return path


class ReceiverPipelineTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.archive, self.state, self.releases, self.delivery = (
            self.root / part for part in ("archives", "state", "releases", "delivery")
        )
        for path in (self.archive, self.state, self.releases, self.delivery):
            path.mkdir(mode=0o700)
        self.slot = self.releases / RELEASE
        self.slot.mkdir(mode=0o700)
        self.assets = {}
        for role in sorted(receiver_state.REQUIRED_ARTIFACTS):
            data = (role + " lab artifact").encode("ascii")
            name = role + ".tar"
            write(self.slot / name, data)
            self.assets[role] = {"file": name, "size_bytes": len(data), "sha256": digest(data)}
        self.release_meta = {
            "version": 1, "release_id": RELEASE, "app_sha": "a" * 40, "config_sha": "b" * 40,
            "images": dict.fromkeys(receiver_state.RELEASE_IMAGES, "sha256:" + "c" * 64),
            "schemas": {"auth": 3, "history": 12},
            "config_checksums": {"nginx/production.conf": "d" * 64}, "artifacts": self.assets,
        }
        raw = dump(self.release_meta)
        write(self.slot / "manifest.json", raw)
        self.release_hash = digest(raw)

    def point(self, stamp, serial=0, pinned=False):
        return {
            "backup_id": stamp.strftime("%Y%m%dT%H%M%SZ") + f"-{serial:016x}",
            "snapshot_at": freshness.canonical_timestamp(stamp),
            "accepted_at": freshness.canonical_timestamp(stamp),
            "size_bytes": len(CIPHER),
            "sha256": digest(CIPHER),
            "release_id": RELEASE,
            "release_manifest_sha256": self.release_hash,
            "pre_migration": pinned,
        }

    def stored(self, fields):
        return write(self.archive / (fields["backup_id"] + ".tar.age"), CIPHER)

    def finalize(self, fields):
        return receiver_state.finalize(self.archive, self.state, self.releases, fields,
                                       max_bytes=1024, now=freshness.parse_timestamp(fields["snapshot_at"]))

    def command(self, marker, data):
        return subprocess.run(
            [sys.executable, "-B", str(HERE / "receive_backup.py"),
             "--directory", str(self.archive), "--state-dir", str(self.state), "--release-dir", str(self.releases),
             "--max-archive-bytes", "4096", "--reserve-bytes", "1", "--timeout-seconds", "5"],
            env={**os.environ, "SSH_ORIGINAL_COMMAND": marker}, input=data, capture_output=True, timeout=8,
        )

    def test_exact_receiver_workflow_and_failed_ingress(self):
        fields = self.point(receiver_state.now_utc())
        header = {field: fields[field] for field in ("backup_id", "size_bytes", "sha256")} | {"version": 1}
        missing = self.command(FINALIZE, dump(fields))
        self.assertEqual(missing.returncode, 1)
        self.assertIsNone(freshness.read_status(self.state)[0])
        bare = b"not encrypted"
        self.assertEqual(self.command(RECEIVE, dump(header | {"size_bytes": len(bare), "sha256": digest(bare)})
                                      + bare).returncode, 1)
        raw = self.command(RECEIVE, dump(header) + CIPHER)
        self.assertEqual(raw.returncode, 0, raw.stderr)
        self.assertEqual(json.loads(raw.stdout), header | {"state": "stored"})
        self.assertIsNone(freshness.read_status(self.state)[0])
        proof = {field: fields[field] for field in ("release_id", "release_manifest_sha256")}
        self.assertEqual(self.command(VERIFY_RELEASE, dump(proof)).stdout, b'{"ok": true}\n')
        asset = write(self.slot / "images.tar", b"x" * self.assets["images"]["size_bytes"])
        self.assertEqual(self.command(VERIFY_RELEASE, dump(proof)).stdout, b'{"ok": false}\n')
        self.assertEqual(self.command(FINALIZE, dump(fields)).returncode, 1)
        self.assertIsNone(freshness.read_status(self.state)[0])
        write(asset, b"images lab artifact")
        self.assertEqual(self.command(FINALIZE, dump(fields)).stdout, b'{"ok": true}\n')
        prior = freshness.read_status(self.state)[0]
        self.assertEqual(prior["backup_id"], fields["backup_id"])
        self.assertEqual(self.command(FINALIZE, dump(fields)).stdout, b'{"ok": true}\n')
        self.assertEqual(self.command(FINALIZE, dump(fields | {"pre_migration": True})).returncode, 1)
        self.assertEqual(self.command("unapproved-operation", b"").returncode, 1)
        self.assertEqual(self.command("tiding-backup-retention", b"").returncode, 1)
        self.assertEqual(self.command(VERIFY_RELEASE, dump(proof) + b"x").returncode, 1)
        stale = self.point(receiver_state.now_utc() - timedelta(hours=1))
        self.assertEqual(self.command(SUPERSEDED, dump({field: stale[field] for field in ("backup_id", "snapshot_at")})).stdout,
                         b'{"ok": true}\n')
        self.assertEqual(freshness.read_status(self.state)[0], prior)

    def test_finalization_recovers_stale_publish_link_after_receiver_crash(self):
        point = self.point(T0)
        final = self.stored(point)
        temp = self.archive / ".receive.part"
        temp.hardlink_to(final)
        self.assertEqual(final.stat().st_nlink, 2)
        self.assertTrue(self.finalize(point))
        self.assertEqual(final.stat().st_nlink, 1)
        self.assertFalse(temp.exists())

    def test_replay_syncs_archive_directory_before_advancing_freshness(self):
        point = self.point(T0)
        self.stored(point)
        sidecar = self.archive / (point["backup_id"] + ".usable.json")
        archive_dir = self.archive.stat()
        real_fsync, real_publish = os.fsync, freshness.publish_usable
        operations = []

        def archive_fd(fd):
            info = os.fstat(fd)
            return (info.st_dev, info.st_ino) == (archive_dir.st_dev, archive_dir.st_ino)

        def die_before_archive_dir_sync(fd):
            if archive_fd(fd) and sidecar.exists():
                raise OSError("fixture: receiver exits before archive-dir fsync after rename")
            return real_fsync(fd)

        with patch.object(receiver_state.os, "fsync", side_effect=die_before_archive_dir_sync):
            with self.assertRaisesRegex(OSError, "before archive-dir fsync"):
                self.finalize(point)
        self.assertTrue(sidecar.exists())
        self.assertIsNone(freshness.read_status(self.state)[0])

        def note_sync(fd):
            if archive_fd(fd):
                operations.append("archive-dir-sync")
            return real_fsync(fd)

        def note_publish(*args, **kwargs):
            operations.append("usable-marker")
            return real_publish(*args, **kwargs)

        with (patch.object(receiver_state.os, "fsync", side_effect=note_sync),
              patch.object(freshness, "publish_usable", side_effect=note_publish)):
            self.assertTrue(self.finalize(point))
        self.assertEqual(operations, ["archive-dir-sync", "usable-marker"])

    def test_premigration_and_latest_kept_and_release_material_preserved(self):
        old = self.point(T0 - timedelta(days=30), pinned=True)
        expired, newest = self.point(T0 - timedelta(days=25)), self.point(T0 - timedelta(days=20))
        for point in (old, expired, newest):
            self.stored(point)
            self.assertTrue(self.finalize(point))
        orphan = self.point(T0 - timedelta(days=21), serial=1)
        path = self.stored(orphan)
        stamp = freshness.parse_timestamp(orphan["snapshot_at"]).timestamp()
        os.utime(path, (stamp, stamp))
        expected = [expired["backup_id"], orphan["backup_id"]]
        self.assertEqual(receiver_state.retention(self.archive, self.state, self.releases, now=T0), expected)
        self.assertTrue(path.exists())
        self.assertEqual(receiver_state.retention(self.archive, self.state, self.releases,
                                                  now=T0, apply=True), expected)
        self.assertFalse(path.exists())
        self.assertEqual(set(self.archive.glob("*.tar.age")),
                         {self.archive / (p["backup_id"] + ".tar.age") for p in (old, newest)})
        self.assertEqual(len(list(self.slot.iterdir())), 7)
        self.assertEqual(freshness.read_status(self.state)[0]["backup_id"], newest["backup_id"])

    def test_retention_uses_receiver_acceptance_not_snapshot_age(self):
        old = self.point(T0 - timedelta(days=15))
        self.stored(old)
        self.assertTrue(receiver_state.finalize(self.archive, self.state, self.releases, old,
                                                max_bytes=1024, now=T0 - timedelta(days=13)))
        latest = self.point(T0)
        self.stored(latest)
        self.assertTrue(self.finalize(latest))
        self.assertEqual(receiver_state.retention(self.archive, self.state, self.releases, now=T0), [])
        self.assertEqual(receiver_state.retention(self.archive, self.state, self.releases,
                                                  now=T0 + timedelta(days=1)), [old["backup_id"]])

    def test_corrupt_current_point_prevents_pruning(self):
        first, latest = self.point(T0 - timedelta(days=30)), self.point(T0 - timedelta(days=20))
        for point in (first, latest):
            last = self.stored(point)
            self.assertTrue(self.finalize(point))
        last.write_bytes(CIPHER[:-1] + b"X")
        with self.assertRaisesRegex(receiver_state.ReceiverStateError, "latest usable point"):
            receiver_state.retention(self.archive, self.state, self.releases, now=T0, apply=True)
        self.assertTrue((self.archive / (first["backup_id"] + ".tar.age")).exists())
        audit = receiver_state.read_integrity(self.state)
        self.assertFalse(audit["valid"])
        self.assertEqual(audit["backup_id"], latest["backup_id"])
        self.assertTrue(receiver_state.audit_current(self.archive, self.releases, freshness.read_status(self.state)[0]))
        sent = []

        def http(req):
            if req.method == "GET":
                return 204
            sent.append((req.full_url, json.loads(req.data)))
            return 204

        _, assessment = receiver_monitor.monitor(self.archive, self.state, self.releases, self.delivery, CONFIG,
                                                  now=T0, http=http)
        self.assertIn("last-full-integrity-audit-failed", assessment["findings"])
        self.assertEqual([url for url, _ in sent], [A, B])
        for _, payload in sent:
            self.assertIn("last-full-integrity-audit-failed", payload["findings"])

    def test_immutable_release_proof_rejects_duplicate_and_symlinked_artifacts(self):
        name = self.slot / "images.tar"
        target = self.slot / "untrusted"
        name.rename(target)
        name.symlink_to(target)
        with self.assertRaises(OSError):
            receiver_state.verify_release(self.releases, RELEASE, self.release_hash)
        name.unlink()
        target.rename(name)
        assets = self.assets | {"config": self.assets["operations"]}
        raw = dump(self.release_meta | {"artifacts": assets})
        write(self.slot / "manifest.json", raw)
        with self.assertRaises(receiver_state.ReceiverStateError):
            receiver_state.verify_release(self.releases, RELEASE, digest(raw))

    def test_release_manifest_requires_real_runtime_and_schema_identity(self):
        for bad in (
            {"app_sha": "latest"},
            {"images": self.release_meta["images"] | {"history": "ghcr.io/tiding/history:latest"}},
            {"schemas": {"auth": True, "history": 12}},
            {"config_checksums": {"private.key": "f" * 64}},
        ):
            with self.subTest(bad=bad):
                raw = dump(self.release_meta | bad)
                write(self.slot / "manifest.json", raw)
                with self.assertRaises(receiver_state.ReceiverStateError):
                    receiver_state.verify_release(self.releases, RELEASE, digest(raw))

    def test_off_host_thresholds_and_destination_dedup(self):
        point = self.point(T0)
        self.stored(point)
        self.assertTrue(self.finalize(point))
        self.assertTrue(freshness.record_attempt(self.state, state="succeeded", started_at=T0, updated_at=T0))
        posts = []
        next_b = [500, 204, 204, 204]

        def http(req):
            if req.method == "GET":
                self.assertEqual(req.full_url, HEALTH)
                return 204
            posts.append((req.full_url, json.loads(req.data)))
            return 204 if req.full_url == A else next_b.pop(0)

        def at(hours):
            return receiver_monitor.monitor(self.archive, self.state, self.releases, self.delivery, CONFIG,
                                            now=T0 + timedelta(hours=hours), http=http)

        self.assertEqual(at(17)[1]["severity"], "warning")  # scheduled attempt missing
        self.assertEqual([url for url, _ in posts], [A, B])
        level, result = at(17)
        self.assertEqual(level, 1)
        self.assertEqual(result["operator_delivery_ok"], [True, True])
        self.assertEqual([url for url, _ in posts], [A, B, B])
        self.assertIn("point-aging", at(18)[1]["findings"])
        self.assertEqual(at(24)[1]["severity"], "critical")
        self.assertEqual([url for url, _ in posts], [A, B, B, A, B, A, B])
        removed = self.archive / (point["backup_id"] + ".tar.age")
        removed.unlink()
        self.assertIn("restore-material-missing-or-altered", receiver_monitor.monitor(
            self.archive, self.state, self.releases, self.delivery, CONFIG, now=T0,
            http=lambda req: None if req.method == "GET" else 204,
        )[1]["findings"])

    def test_missed_six_hour_run_alerts_before_next_run(self):
        midnight = T0.replace(hour=0)
        point = self.point(midnight)
        self.stored(point)
        self.assertTrue(self.finalize(point))
        self.assertTrue(freshness.record_attempt(self.state, state="succeeded", started_at=midnight,
                                                 updated_at=midnight))
        sent = []

        def http(req):
            if req.method == "POST":
                sent.append((req.full_url, json.loads(req.data)))
            return 204

        _, assessment = receiver_monitor.monitor(self.archive, self.state, self.releases, self.delivery, CONFIG,
                                                  now=midnight + timedelta(hours=6, minutes=59), http=http)
        self.assertEqual(assessment["severity"], "ok")
        self.assertFalse(sent)
        _, assessment = receiver_monitor.monitor(self.archive, self.state, self.releases, self.delivery, CONFIG,
                                                  now=midnight + timedelta(hours=7), http=http)
        self.assertEqual(assessment["severity"], "warning")
        self.assertIn("scheduled-attempt-missing", assessment["findings"])
        self.assertEqual([url for url, _ in sent], [A, B])

    def test_failure_after_quick_retry_is_not_lost_and_source_outage_reported(self):
        point = self.point(T0)
        self.stored(point)
        self.assertTrue(self.finalize(point))
        old = T0 - timedelta(seconds=2)
        failed = {"state": "failed", "started_at": freshness.canonical_timestamp(old),
                  "updated_at": freshness.canonical_timestamp(old + timedelta(seconds=1))}
        self.assertEqual(self.command(ATTEMPT, dump(failed)).stdout, b'{"ok": true}\n')
        freshness.record_attempt(self.state, state="succeeded", started_at=T0, updated_at=T0)
        posted = []

        def http(req):
            if req.method == "GET":
                return None
            posted.append(json.loads(req.data))
            return 204

        _, assessment = receiver_monitor.monitor(self.archive, self.state, self.releases, self.delivery, CONFIG,
                                                  now=T0, http=http)
        self.assertEqual(assessment["severity"], "critical")
        self.assertEqual(len(posted), 2)
        for payload in posted:
            self.assertIn("source-unreachable", payload["findings"])
            self.assertIn("attempt-failed-since-last-alert", payload["findings"])
            self.assertNotIn(A, str(payload))
            self.assertNotIn(B, str(payload))


if __name__ == "__main__":
    unittest.main()

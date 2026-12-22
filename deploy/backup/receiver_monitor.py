#!/usr/bin/env python3
"""Check external backup freshness and source health, independently of production."""

import argparse
from datetime import timedelta
import hashlib
from http.client import HTTPException
import json
import os
from pathlib import Path
import stat
from urllib import parse, request

import freshness
import receiver_state


MONITOR_STATE = "monitor-deliveries.json"
# Keep this cadence aligned with tiding-backup-run.timer on the source.
# One extra hour allows timer jitter, short maintenance, and SSH telemetry retry.
SCHEDULE_LIMIT = timedelta(hours=7)
HTTP_LIMIT = 4096


class MonitorError(ValueError):
    pass


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *_):
        return None


def check_url(url):
    if not isinstance(url, str) or not 1 <= len(url) <= 1024 or any(
        not 0x21 <= ord(ch) <= 0x7e for ch in url
    ):
        raise MonitorError("invalid HTTPS endpoint")
    entry = parse.urlsplit(url)
    if (entry.scheme != "https" or not entry.hostname or entry.username is not None
            or entry.password is not None or entry.fragment or "\\" in url):
        raise MonitorError("HTTPS endpoints must not use embedded credentials or fragments")
    _ = entry.port  # force port syntax validation
    return url


def validate_config(config):
    if type(config) is not dict or set(config) != {"source_health_url", "source_status", "operator_webhooks"}:
        raise MonitorError("invalid monitor config fields")
    check_url(config["source_health_url"])
    code = config["source_status"]
    if type(code) is not int or not 200 <= code <= 299:
        raise MonitorError("monitor health status must be 2xx")
    webhooks = config["operator_webhooks"]
    if type(webhooks) is not list or len(webhooks) != 2 or webhooks[0] == webhooks[1]:
        raise MonitorError("exactly two distinct operator webhooks required")
    for url in webhooks:
        check_url(url)
    return config


def load_config(path):
    if not Path(path).is_absolute():
        raise MonitorError("configuration path must be absolute")
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, os.geteuid())
                or info.st_mode & 0o027 or info.st_nlink != 1):
            raise MonitorError("untrusted monitor config permissions")
        return validate_config(receiver_state.read_json(stream.read(HTTP_LIMIT + 1), HTTP_LIMIT))


def https(req):
    # No redirect and no inherited proxy (especially for webhook URLs with
    # credentials in their paths). urllib uses the platform TLS trust store.
    opener = request.build_opener(request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(req, timeout=8) as response:
            return response.status
    except (OSError, ValueError, HTTPException):
        return None


def health_ok(url, expected, *, http=https):
    req = request.Request(url, headers={"Cache-Control": "no-cache"}, method="GET")
    return http(req) == expected


def notify(url, payload, *, http=https):
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("ascii")
    req = request.Request(url, data=raw, headers={"Content-Type": "application/json"}, method="POST")
    status = http(req)
    return isinstance(status, int) and 200 <= status <= 299


def validate_deliveries(records):
    if (type(records) is not dict or len(records) > 2
            or any(not freshness.matches(freshness.DIGEST, key) for key in records)):
        raise MonitorError("invalid notification state")
    for record in records.values():
        if type(record) is not dict or set(record) != {"fingerprint", "failure", "healthy"}:
            raise MonitorError("invalid notification record")
        if (not freshness.matches(freshness.DIGEST, record["fingerprint"])
                or type(record["healthy"]) is not bool):
            raise MonitorError("invalid notification fingerprint")
        if record["failure"] is not None:
            freshness.parse_timestamp(record["failure"])


def fingerprint(result):
    fields = [result["severity"], sorted(result["findings"])]
    return hashlib.sha256(json.dumps(fields, separators=(",", ":")).encode("ascii")).hexdigest()


def deliver_alerts(delivery_dir, config, result, failed_at, *, send=notify):
    """Deduplicate independently per operator; retry an unacknowledged delivery."""
    checks = []
    baseline_healthy = result["severity"] == "ok"
    with freshness.private_dir(delivery_dir) as directory, freshness.write_lock(directory):
        previous = freshness.load_state(directory, MONITOR_STATE, validate_deliveries) or {}
        saved = {}
        for url in config["operator_webhooks"]:
            key = hashlib.sha256(url.encode("ascii")).hexdigest()
            old = previous.get(key)
            pending_failure = failed_at is not None and (old is None or old["failure"] != failed_at)
            individual = {**result, "findings": list(result["findings"])}
            if pending_failure and "latest-attempt-failed" not in individual["findings"]:
                individual["findings"].append("attempt-failed-since-last-alert")
                if baseline_healthy:
                    individual["severity"] = "warning"
            healthy = individual["severity"] == "ok"
            current = {
                "fingerprint": fingerprint(individual),
                "failure": failed_at,
                "healthy": healthy,
            }
            needs_alert = ((not healthy and (old is None or old != current))
                           or (healthy and old is not None and not old["healthy"]))
            if needs_alert:
                assessment = "recovered" if healthy else "incident"
                ok = send(url, {"version": 1, "monitor": "tiding-external-backup",
                                "assessment": assessment, **individual})
            else:
                ok = True
            if ok:
                saved[key] = current
            elif old is not None:
                saved[key] = old
            checks.append(ok)
            # Commit each successful delivery independently before trying the
            # second recipient. An uncertain external POST can still be retried.
            checkpoint = previous.copy()
            for seen in saved:
                checkpoint[seen] = saved[seen]
            checkpoint = {k: v for k, v in checkpoint.items() if k in {
                hashlib.sha256(item.encode("ascii")).hexdigest() for item in config["operator_webhooks"]
            }}
            if needs_alert or old != saved.get(key):
                freshness.store_state(directory, MONITOR_STATE, checkpoint)
    return checks


def monitor(storage, state, releases, delivery_dir, config, *, now=None, http=https):
    config = validate_config(config)
    now = now or receiver_state.now_utc()
    failed_at = None
    try:
        usable, attempt, failure = freshness.read_monitor_status(state)
        level, result = freshness.evaluate(usable, attempt, now=now)
        if failure is not None:
            failed_at = failure["updated_at"]
        if attempt is not None and now - freshness.parse_timestamp(attempt["started_at"]) >= SCHEDULE_LIMIT:
            result["findings"].append("scheduled-attempt-missing")
            level = max(level, 1)
        if not receiver_state.audit_current(storage, releases, usable):
            result["findings"].append("restore-material-missing-or-altered")
            level = 2
        audit = receiver_state.read_integrity(state)
        if usable is not None and audit is not None and audit["backup_id"] == usable["backup_id"] and not audit["valid"]:
            result["findings"].append("last-full-integrity-audit-failed")
            level = 2
    except (OSError, ValueError):
        level, result = 2, {"findings": ["untrusted-or-invalid-monitor-state"], "snapshot_at": None, "age_seconds": None}
    if not health_ok(config["source_health_url"], config["source_status"], http=http):
        result["findings"].append("source-unreachable")
        level = 2
    result["severity"] = ("ok", "warning", "critical")[level]
    boxes = deliver_alerts(delivery_dir, config, result, failed_at,
                           send=lambda url, payload: notify(url, payload, http=http))
    return max(level, 0 if all(boxes) else 2), {**result, "operator_delivery_ok": boxes}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--state-dir", type=Path, required=True)
    parser.add_argument("--release-dir", type=Path, required=True)
    parser.add_argument("--delivery-state-dir", type=Path, required=True)
    args = parser.parse_args()
    try:
        level, result = monitor(args.directory, args.state_dir, args.release_dir, args.delivery_state_dir,
                                load_config(args.config))
    except (OSError, ValueError):
        # Never expose credential-bearing URLs or internal paths to the journal.
        level, result = 2, {"severity": "critical", "findings": ["monitor-or-notification-state-unavailable"]}
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))
    return level


if __name__ == "__main__":
    raise SystemExit(main())

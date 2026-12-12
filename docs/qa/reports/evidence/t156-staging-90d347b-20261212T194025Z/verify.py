"""Проверка опубликованных агрегатов T156, без сети. Python 3.11+."""

import csv
import hashlib
import json
import math
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def check(ok, context):
    if not ok:
        raise ValueError(context)


def data(name):
    return json.loads((ROOT / name).read_text(encoding="utf-8"))


def rows(name):
    with (ROOT / name).open(encoding="utf-8-sig", newline="") as stream:
        return list(csv.DictReader(stream))


def digest(name):
    content = (ROOT / name).read_bytes()
    if not name.endswith(".png"):
        content = content.replace(b"\r\n", b"\n")
    return hashlib.sha256(content).hexdigest()


def verify_files():
    manifest = (ROOT / "SHA256SUMS").read_text(encoding="utf-8").splitlines()
    seen = set()
    for line in manifest:
        expected, name = line.split("  ", 1)
        check((ROOT / name).resolve().is_relative_to(ROOT), name)
        check(name not in seen and digest(name) == expected, name)
        seen.add(name)
    for required in ["program.csv", "stages.json", "verify.py", "recovery.json"]:
        check(required in seen, required)
    for name in sorted(seen):
        if name.endswith(".csv"):
            with (ROOT / name).open(encoding="utf-8-sig", newline="") as stream:
                reader = csv.reader(stream)
                header = next(reader)
                check(len(set(header)) == len(header), name)
                check(all(len(r) == len(header) for r in reader), name)
        elif name.endswith(".json"):
            data(name)
    check(digest("scenario.js.txt") == data("environment.json")["runner"]["candidate"], "k6")
    return len(seen)


def quantile(values, p):
    rank = (len(values) - 1) * p
    a = math.floor(rank)
    return values[a] + (values[math.ceil(rank)] - values[a]) * (rank - a)


def verify_stages():
    plan = rows("program.csv")
    check(len({p["phase"] for p in plan}) == len(plan) == 10, "program")
    check(Counter(p["result"] for p in plan) == {"PASS": 3, "STOPPED": 1, "NOT RUN": 6}, "status")
    check(all(not p["sent"] and p["reason"] for p in plan[4:]), "NOT RUN")
    steps = data("stages.json")
    check(len(steps) == 4 and len({s["runId"] for s in steps}) == 4, "runs")
    edges = data("transitions.json")
    check([(e["from"], e["to"]) for e in edges if e["checked"]] ==
          [(a["runId"], b["runId"]) for a, b in zip(steps, steps[1:])], "transitions")
    total = 0
    for p, s, proof in zip(plan[:4], steps, data("offline-audit.json"), strict=True):
        k = p["phase"]
        count = int(p["sent"])
        n = int(p["held"])
        check(k == proof["phase"] == "r1-" + s["stage"], k)
        check(s["result"] == p["result"] and s["auth"]["remainingBeforeK6"] > 635, k)
        check(int(p["k6_exit"]) == (0 if s["result"] == "PASS" else 99), k)
        check(abs(count / float(p["hold_s"]) - float(p["actual_rate"])) < 0.0001, k)
        sockets = [row for row in rows("sockets.csv") if row["phase"] == k]
        check(len(sockets) == n and {int(v["index"]) for v in sockets} == set(range(n)), k)
        check(all(v["code"] == "1000" and v["normal"] == "1" and
                  v["open_utc"] <= s["steadyStart"] < s["steadyEnd"] <= v["held_utc"] <= v["close_utc"]
                  for v in sockets), k)
        ramp = [v for v in rows("ramp.csv") if v["phase"] == k]
        check(max(int(v["ws_sessions"]) for v in ramp) <= 15, k)
        check(sum(int(v["ws_sessions"]) for v in ramp) == n == int(ramp[-1]["concurrent_by_second_end"]), k)
        pages = [v for v in rows("history.csv") if v["phase"] == k]
        check(all(v["match"] == "1" and int(v["end_seq"]) - int(v["after_seq"]) ==
                  int(v["confirmed"]) for v in pages), k)
        for field in ["confirmed", "rows_a", "rows_b"]:
            check(sum(int(v[field]) for v in pages) == count, k)
        for suffix in ["a", "b"]:
            check(sum(int(v["pages_" + suffix]) for v in pages) == s["history"][suffix + "Pages"], k)
        check(count == int(p["ack"]) == int(p["new"]) == int(p["history"]) == s["verifiedHistoryIds"], k)
        check(all(int(p[key]) == 0 for key in ["lost", "duplicates", "without_ack", "errors",
                                                "delivery_timeouts", "ack_timeouts"]), k)
        for event in ["ack", "delivery"]:
            values = []
            for v in rows("latency-histogram.csv"):
                if v["phase"] == k and v["event"] == event:
                    values.extend([int(v["ms"])] * int(v["count"]))
            values.sort()
            check(len(values) == count, k)
            for mark in [50, 95, 99]:
                actual = quantile(values, mark / 100)
                check(math.isclose(actual, proof["offline"][event]["p" + str(mark)], abs_tol=1e-6), k)
                if mark == 95:
                    check(math.isclose(actual, float(p[event + "_p95_ms"]), abs_tol=1e-6), k)
        total += count
    check(total == 18420, "messages")
    return total


def verify_server():
    panels = data("grafana/export.json")["panels"]
    check(len(panels) == 10, "panels")
    for panel in panels:
        series = rows("grafana/" + panel["csv"])
        check([int(x["Time"]) for x in series] == list(range(1797104400000, 1797105450001, 15000)), panel)
    check(max(float(x["chat-1"]) for x in rows("grafana/wss.csv")) == 501, "WSS")
    for metric, expected in [("chat_redis_broker_errors_total", 4114),
                             ("history_db_pool_waits_total", 10915),
                             ("history_db_pool_wait_duration_seconds_total", 1057.815955084)]:
        for source in ["phase-deltas.csv", "changes.csv"]:
            increments = [float(x["delta"]) for x in rows(source)
                          if x["metric"] == metric and x["delta"] and x["phase"] == "r1-step50"]
            check(math.isclose(sum(increments), expected, abs_tol=1e-6), metric)
    result = data("recovery.json")
    check(result["finalState"] == "T156 inactive | CD allowed | Nginx staging defaults", "window")
    check(result["bothChatHealthy"] and result["independent"]["replicasHealthy"] == 2, "Chat")
    for probe in [result["beforeFinish"], result["afterFinish"], result["independent"]["health"]]:
        check((probe["https"], probe["wss"], probe["subprotocol"]) == (200, 101, "messenger.v1"), "probe")


if __name__ == "__main__":
    files = verify_files()
    messages = verify_stages()
    verify_server()
    print(f"OK · {files} files · {messages} messages · 3 PASS, 1 STOPPED, 6 NOT RUN")

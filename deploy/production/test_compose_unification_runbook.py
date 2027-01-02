"""Execute the documented sequencing with inert local edge and Docker doubles."""
import os
from pathlib import Path
import re
import subprocess
import tempfile
import textwrap
import unittest


RUNBOOK = Path(__file__).with_name("compose-unification.md")
DOC = RUNBOOK.read_text(encoding="utf-8")
BLOCKS = [textwrap.dedent(part) for part in re.findall(
    r"^[ \t]*```bash\n(.*?)^[ \t]*```$", DOC, re.MULTILINE | re.DOTALL
)]
COMMON = next(part for part in BLOCKS if "running_generation() {" in part)
PREFLIGHT = next(part for part in BLOCKS if 'INITIAL_GENERATION="$(running_generation)"' in part)
TRANSITION = next(part for part in BLOCKS if "stop_ordered() {" in part)

# Real guard and cutover checks are in test-compose-unification.py. Here the
# actual Bash snippets use deterministic local doubles, never a Docker socket.
DOUBLES = r"""
clean_docker() {
  local i
  case "$1:$2" in
    ps:-aq)
      for i in {1..7}; do printf '%064d\n' "$i"; done ;;
    inspect:--type)
      for i in {1..7}; do
        if [[ "$i" == 7 && "$(cat "$STATE/availability")" == paused ]]; then
          printf '%064d paused true true false healthy %s 0\n' "$i" "$(cat "$STATE/generation")"
        else
          printf '%064d running true false false healthy %s 0\n' "$i" "$(cat "$STATE/generation")"
        fi
      done ;;
    inspect:--format) printf 'exited 0\n' ;;
    *) return 99 ;;
  esac
}
guard() {
  local result
  printf 'guard %s\n' "$*" >>"$TRACE"
  [[ "$(cat "$STATE/config")" == good ]] || return 31
  [[ "$(cat "$STATE/readiness")" == ready ]] || return 33
  result="$(cat "$STATE/resource")"
  if [[ "${2-}" == --expect-resources ]]; then
    [[ "$3" == "$result" ]] || return 32
  fi
  printf '%s\n' "$result"
}
compose_scope() {
  printf 'compose %s\n' "$*" >>"$TRACE"
}
"""


class TestRunbookAdmission(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "config").write_text("good")
        (self.root / "generation").write_text("before")
        (self.root / "resource").write_text("a" * 64)
        (self.root / "availability").write_text("running")
        (self.root / "readiness").write_text("ready")
        self.trace = self.root / "trace"
        self.trace.touch()
        # If a future runbook mistakenly invokes real clients, fail the test
        # rather than permitting them to access the host's runtime.
        for command in ("docker", "python3"):
            stub = self.root / command
            stub.write_text("#!/bin/sh\nexit 99\n")
            stub.chmod(0o700)

    def simulate(self, *, layout="split", fingerprint=None, scenario="", recover=False,
                 restore_candidate=False):
        env = {
            "PATH": str(self.root) + ":/usr/bin:/bin",
            "HOME": str(self.root), "LC_ALL": "C",
            "RELEASE_SOURCE": "/nonexistent", "LEGACY_FILE": "/nonexistent",
            "CONFIG_SOURCE": "/nonexistent", "RELEASE_DIR": "/nonexistent",
            "INITIAL_LAYOUT": layout, "STATE": str(self.root), "TRACE": str(self.trace),
        }
        if fingerprint is not None:
            env["FINGERPRINT"] = fingerprint
        if recover:
            # Stop if the actual second-phase script returns nonzero. Any
            # later cancellation uses the documented verify_initial again;
            # the fixture records the edge action instead of attempting it.
            phase = ("set +e\n( set -euo pipefail\n" + TRANSITION +
                     "\n)\ntransition_status=$?\nset -e\n" +
                     '[[ "$transition_status" != 0 ]]\n' +
                     ('printf good >"$STATE/config"\n' if restore_candidate else "") +
                     'verify_initial\nprintf "edge restore\\n" >>"$TRACE"\n')
        else:
            phase = TRANSITION
        script = "\n".join((COMMON, DOUBLES, PREFLIGHT,
                            'printf "edge close\\n" >>"$TRACE"', scenario, phase))
        result = subprocess.run(["/usr/bin/bash", "-c", script], env=env, text=True,
                                capture_output=True, timeout=10)
        return result, self.trace.read_text().splitlines()

    def test_logging_and_initial_guard_precede_first_edge_phase_in_runbook(self):
        self.assertLess(DOC.index("HostConfig.LogConfig"), DOC.index(PREFLIGHT.strip()))
        self.assertLess(DOC.index(PREFLIGHT.strip()),
                        DOC.index("## Согласованное изменение публичного маршрута"))
        self.assertLess(DOC.index("## Согласованное изменение публичного маршрута"),
                        DOC.index(TRANSITION.strip()))

    def test_edge_reload_intent_is_resolved_before_close_or_return_changes(self):
        # Edge actions are operator instructions, not Bash snippets.
        section = DOC.split("## Согласованное изменение публичного маршрута", 1)[1]
        section = section.split("## Переключение под maintenance", 1)[0]
        gate, edit = section.split("\n2. Сохраните прежний маршрут", 1)
        path = "/var/lib/tiding-backup/edge/activation.json.reload-intent"
        self.assertIn(path, gate)
        resolution = gate[gate.index(path):]
        self.assertIn("production-edge.lock", gate.split("\n1.", 1)[1])
        self.assertIn("не изменяйте текущий include", resolution)
        self.assertIn("--supersede-pending", resolution)
        self.assertIn("active_config.py finish-edge", resolution)
        self.assertIn("на неизменённой конфигурации", resolution)
        self.assertLess(resolution.index("finish-edge"), resolution.index("pending-drain"))
        self.assertIn("отсутствия обоих незавершённых состояний", resolution)
        self.assertLess(edit.index("Атомарно установите"), edit.index("active_config.py reload-edge"))
        restore = DOC.split("## Возврат публичного маршрута", 1)[1].split("\n## ", 1)[0]
        self.assertIn("(#согласованное-изменение-публичного-маршрута)", restore)

    def test_known_bad_source_never_admits_edge_close_or_stop(self):
        (self.root / "config").write_text("bad")
        result, calls = self.simulate()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(calls, ["guard split"])

    def test_retry_without_original_fingerprint_never_admits_edge(self):
        result, calls = self.simulate(layout="rollback")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(calls, [])

    def test_retry_refuses_different_resource_before_edge(self):
        result, calls = self.simulate(layout="rollback", fingerprint="b" * 64)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(calls, ["guard rollback --expect-resources " + "b" * 64])

    def test_split_rechecks_fingerprint_before_first_stop(self):
        result, calls = self.simulate()
        self.assertEqual(result.returncode, 0, result.stderr)
        expected = "guard split --expect-resources " + "a" * 64
        self.assertEqual(calls[:5], ["guard split", expected, "edge close", expected,
                                    "compose unified stop -t 20 ingress"])

    def test_retry_rechecks_saved_fingerprint_before_first_stop(self):
        result, calls = self.simulate(layout="rollback", fingerprint="a" * 64)
        self.assertEqual(result.returncode, 0, result.stderr)
        expected = "guard rollback --expect-resources " + "a" * 64
        self.assertEqual(calls[:5], [expected, expected, "edge close", expected,
                                    "compose unified stop -t 20 ingress"])

    def test_drift_after_edge_refuses_stop_and_restore(self):
        result, calls = self.simulate(scenario='printf changed >"$STATE/generation"',
                                      recover=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("edge close", calls)
        self.assertNotIn("edge restore", calls)
        self.assertFalse(any(call.startswith("compose ") for call in calls))

    def test_changed_resources_after_edge_refuse_stop_and_restore(self):
        result, calls = self.simulate(scenario='printf "%064d" 2 >"$STATE/resource"',
                                      recover=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("edge close", calls)
        self.assertNotIn("edge restore", calls)
        self.assertFalse(any(call.startswith("compose ") for call in calls))

    def test_known_paused_before_edge_never_admits_edge_or_stop(self):
        (self.root / "availability").write_text("paused")
        result, calls = self.simulate()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(calls, [])

    def test_not_ready_before_edge_never_admits_edge_or_stop(self):
        (self.root / "readiness").write_text("bad")
        result, calls = self.simulate()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(calls, ["guard split"])

    def test_pause_between_phases_refuses_stop_and_restore(self):
        result, calls = self.simulate(scenario='printf paused >"$STATE/availability"', recover=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("edge close", calls)
        self.assertNotIn("edge restore", calls)
        self.assertFalse(any(call.startswith("compose ") for call in calls))

    def test_readiness_loss_between_phases_refuses_stop_and_restore_even_with_same_generation(self):
        result, calls = self.simulate(scenario='printf bad >"$STATE/readiness"', recover=True)
        self.assertNotEqual(result.returncode, 0)
        expected = "guard split --expect-resources " + "a" * 64
        self.assertEqual(calls, ["guard split", expected, "edge close", expected, expected])

    def test_candidate_repaired_without_stop_allows_verified_cancellation(self):
        result, calls = self.simulate(scenario='printf bad >"$STATE/config"',
                                      recover=True, restore_candidate=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        expected = "guard split --expect-resources " + "a" * 64
        self.assertEqual(calls, ["guard split", expected, "edge close", expected,
                                 expected, "edge restore"])


if __name__ == "__main__":
    unittest.main()

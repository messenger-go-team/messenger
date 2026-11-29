"""Verify a prebuilt QA bundle on a disposable loopback Compose project."""

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import secrets
import socket
import ssl
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import urlopen


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BUDGETS = {
    "postgres": (400, 256),
    "init": (250, 96),
    "auth": (150, 256),
    "history": (200, 128),
    "chat": (250, 128),
    "faults": (150, 64),
    "gateway": (100, 64),
}
CGROUP_PROBES = ("postgres", "faults", "gateway")


def run(*args, **kwargs):
    return subprocess.run(args, cwd=ROOT, text=True, check=True, **kwargs)


def verify_limits(compose, with_tls):
    budgets = BUDGETS | {"tls": (100, 32)} if with_tls else BUDGETS
    for service, (millicpus, memory_mib) in budgets.items():
        ids = compose("ps", "--all", "--quiet", service, capture_output=True).stdout.split()
        assert len(ids) == 1, service
        container = json.loads(run("docker", "inspect", ids[0], capture_output=True).stdout)[0]
        host, state = container["HostConfig"], container["State"]
        memory = memory_mib * 1024**2
        assert (host["NanoCpus"], host["Memory"], host["MemorySwap"]) == (
            millicpus * 1_000_000, memory, memory
        ), service
        assert not state["OOMKilled"] and container["RestartCount"] == 0, service
        if service == "init":
            assert state["Status"] == "exited" and state["ExitCode"] == 0, service
            continue
        assert state["Running"], service
        # Auth, Chat and History use distroless images without cat.
        if service not in (*CGROUP_PROBES, "tls"):
            continue
        data = compose(
            "exec", "-T", service, "cat", "/sys/fs/cgroup/cpu.max",
            "/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory.swap.max",
            capture_output=True,
        ).stdout.split()
        quota, period, memory_max, swap_max = map(int, data)
        assert quota * 1000 == period * millicpus and memory_max == memory and swap_max == 0, service
    cpu_total = sum(cpu for cpu, _ in budgets.values())
    memory_total = sum(memory for _, memory in budgets.values())
    assert (cpu_total, memory_total) == ((1600, 1024) if with_tls else (1500, 992))
    print(f"PASS: {cpu_total} mCPU / {memory_total} MiB / no swap. "
          "Docker settings and kernel cgroups verified for the probe containers", flush=True)


def verify_burst(compose, origin, revision, tls_context):
    result = compose("exec", "-T", "faults", "/usr/local/bin/qa-faults",
                     "seed", "ciburst", "2", stdout=subprocess.PIPE)
    seed = json.loads(result.stdout)
    account = seed["a"]

    def burst():
        return compose(
            "exec", "-T", "faults", "/usr/local/bin/qa-faults", "burst",
            seed["chat_id"], account["username"], origin,
            input=account["password"] + "\n", stdout=subprocess.PIPE, timeout=55,
        )

    with ThreadPoolExecutor(max_workers=1) as executor:
        task = executor.submit(burst)
        probes = 0
        while not task.done():
            with urlopen(origin + "/revision.txt", timeout=5, context=tls_context) as response:
                assert response.read().decode().strip() == revision
            probes += 1
            time.sleep(0.5)
        output = task.result()
    assert probes > 1
    assert output.stdout.strip() == "Burst completed: 800 acknowledged test messages", output.stdout
    print(f"PASS: 800 messages acknowledged, gateway answered {probes} concurrent probes", flush=True)


def main(revision):
    with socket.socket() as listener, socket.socket() as tls_listener:
        listener.bind(("127.0.0.1", 0))
        tls_listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        tls_port = tls_listener.getsockname()[1]
    with_tls = os.name == "posix"
    origin = f"https://127.0.0.1:{tls_port}" if with_tls else f"http://127.0.0.1:{port}"
    project = f"messenger-qa-staging-ci{secrets.token_hex(6)}"
    with tempfile.TemporaryDirectory(prefix="messenger-qa-runtime-") as directory:
        env_file = Path(directory) / "runtime.env"
        env = os.environ.copy()
        env.update(QA_ENV_FILE=str(env_file), QA_COMPOSE_PROJECT=project, QA_LOCK_DIR=directory)
        tls_context = None
        if with_tls:
            run("bash", str(HERE / "qa.sh"), "configure", origin, str(port), env=env, timeout=30)
            assert f"QA_REVISION={revision}\n" in env_file.read_text(encoding="ascii")
            tls_dir = Path(str(env_file) + ".tls")
            env.update(COMPOSE_PROFILES="tls", QA_TLS_DIR=str(tls_dir))
            tls_context = ssl.create_default_context(cafile=tls_dir / "cert.pem")
        else:
            settings = {"QA_REVISION": revision, "QA_ORIGIN": origin, "QA_HTTP_PORT": str(port)}
            for name in ("DB_PASSWORD", "AUTH_DB_PASSWORD", "HISTORY_DB_PASSWORD", "JWT_SECRET", "INTERNAL_TOKEN"):
                settings[f"QA_{name}"] = secrets.token_hex(32)
            env_file.write_text("".join(f"{key}={value}\n" for key, value in settings.items()), encoding="ascii")
            for key in settings:
                env.pop(key, None)
        base = ("docker", "compose", "--env-file", str(env_file), "--project-name", project,
                "--file", str(HERE / "compose.yaml"))

        def compose(*args, **kwargs):
            return run(*base, *args, env=env, **kwargs)

        try:
            if os.name == "posix":
                run("bash", str(HERE / "qa.sh"), "start", env=env, timeout=150)
                run("bash", str(HERE / "test-faults-readiness.sh"), env=env, timeout=60)
                run("bash", str(HERE / "qa.sh"), "slow-profile", "on", env=env, timeout=90)
                run("bash", str(HERE / "qa.sh"), "limits", env=env, timeout=45)
            else:
                compose("--file", str(HERE / "slow-profile.yaml"),
                        "up", "-d", "--no-build", "--pull", "never", timeout=150)
                for service in ("auth", "history", "chat"):
                    for _ in range(30):
                        result = subprocess.run(
                            (*base, "exec", "-T", "gateway", "wget", "-qO", "/dev/null",
                             f"http://{service}:8080/readyz"),
                            env=env, capture_output=True, timeout=5,
                        )
                        if result.returncode == 0:
                            break
                        time.sleep(1)
                    else:
                        raise RuntimeError(f"{service} is not ready")
            if with_tls:
                with urlopen(origin + "/app/login", timeout=10, context=tls_context) as response:
                    assert response.status == 200
                try:
                    urlopen(origin + "/internal/users/00000000-0000-4000-8000-000000000001",
                            timeout=10, context=tls_context).close()
                except HTTPError as error:
                    assert error.code == 404
                else:
                    raise AssertionError("local TLS exposed the internal route")
                print("PASS: trusted local HTTPS and blocked internal route", flush=True)
            verify_limits(compose, with_tls)
            verify_burst(compose, origin, revision, tls_context)
            verify_limits(compose, with_tls)
        finally:
            compose("down", "--volumes", timeout=90)


if __name__ == "__main__":
    main(sys.argv[1])

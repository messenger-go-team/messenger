"""Exercise the deployed workflow's shell steps with stubbed GitHub and SSH."""
from pathlib import Path
import hashlib
import json
import os
import shutil
import stat
import subprocess
import tempfile
import textwrap
from zipfile import ZipFile, ZipInfo


def script(workflow, step):
    body = workflow.split(f"      - name: {step}\n", 1)[1].split("        run: |\n", 1)[1]
    lines = []
    for line in body.splitlines():
        if line.strip() and not line.startswith("          "):
            break
        lines.append(line)
    return textwrap.dedent("\n".join(lines))


def check_backend_preparation(root, receiver, sha):
    """Verify the production gate before invoking migrations or switching the stack."""
    fixture = root / "candidate"
    producer = root / "producer"
    producer.mkdir()
    binary_names = ("migrate", "staging-wss-probe")
    services = ("auth", "chat", "history")
    refs = [f"ghcr.io/fixture/repo-{service}@sha256:{str(i) * 64}" for i, service in enumerate(services, 1)]
    helper = Path("deploy/staging-backend.py")
    for name in binary_names:
        (producer / name).write_bytes(b"binary " + name.encode())
    subprocess.run(["python3", helper, "manifest", sha, producer, *(ref.split("@")[1] for ref in refs)], check=True)
    manifest = (producer / "manifest.json").read_bytes()

    docker = root / "docker"
    docker.write_text("""#!/usr/bin/env python3
from pathlib import Path
import os, sys

args = sys.argv[1:]
with Path(os.environ["TEST_DOCKER_LOG"]).open("a") as log:
    print(" ".join(args), file=log)
if args[0:3] == ["pull", "--platform", "linux/amd64"]:
    if args[-1] == os.environ.get("TEST_FAILED_PULL"):
        sys.exit(1)
elif args[:3] == ["image", "inspect", "--format"]:
    revision = "b" * 40 if args[-1] == os.environ.get("TEST_WRONG_REVISION") else os.environ["RELEASE_SHA"]
    platform = "linux/arm64" if args[-1] == os.environ.get("TEST_WRONG_PLATFORM") else "linux/amd64"
    print(platform, revision)
elif args[:2] != ["image", "tag"]:
    sys.exit(42)
""")
    docker.chmod(0o700)
    prepare = receiver + '\nrelease=$TEST_RECEIVER_RELEASE\nprepare_backend\necho ready\n'
    log = root / "docker.log"
    defaults = dict(os.environ, PATH=str(root) + ":" + os.environ["PATH"], RELEASE_SHA=sha,
                    GH_REPO="fixture/repo", GITHUB_WORKSPACE=str(Path.cwd()),
                    TEST_RECEIVER_RELEASE=str(fixture), TEST_DOCKER_LOG=str(log))

    def run(variant="", **overrides):
        shutil.rmtree(fixture, ignore_errors=True)
        (fixture / "deploy").mkdir(parents=True)
        shutil.copyfile(helper, fixture / "deploy" / helper.name)
        with ZipFile(fixture / "backend.zip", "w") as zipped:
            metadata = manifest.replace(sha.encode(), b"b" * 40) if variant == "wrong-sha" else manifest
            zipped.writestr("manifest.json", metadata)
            zipped.writestr("migrate", b"modified" if variant == "bad-hash" else (producer / "migrate").read_bytes())
            if variant != "missing-binary":
                entry = ZipInfo("staging-wss-probe")
                if variant == "symlink":
                    entry.external_attr = (stat.S_IFLNK | 0o777) << 16
                zipped.writestr(entry, (producer / "staging-wss-probe").read_bytes())
            if variant == "extra-file":
                zipped.writestr("../unexpected", b"junk")
        log.write_text("")
        result = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", prepare],
                                env=defaults | overrides, text=True, capture_output=True)
        return result, log.read_text().splitlines()

    for variant in ("wrong-sha", "missing-binary", "bad-hash", "extra-file", "symlink"):
        result, calls = run(variant)
        assert result.returncode == 1 and not calls, (variant, result, calls)
        assert "ready" not in result.stdout
    for fault in ("TEST_FAILED_PULL", "TEST_WRONG_REVISION", "TEST_WRONG_PLATFORM"):
        result, calls = run(**{fault: refs[-1]})
        assert result.returncode == 1 and "ready" not in result.stdout, (fault, result)
        assert all(not line.startswith("image tag ") for line in calls), calls
        assert [line.split()[-1] for line in calls if line.startswith("pull ")] == refs, calls

    result, calls = run()
    assert result.returncode == 0 and result.stdout == "ready\n", result
    assert [line.split()[-1] for line in calls if line.startswith("pull ")] == refs, calls
    assert calls[-3:] == [f"image tag {ref} messenger36-stage-{service}:{sha}"
                          for ref, service in zip(refs, services, strict=True)], calls
    for name in binary_names:
        installed = fixture / name
        assert installed.read_bytes() == (producer / name).read_bytes()
        assert stat.S_IMODE(installed.stat().st_mode) == 0o500


def main():
    workflow = Path(".github/workflows/deploy.yml").read_text()
    preflight = script(workflow, "Check main and both CI runs")
    deploy = script(workflow, "Run the restricted staging deploy command")
    record = script(workflow, "Record the confirmed staging deployment")
    receiver_functions = """
source "$GITHUB_WORKSPACE/deploy/staging-ssh-receiver.sh"
sha=$RELEASE_SHA
repo=$GH_REPO
github() { gh api "repos/$repo/$1"; }
"""
    receiver_gate = receiver_functions + "\nverify_release\n"
    sha = "a" * 40
    newer = "b" * 40
    archive = "test staging artifact\n"
    backend = "test backend artifact with different size\n"
    digest = "sha256:" + hashlib.sha256(archive.encode()).hexdigest()
    backend_digest = "sha256:" + hashlib.sha256(backend.encode()).hexdigest()
    activation = "rel.ABC123/next"
    newer_activation = "rel.DEF456/next"
    assert 'workflows: ["Go CI", "Frontend CI"]' in workflow
    assert "group: deploy-staging\n      cancel-in-progress: false" in workflow
    assert "deployment: false" in workflow
    assert "if: steps.release.outputs.activation != ''" in workflow
    assert "RELEASE_SHA: ${{ steps.release.outputs.sha }}" in workflow
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        gh = root / "gh"
        gh.write_text("""#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

args = sys.argv[2:]
mode = args[0]
url = urlsplit(args[2] if mode == "-X" else args[1] if mode == "--paginate" else mode)
if url.path.endswith("/git/ref/heads/main"):
    sha = os.environ["TEST_MAIN"]
    print(sha if "--jq" in args else json.dumps({"object": {"sha": sha}}))
    sys.exit()
if url.path.endswith(("/ci.yml/runs", "/frontend-ci.yml/runs")):
    web = url.path.endswith("/frontend-ci.yml/runs")
    result = os.environ["TEST_FRONTEND" if web else "TEST_GO"]
    sha = os.environ.get("TEST_CI_SHA") or parse_qs(url.query)["head_sha"][0]
    key = "TEST_FRONTEND_EVENT" if web else "TEST_GO_EVENT"
    run = {"head_sha": sha, "head_branch": os.environ.get("TEST_CI_BRANCH", "main"),
           "head_repository": {"full_name": os.environ.get("TEST_CI_REPO", "fixture/repo")},
           "event": os.environ.get(key, "push"),
           "status": "in_progress" if result == "pending" else "completed",
           "conclusion": result, "id": 200 if web else 201, "run_attempt": 2,
           "created_at": "2026-10-01T08:00:00Z"}
    runs = [run]
    if os.environ.get("TEST_REFRESH"):
        # Use ascending order to verify selection is independent of response ordering.
        refresh = os.environ.get("TEST_REFRESH_RESULT", "success")
        runs.append(dict(run, id=210 if web else 211, run_attempt=1, event="workflow_dispatch",
                         status="in_progress" if refresh == "pending" else "completed",
                         conclusion=refresh, created_at="2026-11-28T08:00:00Z"))
    print(json.dumps({"workflow_runs": runs}))
    sys.exit()
if url.path.endswith(("/actions/runs/201/jobs", "/actions/runs/211/jobs")):
    query = parse_qs(url.query)
    assert query["filter"] == ["all"]
    refreshed = url.path.endswith("/211/jobs")
    attempt = 1 if refreshed else int(os.environ.get("TEST_PUBLISHER_ATTEMPT", "2"))
    result = os.environ.get("TEST_PUBLISHER_RESULT", "success")
    job = {"id": 456, "name": "Publish staging backend bundle",
           "status": "completed", "conclusion": result, "run_attempt": attempt,
           "started_at": "2026-12-02T08:00:23Z", "completed_at": "2026-12-02T08:02:56Z",
           "run_id": int(os.environ.get("TEST_PUBLISHER_RUN", "211" if refreshed else "201")),
           "head_sha": os.environ.get("TEST_PUBLISHER_SHA", os.environ["RELEASE_SHA"])}
    jobs = [job]
    if os.environ.get("TEST_OLDER_PUBLISHER"):
        jobs.append(dict(job, id=454, run_attempt=1, conclusion="success",
                         started_at="2026-12-01T08:00:23Z"))
    if os.environ.get("TEST_MISSING_PUBLISHER_TIMESTAMP"):
        del job["started_at"]
    if result != "success":
        jobs.append(dict(job, id=455, run_attempt=1, conclusion="success",
                         started_at="2026-12-01T08:00:23Z"))
    if os.environ.get("TEST_COPIED_PUBLISHER"):
        # GitHub copies successful jobs into partial reruns, including a new ID
        # and run_attempt, while retaining the original execution timestamps.
        jobs.append(dict(job, id=457, run_attempt=2))
        if os.environ.get("TEST_PUBLISHER_PAGINATED"):
            jobs = ([jobs[-1]] + [{"name": "Other job"}] * 99
                    if query["page"] == ["1"] else [job])
    elif os.environ.get("TEST_PUBLISHER_PAGINATED") and query["page"] == ["1"]:
        jobs = [{"name": "Other job"}] * 100
    if os.environ.get("TEST_NO_PUBLISHER"):
        jobs = []
    print(json.dumps({"jobs": jobs}))
    sys.exit()
if url.path.endswith(("/actions/runs/200/artifacts", "/actions/runs/201/artifacts",
                      "/actions/runs/210/artifacts", "/actions/runs/211/artifacts")):
    web = url.path.endswith(("/200/artifacts", "/210/artifacts"))
    refreshed = url.path.endswith(("/210/artifacts", "/211/artifacts"))
    prefix = "web-dist" if web else "staging-backend"
    attempt = 1 if refreshed else (2 if web else int(os.environ.get("TEST_PUBLISHER_ATTEMPT", "2")))
    name = f"{prefix}-{os.environ['RELEASE_SHA']}-attempt-{attempt}"
    prefix = "TEST_" if web else "TEST_BACKEND_"
    size = int(os.environ.get(prefix + "SIZE", len(os.environ[prefix + "ARCHIVE"].encode())))
    state = "present" if refreshed else os.environ[prefix + "ARTIFACT"]
    artifact_id = (310 if refreshed else 300) + (0 if web else 1)
    items = [{"id": artifact_id, "name": name, "expired": state == "expired",
              "digest": os.environ[prefix + "DIGEST"], "size_in_bytes": size}]
    if parse_qs(url.query)["name"] != [name] or state == "missing":
        items = []
    print(json.dumps({"artifacts": items}))
    sys.exit()
if url.path.endswith(("/actions/artifacts/300/zip", "/actions/artifacts/301/zip",
                      "/actions/artifacts/310/zip", "/actions/artifacts/311/zip")):
    web = url.path.endswith(("/300/zip", "/310/zip"))
    sys.stdout.write(os.environ["TEST_ARCHIVE" if web else "TEST_BACKEND_ARCHIVE"])
    sys.exit()
if "/deployments" not in url.path:
    sys.exit(42)

state = Path(os.environ["TEST_DEPLOYMENTS"])
deployments = json.loads(state.read_text())
failure = os.environ.get("TEST_API_FAILURE")
if url.path.endswith("/deployments"):
    if mode == "--paginate":
        query = parse_qs(url.query)
        print("[]")
        print(json.dumps([d for d in deployments if d["ref"] in query["sha"]
                          and d["environment"] in query["environment"]]))
    else:
        entry = json.load(sys.stdin)
        entry.update(id=len(deployments) + 1, statuses=[])
        deployments.append(entry)
        state.write_text(json.dumps(deployments))
        if failure == "create-response":
            sys.exit(1)
        print(entry["id"])
else:
    deployment_id = int(url.path.split("/")[-2])
    statuses = deployments[deployment_id - 1]["statuses"]
    if mode != "-X":
        if failure == "read-status":
            sys.exit(1)
        print(statuses[-1] if statuses else "")
    elif failure == "write-status":
        sys.exit(1)
    else:
        assert "state=success" in args
        for d in deployments:
            if d["id"] != deployment_id and d["statuses"][-1:] == ["success"]:
                d["statuses"].append("inactive")
        statuses.append("success")
        state.write_text(json.dumps(deployments))
        if failure == "status-response":
            sys.exit(1)
""")
        ssh = root / "ssh"
        ssh.write_text("""#!/usr/bin/env bash
[[ ${!#} == "deploy-bundle $RELEASE_SHA" ]] || exit 43
if [[ ${TEST_VALIDATE_RECEIVER:-} == true ]]; then
    set -eo pipefail
    source "$GITHUB_WORKSPACE/deploy/staging-ssh-receiver.sh"
    sha=$RELEASE_SHA
    repo=$GH_REPO
    release=$TEST_RECEIVER_RELEASE
    github() { gh api "repos/$repo/$1"; }
    verify_release
    backend_attempt=$(staging_backend_attempt "$go_run" "$go_attempt" "$sha")
    receive_bundle >/dev/null
else
    [[ $(cat) == "$(printf '%s' "$TEST_BACKEND_ARCHIVE$TEST_ARCHIVE")" ]] || exit 44
fi
printf 'SSH called\\n' >> "$TEST_SSH_LOG"
printf '%s\\n' "$TEST_REMOTE_RESULT"
exit "$TEST_REMOTE_EXIT"
""")
        gh.chmod(0o700)
        ssh.chmod(0o700)
        output = root / "output"
        ssh_log = root / "ssh.log"
        deployments = root / "deployments.json"
        deployments.write_text("[]")
        defaults = dict(os.environ, PATH=tmp + ":" + os.environ["PATH"],
                        STAGING_CD_ENABLED="true", TEST_MAIN=sha, TEST_GO="success",
                        TEST_FRONTEND="success", RELEASE_SHA=sha, GH_REPO="fixture/repo",
                        GITHUB_OUTPUT=str(output), STAGING_SSH_KEY="test-only",
                        STAGING_KNOWN_HOSTS="test-only", STAGING_SSH_HOST="test.invalid",
                        TEST_REMOTE_EXIT="0", TEST_SSH_LOG=str(ssh_log),
                        GITHUB_WORKSPACE=str(Path.cwd()),
                        ACTIVATION=activation, TEST_DEPLOYMENTS=str(deployments),
                        GITHUB_SERVER_URL="https://github.com", GITHUB_RUN_ID="123",
                        TEST_ARCHIVE=archive, TEST_DIGEST=digest, TEST_ARTIFACT="present",
                        TEST_BACKEND_ARCHIVE=backend, TEST_BACKEND_DIGEST=backend_digest,
                        TEST_BACKEND_ARTIFACT="present", TEST_RECEIVER_RELEASE=tmp)

        def check(body, wanted, status=0, ssh_calls="", stdout="", stdin=None, **overrides):
            output.write_text("")
            ssh_log.write_text("")
            res = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", body],
                                 env=defaults | overrides, text=True, capture_output=True, input=stdin)
            assert res.returncode == status, (res.stdout, res.stderr)
            assert output.read_text() == wanted, res.stdout
            assert ssh_log.read_text() == ssh_calls, res.stdout
            assert res.stdout.startswith(stdout), res.stdout
            return res.stdout

        check(preflight, "", STAGING_CD_ENABLED="false")
        check(preflight, "", TEST_FRONTEND="pending")  # Go completes first.
        check(preflight, f"sha={sha}\n")                # Frontend completion starts a new gate.
        check(preflight, "", TEST_GO="pending")        # Frontend completes first.
        check(preflight, "", TEST_FRONTEND="failure")
        check(preflight, "", TEST_MAIN=newer)
        check(deploy, "", TEST_MAIN=newer, TEST_FRONTEND="pending")
        check(deploy, "", TEST_MAIN=newer, TEST_GO="failure")
        check(deploy, "", TEST_CI_SHA=newer)
        check(preflight, "", TEST_CI_REPO="fork/repo")
        check(preflight, "", TEST_CI_BRANCH="feature")
        check(preflight, "", TEST_GO_EVENT="pull_request")
        check(deploy, "", 1, TEST_PUBLISHER_SHA=newer)
        check(deploy, "", 1, TEST_PUBLISHER_RUN="400")
        check(deploy, "", 1, TEST_PUBLISHER_ATTEMPT="3")
        check(deploy, "", 1, TEST_PUBLISHER_RESULT="failure")
        check(deploy, "", 1, TEST_NO_PUBLISHER="true")
        check(deploy, "", 1, TEST_MISSING_PUBLISHER_TIMESTAMP="true")
        check(deploy, "", 1, TEST_ARTIFACT="missing")
        check(deploy, "", 1, TEST_BACKEND_ARTIFACT="missing")
        check(deploy, "", 1, TEST_BACKEND_SIZE=str(64 * 1024 * 1024 + 1))
        check(deploy, "", 1, TEST_BACKEND_SIZE=str(len(backend) - 1))
        check(deploy, "", 1, TEST_BACKEND_DIGEST="sha256:" + "0" * 64)
        check(deploy, "", 1, TEST_DIGEST="sha256:" + "0" * 64)
        check(deploy, "", ssh_calls="SSH called\n", TEST_REMOTE_RESULT=f"STAGING_RESULT skipped {sha}")
        for receipt in (f"deployed {newer} {activation}", f"deployed {sha}",
                        f"deployed {sha} rel.ABC123/other"):
            check(deploy, "", 1, "SSH called\n", TEST_REMOTE_RESULT="STAGING_RESULT " + receipt)
        check(deploy, "", 1, "SSH called\n", TEST_REMOTE_RESULT=f"STAGING_RESULT deployed {sha} {activation}",
              TEST_REMOTE_EXIT="1")
        for result in ("deployed", "already_active"):
            check(deploy, f"sha={sha}\nactivation={activation}\n", ssh_calls="SSH called\n",
                  TEST_REMOTE_RESULT=f"STAGING_RESULT {result} {sha} {activation}")
        check(receiver_gate, "", stdout=f"STAGING_RESULT skipped {sha}", TEST_MAIN=newer)
        check(receiver_gate, "", 1, TEST_FRONTEND="failure")
        check(receiver_gate, "", 1, TEST_GO="pending")
        check(receiver_gate, "", 1, TEST_CI_SHA=newer)
        check(receiver_gate, "")
        receiver_upload = receiver_gate + (
            '\nrelease=$TEST_RECEIVER_RELEASE\n'
            'backend_attempt=$(staging_backend_attempt "$go_run" "$go_attempt" "$sha")\n'
            'receive_bundle\n'
        )
        check(receiver_upload, "", stdin=backend + archive)
        assert (root / "backend.zip").read_text() == backend
        assert (root / "backend.digest").read_text().strip() == backend_digest.removeprefix("sha256:")
        assert (root / "web.zip").read_text() == archive
        assert (root / "web.digest").read_text().strip() == digest.removeprefix("sha256:")
        check(receiver_upload, "", 1, stdin=backend + archive + "x")
        check(receiver_upload, "", 1, stdin=backend + archive[:-1])
        check(receiver_upload, "", 1, stdin=backend + archive.replace("test", "fake"))
        check(receiver_upload, "", 1, stdin=archive + backend)
        check(receiver_upload, "", 1, stdin=backend + archive, TEST_ARTIFACT="missing")
        check(receiver_upload, "", 1, stdin=backend + archive, TEST_BACKEND_ARTIFACT="missing")
        check(receiver_upload, "", 1, stdin=backend + archive, TEST_BACKEND_SIZE=str(64 * 1024 * 1024 + 1))

        # A partial re-run must transfer and verify the archive published in attempt 1.
        deployed = dict(TEST_VALIDATE_RECEIVER="true", TEST_REMOTE_RESULT=f"STAGING_RESULT deployed {sha} {activation}")
        actual_rerun = check(deploy, f"sha={sha}\nactivation={activation}\n", ssh_calls="SSH called\n",
                             TEST_OLDER_PUBLISHER="true", **deployed)
        assert f"Verified staging-backend-{sha}-attempt-2 (artifact 301," in actual_rerun
        partial = check(deploy, f"sha={sha}\nactivation={activation}\n", ssh_calls="SSH called\n",
                        TEST_PUBLISHER_ATTEMPT="1", TEST_PUBLISHER_PAGINATED="true", **deployed)
        assert f"Verified staging-backend-{sha}-attempt-1 (artifact 301," in partial
        assert (root / "backend.digest").read_text().strip() == backend_digest.removeprefix("sha256:")
        assert (root / "web.digest").read_text().strip() == digest.removeprefix("sha256:")

        for paginated in ("", "true"):
            copied = check(deploy, f"sha={sha}\nactivation={activation}\n", ssh_calls="SSH called\n",
                           TEST_PUBLISHER_ATTEMPT="1", TEST_COPIED_PUBLISHER="true",
                           TEST_PUBLISHER_PAGINATED=paginated, **deployed)
            assert f"Verified staging-backend-{sha}-attempt-1 (artifact 301," in copied

        # A fresh manual run on the same SHA republishes both expired artifacts.
        expired = dict(TEST_BACKEND_ARTIFACT="expired", TEST_ARTIFACT="expired")
        check(deploy, "", 1, **expired, **deployed)
        check(preflight, "", TEST_REFRESH="true", TEST_REFRESH_RESULT="pending")
        check(deploy, "", TEST_REFRESH="true", TEST_REFRESH_RESULT="failure", **deployed)
        check(preflight, f"sha={sha}\n", TEST_REFRESH="true", **expired)
        refreshed = check(deploy, f"sha={sha}\nactivation={activation}\n", ssh_calls="SSH called\n",
                          TEST_REFRESH="true", **expired, **deployed)
        assert f"Verified staging-backend-{sha}-attempt-1 (artifact 311," in refreshed
        assert f"Verified web-dist-{sha}-attempt-1 (artifact 310," in refreshed

        check_backend_preparation(root, receiver_functions, sha)

        def history():
            return [d["statuses"] for d in json.loads(deployments.read_text())]

        check(record, "", 1, TEST_API_FAILURE="create-response")
        assert history() == [[]]  # Creation happened even though the response was lost.
        check(record, "", 1, TEST_API_FAILURE="write-status")
        assert history() == [[]]
        check(record, "", 1, TEST_API_FAILURE="status-response")
        assert history() == [["success"]]
        check(record, "", 1, TEST_API_FAILURE="read-status")
        assert history() == [["success"]]
        check(record, "", stdout="Deployment 1 is already recorded")
        assert history() == [["success"]]
        # The next job in the shared staging slot records the next release.
        check(record, "", RELEASE_SHA=newer, ACTIVATION=newer_activation)
        assert history() == [["success", "inactive"], ["success"]]
        # Even if a delayed old job replaced the pending job for the new SHA,
        # it reports the actual latest release, then reuses its existing status.
        check(deploy, f"sha={newer}\nactivation={newer_activation}\n", TEST_MAIN=newer,
              ssh_calls="SSH called\n", TEST_REMOTE_RESULT=f"STAGING_RESULT already_active {newer} {newer_activation}")
        check(record, "", RELEASE_SHA=newer, ACTIVATION=newer_activation, stdout="Deployment 2 is already recorded")
        assert history() == [["success", "inactive"], ["success"]]
    print("PASS: CI gates, partial rerun, expired bundle recovery, GHCR validation and deployment statuses")


if __name__ == "__main__":
    main()

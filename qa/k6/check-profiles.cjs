const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "t154-k6-inspect-"));
const fixturePath = path.join(fixtureDir, "synthetic.json");
const k6 = process.env.K6_BIN ?? "k6";
const baseUrl = "http://127.0.0.1:9099";
const expiresAt = Date.now() + 900_000;

function uuid(id) {
  return "00000000-0000-4000-8000-" + String(id).padStart(12, "0");
}

const manifest = {
  version: 1,
  namespace: "t154cfg",
  baseUrl,
  expiresAt,
  pairs: Array.from({ length: 1000 }, (_, index) => ({
    chatId: uuid(index * 3 + 1),
    lastSeq: 0,
    a: { id: uuid(index * 3 + 2), accessToken: "synthetic", expiresAt },
    b: { id: uuid(index * 3 + 3), accessToken: "synthetic", expiresAt },
  })),
};

function inspect(profile, settings, data = manifest) {
  fs.writeFileSync(fixturePath, JSON.stringify(data));
  const env = {
    BASE_URL: baseUrl,
    K6_FIXTURE_FILE: fixturePath,
    K6_MIN_TOKEN_TTL_SECONDS: "60",
    ...settings,
  };
  const args = ["inspect", "--execution-requirements"];
  for (const [key, value] of Object.entries(env)) args.push("-e", key + "=" + value);
  const result = spawnSync(k6, [...args, path.join(__dirname, profile + ".js")], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}

function expectRejected(profile, settings, expected, data) {
  const result = inspect(profile, settings, data);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, expected);
}

try {
  const stages = [];
  for (const sockets of [500, 1000, 2000]) {
    const result = inspect("connections", { K6_CONNECTIONS: sockets, K6_HOLD_SECONDS: 60 });
    assert.equal(result.status, 0, result.stderr);
    const options = JSON.parse(result.stdout);
    assert.equal(options.maxVUs, sockets);
    assert.equal(options.scenarios.connections.iterations, 1);
    assert.equal(options.scenarios.connections.maxDuration, "1m30s");
    assert.deepEqual(options.thresholds.server_pings, ["count>=" + sockets]);
    stages.push({ sockets, fixturePairs: sockets / 2, holdSeconds: 60, maxVUs: options.maxVUs });
  }
  for (const rate of [50, 100, 200]) {
    const pairs = rate / 2;
    const result = inspect("messages", { K6_MESSAGES_PER_SECOND: rate, K6_PAIRS: pairs, K6_SEND_SECONDS: 60 });
    assert.equal(result.status, 0, result.stderr);
    const options = JSON.parse(result.stdout);
    assert.equal(options.maxVUs, pairs);
    assert.equal(options.scenarios.messages.iterations, 1);
    assert.equal(options.scenarios.messages.maxDuration, "1m30s");
    for (const metric of ["messages_sent", "messages_acked", "messages_delivered"]) {
      assert.deepEqual(options.thresholds[metric], ["count==" + rate * 60]);
    }
    stages.push({ rate, pairs, sendSeconds: 60, plannedMessages: rate * 60, maxVUs: options.maxVUs });
  }
  expectRejected("connections", { K6_CONNECTIONS: 2001 }, /K6_CONNECTIONS must be an integer/);
  expectRejected("connections", { K6_CONNECTIONS: 4 }, /Not enough fixture accounts/,
    { ...manifest, pairs: manifest.pairs.slice(0, 1) });
  expectRejected("messages", { K6_MESSAGES_PER_SECOND: 201 }, /K6_MESSAGES_PER_SECOND must be an integer/);
  expectRejected("messages", { K6_MESSAGES_PER_SECOND: 50, K6_PAIRS: 51 }, /K6_PAIRS must be an integer/);
  expectRejected("connections", { K6_CONNECTIONS: 1 }, /namespace must match/,
    { ...manifest, namespace: "BadNamespace" });
  const sample = manifest.pairs[0];
  expectRejected("connections", { K6_CONNECTIONS: 1 }, /lastSeq must be/,
    { ...manifest, pairs: [{ ...sample, lastSeq: -1 }] });
  expectRejected("connections", { K6_CONNECTIONS: 1 }, /account b id must be a UUID/,
    { ...manifest, pairs: [{ ...sample, b: { ...sample.b, id: "invalid-id" } }] });
  console.log(JSON.stringify({ stages, rejected: 7 }, null, 2));
} finally {
  fs.rmSync(fixturePath, { force: true });
  fs.rmdirSync(fixtureDir);
}

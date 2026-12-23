"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { applyException, evaluateAudit, parseAudit, readExceptionFiles } = require("./audit-qa.cjs");

// Policy tests must not require the live project to keep vulnerable packages.
// This fixture models only the approved graph, with independent test pins.
const manifest = {
  name: "messenger-api-contract-tests", private: true, devDependencies: { "@usebruno/cli": "4.3.0" },
};
const dev = (version, dependencies) => ({ version, dev: true, dependencies });
const lock = {
  name: manifest.name,
  lockfileVersion: 3,
  packages: {
    "": { name: manifest.name, devDependencies: manifest.devDependencies },
    "node_modules/@usebruno/cli": dev("4.3.0", { "@usebruno/js": "0.55.0" }),
    "node_modules/@usebruno/js": dev("0.55.0", { cheerio: "1.2.0" }),
    "node_modules/cheerio": dev("1.2.0", { "cheerio-select": "2.1.0", domutils: "3.2.2", htmlparser2: "10.1.0" }),
    "node_modules/cheerio-select": dev("2.1.0", { "css-select": "5.2.2", domutils: "3.2.2" }),
    "node_modules/css-select": dev("5.2.2", { domutils: "3.2.2" }),
    "node_modules/htmlparser2": dev("10.1.0", { domutils: "3.2.2" }),
    "node_modules/domutils": dev("3.2.2"),
  },
};
const asText = (value) => JSON.stringify(value, null, 2) + "\n";
const manifestText = asText(manifest);
const lockText = asText(lock);
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const testPins = { manifest: sha256(manifestText), lock: sha256(lockText) };
const beforeExpiry = Date.parse("2027-01-05T23:59:59.999Z");
const atExpiry = Date.parse("2027-01-06T00:00:00.000Z");
const ctx = {
  manifestText,
  lockText,
  installed: (node) => lock.packages[node]?.version,
  now: beforeExpiry,
};

function advisory(id, source, severity, range, name = "domutils") {
  return { source, name, dependency: name, url: "https://github.com/advisories/" + id, severity, range };
}
const six = [
  advisory("GHSA-42h4-gpjh-8xhf", 1254456, "high", ">=1.3.0 <=4.0.2"),
  advisory("GHSA-qx47-vpjg-465w", 1254457, "moderate", ">=3.1.0 <=4.0.2"),
  advisory("GHSA-f3vc-4w2g-4762", 1254458, "moderate", ">=1.1.0 <=4.0.2"),
  advisory("GHSA-5pwf-qwq7-cwxj", 1254459, "moderate", ">=1.0.0 <=4.0.2"),
  advisory("GHSA-pvqx-4ghw-x6gp", 1254460, "moderate", ">=1.5.0 <=4.0.2"),
  advisory("GHSA-67qx-9g9r-35qr", 1254538, "high", ">=2.8.0 <=4.0.2"),
];

function entry(name, via, severity = "high") {
  return { name, severity, isDirect: name === "@usebruno/cli", via, nodes: ["node_modules/" + name], effects: [] };
}
function knownReport() {
  return {
    "@usebruno/cli": entry("@usebruno/cli", ["@usebruno/js"]),
    "@usebruno/js": entry("@usebruno/js", ["cheerio"]),
    cheerio: entry("cheerio", ["cheerio-select", "domutils", "htmlparser2"]),
    "cheerio-select": entry("cheerio-select", ["css-select", "domutils"]),
    "css-select": entry("css-select", ["domutils"]),
    htmlparser2: entry("htmlparser2", ["domutils"]),
    domutils: entry("domutils", structuredClone(six)),
  };
}
function completed(vulnerabilities, status = 1) {
  const values = Object.values(vulnerabilities);
  const counts = Object.fromEntries(["info", "low", "moderate", "high", "critical"].map(
    (level) => [level, values.filter((x) => x.severity === level).length],
  ));
  return { status, signal: null, stdout: JSON.stringify({
    auditReportVersion: 2,
    vulnerabilities,
    metadata: { vulnerabilities: { ...counts, total: values.length }, dependencies: { total: 489 } },
  }) };
}
const verify = (v, context = ctx) => applyException(parseAudit(completed(v)), context, testPins);

test("only the six approved direct advisories and their observed derivatives are accepted", () => {
  const report = knownReport();
  assert.deepEqual(verify(report), six.map((a) => a.url.split("/").at(-1)).sort());
  report.domutils.via.pop();
  assert.equal(verify(report).length, 5); // Fewer known advisories is fine.
});

test("expiry is exclusive; clean audits still pass without the waiver", () => {
  assert.throws(() => verify(knownReport(), { ...ctx, now: atExpiry }), /expired/);
  assert.throws(() => verify(knownReport(), { ...ctx, now: Number.NaN }), /expired/);
  assert.deepEqual(parseAudit(completed({}, 0)), {});
});

test("the inherited moderate threshold is unchanged", () => {
  const low = entry("unrelated-low", [advisory("GHSA-test-low", 100, "low", ">=1", "unrelated-low")], "low");
  assert.doesNotThrow(() => parseAudit(completed({ "unrelated-low": low }, 0)));
  const moderate = entry("unrelated", [advisory("GHSA-test-moderate", 101, "moderate", ">=1", "unrelated")], "moderate");
  assert.throws(() => verify({ ...knownReport(), unrelated: moderate }), /Unapproved/);
  assert.throws(() => parseAudit(completed({ unrelated: moderate }, 0)), /exit status/);
});

test("a reported low aggregate cannot hide a high advisory with exit 0 or exit 1", () => {
  const high = advisory("GHSA-low-mask-test", 104, "high", ">=1", "mislabeled");
  const mislabeled = entry("mislabeled", [high], "low");
  assert.throws(() => parseAudit(completed({ mislabeled }, 0)), /severity/);
  assert.throws(() => verify({ ...knownReport(), mislabeled }), /severity/);
});

test("derivative findings must preserve cause severity and resolve to an acyclic report", () => {
  const low = entry("low", [advisory("GHSA-test-low", 100, "low", ">=1", "low")], "low");
  const derived = entry("derived", ["low"], "low");
  const actual = { low, derived };
  assert.deepEqual(parseAudit(completed(actual, 0)), actual);
  const known = knownReport();
  known.cheerio.severity = "low";
  assert.throws(() => parseAudit(completed(known)), /severity/);

  assert.throws(() => parseAudit(completed({ derived }, 0)), /missing audit cause/);
  const cycle = { first: entry("first", ["second"], "low"), second: entry("second", ["first"], "low") };
  assert.throws(() => parseAudit(completed(cycle, 0)), /cycle/);
});

test("future, reclassified or altered domutils advisories never inherit the exception", () => {
  for (const change of [
    { url: "https://github.com/advisories/GHSA-dead-beef-safe" },
    { url: six[0].url + "?shadow=1" },
    { url: six[0].url.replace("github.com", "example.invalid") },
    { url: null },
    { source: 999 },
    { range: "*" },
    { severity: "critical" },
    { name: "axios" },
  ]) {
    const report = knownReport();
    Object.assign(report.domutils.via[0], change);
    assert.throws(() => verify(report));
  }
  const report = knownReport();
  report.domutils.via.push(report.domutils.via[0]);
  assert.throws(() => verify(report), /Unapproved domutils advisory/);
});

test("unrelated or unexplained derivative findings remain blocking", () => {
  const axios = entry("axios", [advisory("GHSA-6746-99mh-37fc", 1254470, "high", ">=1.7.6 <1.21.0", "axios")]);
  assert.throws(() => verify({ ...knownReport(), axios }), /Unapproved/);
  const direct = knownReport();
  direct.cheerio.via.push(advisory("GHSA-new-cheerio", 123, "high", ">=1", "cheerio"));
  assert.throws(() => verify(direct), /Unexplained/);
  const cycle = knownReport();
  cycle["css-select"].via = ["cheerio"];
  assert.throws(() => verify(cycle), /cycle/);
  const missing = knownReport();
  delete missing.domutils;
  assert.throws(() => verify(missing), /missing audit cause/);
  const mixed = knownReport();
  mixed["cheerio-select"].via.push("axios");
  mixed.axios = axios;
  assert.throws(() => verify(mixed), /Unexplained/);
  const vulnerableDependent = { "some-other-package": entry("some-other-package", ["domutils"]) };
  assert.throws(() => verify({ ...knownReport(), ...vulnerableDependent }), /Unapproved/);
});

test("lock graph, installation and QA-only dev scope must still coincide", () => {
  const wrongLock = structuredClone(lock);
  wrongLock.packages["node_modules/domutils"].version = "3.2.1";
  assert.throws(() => verify(knownReport(), { ...ctx, lockText: asText(wrongLock) }), /changed QA lock/);
  assert.throws(() => verify(knownReport(), {
    ...ctx, installed: (node) => node.endsWith("/domutils") ? "3.2.1" : ctx.installed(node),
  }), /changed QA lock/);
  const alternate = knownReport();
  alternate.domutils.nodes.push("node_modules/cheerio/node_modules/domutils");
  assert.throws(() => verify(alternate), /changed QA lock/);
  const extraCopy = structuredClone(lock);
  extraCopy.packages["node_modules/cheerio/node_modules/domutils"] = extraCopy.packages["node_modules/domutils"];
  assert.throws(() => verify(knownReport(), { ...ctx, lockText: asText(extraCopy) }), /Unexplained/);
  const badEdge = structuredClone(lock);
  delete badEdge.packages["node_modules/cheerio"].dependencies.domutils;
  assert.throws(() => verify(knownReport(), { ...ctx, lockText: asText(badEdge) }), /Unexplained/);
  const production = structuredClone(lock);
  production.packages["node_modules/domutils"].dev = false;
  assert.throws(() => verify(knownReport(), { ...ctx, lockText: asText(production) }), /changed QA lock/);
  for (const changed of [{ name: "production" }, { private: false }, { dependencies: { domutils: "3.2.2" } }]) {
    assert.throws(() => verify(knownReport(), { ...ctx, manifestText: asText({ ...manifest, ...changed }) }), /dev-only/);
  }
});

test("a new dev consumer is blocked even if the npm findings are unchanged", () => {
  const nextManifest = structuredClone(manifest);
  const nextLock = structuredClone(lock);
  nextManifest.devDependencies["qa-dom-consumer-fixture"] = "file:qa-dom-consumer-fixture";
  nextLock.packages[""].devDependencies["qa-dom-consumer-fixture"] = "file:qa-dom-consumer-fixture";
  nextLock.packages["node_modules/qa-dom-consumer-fixture"] = {
    version: "1.0.0", resolved: "file:qa-dom-consumer-fixture", dev: true,
    dependencies: { domutils: "*" },
  };

  const result = completed(knownReport());
  const report = JSON.parse(result.stdout);
  report.metadata.dependencies.total++;
  result.stdout = JSON.stringify(report);
  const noLog = () => {};
  assert.equal(evaluateAudit(result, noLog, () => ctx, testPins).length, 6);
  assert.throws(() => evaluateAudit(result, noLog, () => ({
    ...ctx, manifestText: asText(nextManifest), lockText: asText(nextLock),
  }), testPins), /temporary exception needs a new review/);
});

test("manifest and lock are pinned independently, with LF and CRLF accepted", () => {
  const crlf = (text) => text.replace(/\r?\n/g, "\r\n");
  assert.equal(verify(knownReport(), {
    ...ctx, manifestText: crlf(manifestText), lockText: crlf(lockText),
  }).length, 6);
  for (const change of [
    { manifestText: asText({ ...manifest, description: "Different manifest" }) },
    { lockText: asText({ ...lock, packages: { ...lock.packages,
      "node_modules/qa-fixture": { version: "1.0.0", dev: true },
    } }) },
  ]) {
    assert.throws(() => verify(knownReport(), { ...ctx, ...change }), /temporary exception needs a new review/);
  }
});

test("success without a waiver never reads the graph or checks the waiver date", () => {
  let contextReads = 0;
  const changedAndExpired = () => {
    contextReads++;
    return { ...ctx, manifestText: "{}", lockText: "{}", now: atExpiry };
  };
  let evidence;
  const report = (findings) => { evidence = findings; };
  assert.deepEqual(evaluateAudit(completed({}, 0), report, changedAndExpired, testPins), []);
  assert.deepEqual(evidence, {});
  assert.equal(contextReads, 0);
  assert.throws(() => evaluateAudit(completed(knownReport()), report, changedAndExpired, testPins), /expired/);
  assert.equal(Object.keys(evidence).length, 7);
});

test("npm's preferred shrinkwrap is rejected only when a waiver is needed", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "bruno-audit-test-"));
  const packageFile = path.join(temp, "package.json");
  const lockFile = path.join(temp, "package-lock.json");
  const shrinkwrap = path.join(temp, "npm-shrinkwrap.json");
  t.after(() => {
    for (const file of [shrinkwrap, lockFile, packageFile]) fs.rmSync(file, { force: true });
    fs.rmdirSync(temp);
  });
  fs.writeFileSync(packageFile, manifestText);
  fs.writeFileSync(lockFile, lockText);

  const getContext = () => ({ ...ctx, ...readExceptionFiles(temp) });
  const noLog = () => {};
  const raw = completed(knownReport());
  assert.equal(evaluateAudit(raw, noLog, getContext, testPins).length, 6);
  fs.copyFileSync(lockFile, shrinkwrap);
  assert.throws(() => evaluateAudit(raw, noLog, getContext, testPins), /does not cover npm-shrinkwrap/);
  assert.deepEqual(evaluateAudit(completed({}, 0), noLog, getContext, testPins), []);
});

test("unknown audit schema, registry/child failure or inconsistent exit status fails closed", () => {
  const valid = completed(knownReport());
  for (const change of [
    { stdout: "{}" }, { stdout: "not JSON" },
    { stdout: JSON.stringify({ ...JSON.parse(valid.stdout), auditReportVersion: 99 }) },
    { stdout: JSON.stringify({ ...JSON.parse(valid.stdout), error: { code: "ECONNRESET" } }) },
    { stderr: "npm error unable to contact registry\n" },
    { stderr: "npm ERR! code E503\n" }, { stderr: "npm ERR!" }, { signal: "SIGTERM" },
    { error: new Error("ETIMEDOUT") }, { status: 127 },
    { status: 0 },
    { stdout: JSON.stringify({ ...JSON.parse(valid.stdout), vulnerabilities: {} }) },
  ]) {
    assert.throws(() => parseAudit({ ...valid, ...change }));
  }
  assert.throws(() => parseAudit(completed({}, 1)), /exit status/);
});

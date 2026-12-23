"use strict";

const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const QA_PACKAGE = "messenger-api-contract-tests";
const EXPIRES = "2027-01-06T00:00:00.000Z";
const GHSA = "https://github.com/advisories/";
// The waived graph is the complete reviewed install, not only the nodes that
// npm chose to report. Only checkout line endings are normalized.
const reviewedFiles = Object.freeze({
  manifest: "8cfb2173c28aa5f34c7a66d716622b89b379848e078d22f69ed427d35880ecd7",
  lock: "6e70fd4608763c87a14371d870385b439cc32ff9c0c67a694aeb6c2ae5831e5e",
});
const fingerprint = (text) => createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");

// Only these six direct findings for the installed domutils@3.2.2.
// Keep the npm source ID, severity and affected range as well as the GHSA.
const accepted = new Map([
  ["GHSA-42h4-gpjh-8xhf", [1254456, "high", ">=1.3.0 <=4.0.2"]],
  ["GHSA-qx47-vpjg-465w", [1254457, "moderate", ">=3.1.0 <=4.0.2"]],
  ["GHSA-f3vc-4w2g-4762", [1254458, "moderate", ">=1.1.0 <=4.0.2"]],
  ["GHSA-5pwf-qwq7-cwxj", [1254459, "moderate", ">=1.0.0 <=4.0.2"]],
  ["GHSA-pvqx-4ghw-x6gp", [1254460, "moderate", ">=1.5.0 <=4.0.2"]],
  ["GHSA-67qx-9g9r-35qr", [1254538, "high", ">=2.8.0 <=4.0.2"]],
]);
// Observed, hoisted, dev-only graph in the locked QA profile. A meta-finding
// is not itself an exception: EVERY cause must resolve back to an exact GHSA.
const graph = new Map([
  ["@usebruno/cli", ["4.3.0", ["@usebruno/js"]]],
  ["@usebruno/js", ["0.55.0", ["cheerio"]]],
  ["cheerio", ["1.2.0", ["cheerio-select", "domutils", "htmlparser2"]]],
  ["cheerio-select", ["2.1.0", ["css-select", "domutils"]]],
  ["css-select", ["5.2.2", ["domutils"]]],
  ["htmlparser2", ["10.1.0", ["domutils"]]],
  ["domutils", ["3.2.2", []]],
]);

const severity = ["info", "low", "moderate", "high", "critical"];
const rank = (value) => severity.indexOf(value);
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value, key) => record(value) && Object.hasOwn(value, key);
const empty = (value) => value === undefined || (record(value) && !Object.keys(value).length);
const reject = (reason) => { throw new Error(reason); };
const readJSON = (filename) => JSON.parse(fs.readFileSync(filename, "utf8"));

function parseAudit({ error, signal, status, stdout, stderr }) {
  if (error || signal || ![0, 1].includes(status) || /^npm (?:ERR!|error)(?=\s|$)/im.test(stderr ?? "")) {
    reject("npm audit could not complete normally.");
  }

  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    reject("npm audit produced invalid JSON.");
  }
  if (!record(report) || own(report, "error") || report.auditReportVersion !== 2 ||
      !record(report.vulnerabilities) || !record(report.metadata?.vulnerabilities) ||
      !Number.isSafeInteger(report.metadata?.dependencies?.total) ||
      report.metadata.dependencies.total < 1) {
    reject("Unexpected npm audit report schema or registry failure.");
  }
  const findings = Object.entries(report.vulnerabilities);
  const counts = Object.fromEntries([...severity, "total"].map((level) => [level, 0]));
  for (const [name, finding] of findings) {
    if (!record(finding) || finding.name !== name || rank(finding.severity) < 0 ||
        typeof finding.isDirect !== "boolean" || !Array.isArray(finding.via) ||
        finding.via.length === 0 || !Array.isArray(finding.nodes) ||
        finding.nodes.length === 0 || !finding.nodes.every((node) => typeof node === "string") ||
        !Array.isArray(finding.effects) || !finding.effects.every((effect) => typeof effect === "string") ||
        !finding.via.every((cause) => (typeof cause === "string" && cause.length > 0) ||
          (record(cause) && Number.isSafeInteger(cause.source) && cause.source > 0 &&
           cause.name === name && cause.dependency === name && rank(cause.severity) >= 0 &&
           typeof cause.url === "string" && typeof cause.range === "string"))) {
      reject("Unexpected npm audit finding: " + JSON.stringify(name));
    }
    counts[finding.severity]++;
    counts.total++;
  }
  // Verify causes for all findings before trusting the totals or npm's exit
  // status. Otherwise a malformed "low" aggregate could hide a high cause.
  const validated = new Set();
  const active = new Set();
  function verifySeverity(name) {
    if (validated.has(name)) return;
    if (active.has(name)) reject("npm audit cause cycle at " + JSON.stringify(name));
    if (!own(report.vulnerabilities, name)) {
      reject("npm audit finding references a missing audit cause: " + JSON.stringify(name));
    }
    active.add(name);
    const finding = report.vulnerabilities[name];
    for (const cause of finding.via) {
      let causeSeverity;
      if (typeof cause === "string") {
        verifySeverity(cause);
        causeSeverity = report.vulnerabilities[cause].severity;
      } else {
        causeSeverity = cause.severity;
      }
      if (rank(finding.severity) < rank(causeSeverity)) {
        reject("npm audit finding understates cause severity: " + JSON.stringify(name));
      }
    }
    active.delete(name);
    validated.add(name);
  }
  for (const [name] of findings) verifySeverity(name);
  if (Object.entries(counts).some(([level, count]) => report.metadata.vulnerabilities[level] !== count)) {
    reject("npm audit findings do not match report totals.");
  }
  if ((counts.moderate + counts.high + counts.critical > 0) !== (status === 1)) {
    reject("npm audit exit status does not match the reported severity.");
  }
  return report.vulnerabilities;
}

function applyException(findings, { manifestText, lockText, installed, now }, pins) {
  if (!Number.isFinite(now) || now >= Date.parse(EXPIRES)) {
    reject("The temporary QA domutils exception expired at " + EXPIRES + ".");
  }
  const manifest = JSON.parse(manifestText);
  const lock = JSON.parse(lockText);
  const root = lock?.packages?.[""];
  if (manifest?.name !== QA_PACKAGE || manifest.private !== true || lock?.name !== QA_PACKAGE ||
      lock.lockfileVersion !== 3 || root?.name !== QA_PACKAGE ||
      [manifest, root].some((pkg) =>
        !empty(pkg.dependencies) || !empty(pkg.optionalDependencies) ||
        !empty(pkg.peerDependencies) || pkg.devDependencies?.["@usebruno/cli"] !== "4.3.0")) {
    reject("The domutils exception is restricted to the private, dev-only Bruno QA package.");
  }

  const matched = new Map();
  const ids = new Set();
  function verify(name) {
    if (matched.has(name)) return matched.get(name);
    const rule = graph.get(name);
    const finding = own(findings, name) ? findings[name] : null;
    const node = "node_modules/" + name;
    const pinned = lock.packages[node];
    if (!rule || !finding || pinned?.dev !== true || pinned.version !== rule[0] ||
        installed(node, name) !== rule[0] || finding.nodes.length !== 1 ||
        finding.nodes[0] !== node || finding.isDirect !== (name === "@usebruno/cli") ||
        finding.severity === "critical") {
      reject("Unapproved npm audit finding or changed QA lock: " + JSON.stringify(name));
    }

    // Only edges from this acyclic map are allowed, and each must still be a
    // dependency in the installed graph, not an unexplained npm meta-finding.
    let maxRank = -1;
    const seen = new Set();
    for (const cause of finding.via) {
      if (name === "domutils") {
        const id = typeof cause.url === "string" && cause.url.startsWith(GHSA) ? cause.url.slice(GHSA.length) : "";
        const expected = accepted.get(id);
        if (!expected || seen.has(id) || cause.source !== expected[0] ||
            cause.severity !== expected[1] || cause.range !== expected[2]) {
          reject("Unapproved domutils advisory: " + JSON.stringify(cause.url ?? cause));
        }
        seen.add(id);
        ids.add(id);
        maxRank = Math.max(maxRank, rank(cause.severity));
      } else {
        if (typeof cause !== "string" || seen.has(cause) || !rule[1].includes(cause) ||
            !own(pinned.dependencies, cause) || own(lock.packages, node + "/node_modules/" + cause)) {
          reject("Unexplained npm audit dependency: " + JSON.stringify(name));
        }
        seen.add(cause);
        maxRank = Math.max(maxRank, verify(cause));
      }
    }
    if (maxRank !== rank(finding.severity)) {
      reject("Inconsistent severity in npm audit dependency: " + JSON.stringify(name));
    }
    matched.set(name, maxRank);
    return maxRank;
  }

  for (const [name, finding] of Object.entries(findings)) {
    if (rank(finding.severity) >= rank("moderate")) verify(name);
  }
  if (!ids.size) reject("No approved direct advisories found.");
  if (fingerprint(manifestText) !== pins.manifest || fingerprint(lockText) !== pins.lock) {
    reject("The reviewed QA package.json or package-lock.json changed; the temporary exception needs a new review.");
  }
  return [...ids].sort();
}

function readExceptionFiles(dir) {
  // npm-shrinkwrap.json takes precedence over package-lock.json. Do not waive
  // findings based on a file that npm may not have used for its audit.
  if (fs.lstatSync(path.join(dir, "npm-shrinkwrap.json"), { throwIfNoEntry: false })) {
    reject("The temporary QA exception does not cover npm-shrinkwrap.json.");
  }
  return {
    manifestText: fs.readFileSync(path.join(dir, "package.json"), "utf8"),
    lockText: fs.readFileSync(path.join(dir, "package-lock.json"), "utf8"),
  };
}

function evaluateAudit(result, reportFindings, exceptionContext, pins) {
  const findings = parseAudit(result);
  reportFindings(findings);
  return result.status === 0 ? [] : applyException(findings, exceptionContext(), pins);
}

function run() {
  const cli = process.env.npm_execpath;
  if (typeof cli !== "string" || path.basename(cli) !== "npm-cli.js") {
    reject("Use npm run audit:ci from the Bruno QA package.");
  }
  const result = spawnSync(process.execPath, [
    cli, "audit", "--json", "--audit-level=moderate", "--color=false",
    "--include=dev", "--include=optional", "--include=peer",
    "--registry=https://registry.npmjs.org", "--offline=false", "--prefer-online",
  ], { cwd: __dirname, encoding: "utf8", windowsHide: true, timeout: 90000, maxBuffer: 8 * 1024 * 1024 });
  const ids = evaluateAudit(result, (findings) => {
    // Preserve all findings, even when blocked; keep registry strings from
    // becoming special CI log commands.
    console.log("npm audit findings:", JSON.stringify(findings));
  }, () => ({
    ...readExceptionFiles(__dirname),
    installed(node, name) {
      const pkg = readJSON(path.join(__dirname, node, "package.json"));
      return pkg.name === name ? pkg.version : null;
    },
    now: Date.now(),
  }), reviewedFiles);
  if (!ids.length) {
    console.log("npm audit passed without using the QA exception.");
    return;
  }
  console.warn("Temporary QA-only exception expires " + EXPIRES + ": " + ids.join(", "));
}

if (require.main === module) {
  try {
    run();
  } catch (error) {
    console.error("QA dependency audit blocked: " + error.message);
    process.exitCode = 1;
  }
}
module.exports = { applyException, evaluateAudit, parseAudit, readExceptionFiles };

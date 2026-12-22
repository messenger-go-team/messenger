// Contract fixtures only. Do not model databases, outbox delivery or an
// entire UI. The corresponding runtime scenarios are in
// docs/qa/contact-privacy-scenarios.md.
const assert = require("node:assert/strict");

module.exports = ({ decodeFixtureDecision, rawPolicyCases, validateRead, examples, user, secondUserId, canonicalID }) => {
  const absent = "absent";
  const directions = [[], ["A-blocks-B"], ["B-blocks-A"], ["A-blocks-B", "B-blocks-A"]];
  const accounts = [[true, true], [true, false], [false, true], [false, false]];
  const modeMatrix = [
    ["all", absent, "allWithoutContact"],
    ["all", "auto", "allowWithoutAuto"],
    ["all", "manual", "allowWithoutAuto"],
    ["manual_contacts", absent, "deny"],
    ["manual_contacts", "auto", "deny"],
    ["manual_contacts", "manual", "allowWithoutAuto"],
  ];
  const otherOrigins = [absent, "auto", "manual"];
  const outcomes = {
    allWithoutContact: "allow_with_post_commit_hint",
    allowWithoutAuto: "allow",
    deny: "forbidden",
  };

  const policyHeaders = { "Content-Type": "application/json", "Cache-Control": "private, no-store" };
  const jsonBytes = (body) => Buffer.from(JSON.stringify(body));
  // Transport admission only: none of these outcomes proves a commit.
  function authResult(response) {
    if (response?.inBudget !== true || response.status !== 200) return "temporarily_unavailable";
    const policy = decodeFixtureDecision(response);
    if (!policy) return "temporarily_unavailable";
    const { decision, post_commit_contact } = policy;
    if (decision === "deny") return "forbidden";
    return post_commit_contact ? "allow_with_post_commit_hint" : "allow";
  }

  const distribution = { allWithoutContact: 0, allowWithoutAuto: 0, deny: 0 };
  let policyCases = 0;
  for (const [mode, recipientOrigin, unblocked] of modeMatrix) {
    for (const blocks of directions) {
      for (const [senderExists, recipientExists] of accounts) {
        for (const senderOrigin of otherOrigins) {
          for (const existingChat of [false, true]) {
            const state = { mode, recipientOrigin, blocks, senderExists, recipientExists, senderOrigin, existingChat };
            const expected = blocks.length || !senderExists || !recipientExists ? "deny" : unblocked;
            const answer = examples[expected].value;
            assert.equal(authResult({ status: 200, inBudget: true, headers: policyHeaders, raw: jsonBytes(answer) }), outcomes[expected],
              JSON.stringify(state));
            distribution[expected]++;
            policyCases++;
          }
        }
      }
    }
  }
  assert.equal(policyCases, 576);
  assert.deepEqual(distribution, { allWithoutContact: 6, allowWithoutAuto: 18, deny: 552 });
  const allow = examples.allWithoutContact.value;
  const reply = { status: 200, inBudget: true, headers: policyHeaders, raw: jsonBytes(allow) };
  // Accepted decision keys/values use plain ASCII tokens. Try each
  // allowed response, including hex-escaped names, with every JSON
  // whitespace character outside those tokens.
  for (const [name, { value }] of Object.entries(examples)) {
    const plain = JSON.stringify(value);
    const escaped = plain.replace(/[a-z_0-9-]/g, (ch) => "\\u" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0"));
    for (const text of [plain, escaped]) {
      for (const space of ["", " ", "\t", "\n", "\r", "\r\n", " \t\r\n\r"]) {
        const raw = Buffer.from(text.replace(/[{}:,]/g, (separator) => space + separator + space));
        assert.equal(authResult({ ...reply, raw }), outcomes[name], JSON.stringify({ name, space, text }));
      }
    }
  }
  for (const { name, raw, rawHex, expected, permissiveDecision } of rawPolicyCases) {
    if (permissiveDecision !== undefined) assert.equal(JSON.parse(raw).decision, permissiveDecision, name);
    if (rawHex !== undefined) assert.match(rawHex, /^(?:[0-9a-f]{2})+$/i, name);
    const bytes = rawHex === undefined ? Buffer.from(raw) : Buffer.from(rawHex, "hex");
    assert.equal(authResult({ ...reply, raw: bytes }), expected, name);
  }
  for (const headers of [
    { "cOnTeNt-TyPe": "Application/JSON; charset=utf-8", "CACHE-CONTROL": "private, no-store" },
    [["CONTENT-TYPE", 'application/json; charset="utf-8"; profile="v1, stable"'],
      ["cache-control", "private, no-store"]],
  ]) {
    assert.equal(authResult({ ...reply, headers }), "allow_with_post_commit_hint");
  }
  for (const response of [
    undefined, null, {}, { ...reply, raw: undefined }, { ...reply, raw: null }, { ...reply, raw: jsonBytes({}) },
    { ...reply, raw: undefined, body: allow },
    { ...reply, inBudget: false }, { ...reply, inBudget: undefined },
    { ...reply, raw: jsonBytes({ decision: "unknown" }) },
    { ...reply, raw: jsonBytes({ decision: "allow", version: 2 }) },
    { ...reply, raw: jsonBytes({ decision: "allow", post_commit_contact: {} }) },
    ...[201, 202, 204, 401, 403, 422, 500, 503].map((status) => ({ ...reply, status })),
    ...[
      undefined, {}, { "Content-Type": "application/json" }, { "Cache-Control": "private, no-store" },
      { ...policyHeaders, "Cache-Control": "no-store" },
      { ...policyHeaders, "Cache-Control": "private, no-store, public" },
      { ...policyHeaders, "Cache-Control": ["private, no-store", "private, no-store"] },
      { ...policyHeaders, "cache-control": "private, no-store" },
      { ...policyHeaders, "Content-Type": ["application/json", "application/json"] },
      { ...policyHeaders, "Content-Type": "text/plain" },
      { ...policyHeaders, "Content-Type": "application/json, application/json" },
      { ...policyHeaders, "Content-Type": "application/json; charset=utf-8, text/plain" },
      { ...policyHeaders, "Content-Type": "application/json; charset=utf-8; CHARSET=ascii" },
      { ...policyHeaders, "Content-Type": 'application/json; profile="unfinished' },
      { ...policyHeaders, "content-type": "application/json" },
      [...Object.entries(policyHeaders), ["Content-Type", "application/json"]],
      [...Object.entries(policyHeaders), ["Cache-Control", "private, no-store"]],
    ].map((headers) => ({ ...reply, headers })),
  ]) {
    assert.equal(authResult(response), "temporarily_unavailable", JSON.stringify(response));
  }

  // Test identity projections, not phantom writes. Membership, lock/order
  // and transactional behavior require the real scenarios DM-03 to DM-06.
  const keyOf = ({ chat, sender, clientMessage }) => JSON.stringify([chat, sender, clientMessage].map(canonicalID));
  const contentOf = ({ body, attachments, reply }) => JSON.stringify([body, attachments.map(canonicalID), canonicalID(reply)]);
  const directionOf = ({ sender, recipient }) => JSON.stringify([sender, recipient].map(canonicalID));
  const id = (n) => "abcdefab-0000-4000-8000-0000000000" + n;
  const command = {
    chat: id("01"), sender: user.id, recipient: secondUserId, clientMessage: id("02"),
    body: "Same text", attachments: [id("03"), id("04")], reply: id("05"),
  };
  const equivalent = {
    ...command, chat: command.chat.toUpperCase(), sender: user.id.toUpperCase(),
    recipient: secondUserId.toUpperCase(), clientMessage: command.clientMessage.toUpperCase(),
    attachments: command.attachments.map((entry) => entry.toUpperCase()), reply: command.reply.toUpperCase(),
  };
  assert.equal(keyOf(command), keyOf(equivalent));
  assert.equal(contentOf(command), contentOf(equivalent));
  assert.equal(directionOf(command), directionOf(equivalent));
  for (const change of [{ chat: id("06") }, { sender: secondUserId }, { clientMessage: id("07") }]) {
    assert.notEqual(keyOf(command), keyOf({ ...command, ...change }));
  }
  for (const change of [
    { body: "same text" }, { attachments: [id("03"), id("06")] }, { attachments: [id("04"), id("03")] },
    { attachments: [] }, { reply: id("08") }, { reply: "" },
  ]) {
    assert.notEqual(contentOf(command), contentOf({ ...equivalent, ...change }), JSON.stringify(change));
  }
  assert.notEqual(directionOf(command), directionOf({ sender: secondUserId, recipient: user.id }));

  // Auth deduplication key is global, not scoped to a pair; only its
  // fingerprint carries the directed pair and the opaque revision.
  const eventKey = ({ messageId }) => canonicalID(messageId);
  const eventContent = ({ sender, recipient, revision }) => JSON.stringify([canonicalID(sender), canonicalID(recipient), revision]);
  const event = { messageId: id("09"), sender: user.id, recipient: secondUserId, revision: "revision_1" };
  const sameEvent = {
    ...event, messageId: event.messageId.toUpperCase(), sender: event.sender.toUpperCase(),
    recipient: event.recipient.toUpperCase(),
  };
  assert.equal(eventKey(event), eventKey(sameEvent));
  assert.equal(eventContent(event), eventContent(sameEvent));
  for (const change of [{ sender: id("10") }, { recipient: id("11") }, { revision: "REVISION_1" }]) {
    const changed = { ...sameEvent, ...change };
    assert.equal(eventKey(event), eventKey(changed));
    assert.notEqual(eventContent(event), eventContent(changed), "payload change isn't an exact replay");
  }

  const day = 24 * 60 * 60;
  const now = 2 * day;
  const inWindow = (at, time) => at > time - day && at <= time;
  assert.equal(inWindow(now - day, now), false);
  assert.equal(inWindow(now - day + 0.125, now), true);
  assert.equal(inWindow(now, now), true);
  assert.equal(inWindow(now + 0.125, now), false);
  const retryAfter = (oldest, time) => Math.ceil(oldest + day - time);
  assert.equal(retryAfter(now - day + 0.125, now), 1);
  assert.equal(retryAfter(now, now), 86400);
  // The first window consults only durable spends. Pre-cutover legacy
  // requests can share a timestamp with activation, but have no ledger row.
  const cutover = now - day / 2;
  const counted = (spends, time) => spends.filter((at) => at >= cutover && inWindow(at, time)).length;
  const firstWindow = [cutover, ...Array(99).fill(cutover + 1)];
  assert.equal(counted(Array(101).fill(cutover - 1), now), 0);
  assert.equal(counted(firstWindow, now), 100);
  assert.equal(counted(firstWindow, cutover + day), 99, "ordinary expiry after activation or rollback");

  // Local request metadata, not fields read from an HTTP body.
  const account = secondUserId;
  const session = "login-B";
  const sameScope = (first, second) => canonicalID(first.account) === canonicalID(second.account)
    && first.session === second.session && first.resource === second.resource;
  function refreshAfterSettledWrite(ack, active) {
    if (!sameScope(ack, active)) return "ignore";
    // HTTP server errors on writes are not proof that no commit occurred.
    const unknown = ack.outcome === "unknown" || (ack.status >= 500 && ack.status < 600);
    if (!active.refreshNeeded && ack.outcome !== "success" && !unknown) return "none";
    return active.pendingWrites ? "defer_refresh" : "read_current";
  }
  function canPresentRead(read, active) {
    return read?.status === 200 && sameScope(read, active) && active.pendingWrites === 0
      && read.generation === active.generation && read.generation >= active.minReadGeneration
      && validateRead(active.resource, read);
  }
  function recoveryResult(intent, read, active) {
    if (!sameScope(intent, active) || !canPresentRead(read, active)) return "state_unknown";
    if (active.latestMutation !== intent.generation) return "refresh_only";
    const peer = canonicalID(intent.peer);
    const value = intent.resource === "contacts"
      ? read.body.contacts.find(({ id: contact }) => canonicalID(contact) === peer)?.origin ?? absent
      : intent.resource === "mode" ? read.body.mode : read.body.user_ids.some((blocked) => canonicalID(blocked) === peer);
    return value === intent.desired ? "no_write_needed" : "new_explicit_intent";
  }

  const headers = { "cache-control": "private, no-store", "content-type": "application/json; charset=utf-8" };
  for (const [resource, wanted, oldBody, newBody, badBodies] of [
    ["contacts", "manual", { contacts: [], origins_included: true },
      { contacts: [{ ...user, origin: "manual" }], origins_included: true }, [
        null, { contacts: [] }, { contacts: [], origins_included: false },
        { contacts: [null], origins_included: true }, { contacts: [user], origins_included: true },
        { contacts: [{ ...user, origin: "untyped" }], origins_included: true },
        { contacts: [{ ...user, id: "urn:uuid:" + user.id, origin: "manual" }], origins_included: true },
        { contacts: [{ ...user, origin: "manual" }, { ...user, id: user.id.toUpperCase(), origin: "auto" }],
          origins_included: true },
        { contacts: [], origins_included: true, blocked_by: [secondUserId] },
      ]],
    ["mode", "manual_contacts", { mode: "all" }, { mode: "manual_contacts" }, [
      null, {}, { mode: "invalid" }, { mode: "all", user_id: user.id },
    ]],
    ["blocks", true, { user_ids: [] }, { user_ids: [user.id] }, [
      null, {}, { user_ids: [null] }, { user_ids: ["unknown"] }, { user_ids: ["urn:uuid:" + user.id] },
      { user_ids: [secondUserId, secondUserId] }, { user_ids: [secondUserId, secondUserId.toUpperCase()] },
      { user_ids: [user.id, secondUserId] }, { user_ids: [], blocked_by: [secondUserId] },
    ]],
  ]) {
    const scope = { account, session, resource };
    const intent = { ...scope, desired: wanted, peer: user.id, generation: 1 };
    const success = { ...intent, outcome: "success" };
    const unknown = { ...intent, outcome: "unknown" };
    const reject = { ...intent, outcome: "rejected" };
    const current = { ...scope, generation: 3, minReadGeneration: 3, latestMutation: 1, pendingWrites: 0 };
    const view = (body, generation = 3) => ({ ...scope, status: 200, body, headers, generation });
    assert.equal(refreshAfterSettledWrite(success, current), "read_current");
    assert.equal(refreshAfterSettledWrite(unknown, current), "read_current");
    assert.equal(refreshAfterSettledWrite(reject, current), "none");
    assert.equal(refreshAfterSettledWrite(reject, { ...current, refreshNeeded: true }), "read_current");
    assert.equal(refreshAfterSettledWrite(unknown, { ...current, generation: 2, minReadGeneration: 3 }),
      "read_current", "earlier GET did not settle the write");
    const writesPending = { ...current, pendingWrites: 1, latestMutation: 2, refreshNeeded: true };
    for (const status of [500, 502, 503, 504]) {
      const ambiguous = { ...reject, status };
      assert.equal(refreshAfterSettledWrite(ambiguous, current), "read_current");
      assert.equal(refreshAfterSettledWrite(ambiguous, writesPending), "defer_refresh");
      assert.equal(refreshAfterSettledWrite(ambiguous, { ...current, session: "new-login-B" }), "ignore");
    }
    for (const ack of [success, unknown, reject]) {
      assert.equal(refreshAfterSettledWrite(ack, writesPending), "defer_refresh");
    }
    assert.equal(canPresentRead(view(oldBody), writesPending), false);
    assert.equal(canPresentRead(view(oldBody, 2), { ...current, generation: 2 }), false,
      "read predates the required fresh generation, despite matching the last request started");
    assert.equal(recoveryResult(intent, view(newBody), current), "no_write_needed");
    assert.equal(recoveryResult(intent, { ...view(newBody), headers: {
      "CONTENT-TYPE": 'APPLICATION/JSON; charset="utf-8"', "Cache-Control": "private, no-store",
    } }, current), "no_write_needed");
    assert.equal(recoveryResult(intent, view(oldBody), current), "new_explicit_intent",
      "a fresh GET may disagree with the uncertain request and is not grounds for automating it");
    assert.equal(recoveryResult({ ...intent, peer: user.id.toUpperCase(), account: account.toUpperCase() },
      view(newBody), current), "no_write_needed");
    const reverse = { ...intent, desired: resource === "contacts" ? absent : resource === "mode" ? "all" : false };
    assert.equal(recoveryResult({ ...reverse, peer: user.id.toUpperCase() }, view(newBody), current), "new_explicit_intent");
    assert.equal(recoveryResult(reverse, view(oldBody), current), "no_write_needed");

    const settled = { ...writesPending, generation: 4, minReadGeneration: 4, pendingWrites: 0 };
    for (const order of [[success, { ...success, generation: 2 }], [{ ...success, generation: 2 }, success]]) {
      assert.equal(refreshAfterSettledWrite(order[0], writesPending), "defer_refresh");
      assert.equal(refreshAfterSettledWrite(order[1], settled), "read_current",
        "last transport response is not proof of last server commit");
      assert.equal(recoveryResult(intent, view(newBody, 4), settled), "refresh_only");
      assert.equal(recoveryResult(intent, view(oldBody, 4), settled), "refresh_only");
      assert.equal(canPresentRead(view(newBody, 3), settled), false);
    }
    for (const change of [{ session: "new-login-B" }, { account: user.id }, { resource: "unrelated" }]) {
      assert.equal(refreshAfterSettledWrite(unknown, { ...current, ...change }), "ignore");
      assert.equal(recoveryResult(intent, view(newBody), { ...current, ...change }), "state_unknown");
    }
    for (const body of badBodies) {
      assert.equal(recoveryResult(intent, view(body), current), "state_unknown", JSON.stringify(body));
    }
    for (const override of [
      { headers: undefined }, { headers: { "content-type": "application/json" } },
      { headers: { "cache-control": "private, no-store" } },
      { headers: { ...headers, "cache-control": "no-store" } },
      { headers: { ...headers, "cache-control": "private" } },
      { headers: { ...headers, "cache-control": "public" } },
      { headers: { ...headers, "content-type": "text/plain" } },
      { headers: { ...headers, "content-type": "application/json-invalid" } },
      { headers: { ...headers, "content-type": "invalid" } },
      { headers: { ...headers, "Content-Type": "application/json" } },
      { headers: { ...headers, "Cache-Control": "private, no-store" } },
      { headers: { ...headers, "content-type": "application/json; charset=utf-8, text/plain" } },
      { status: 500 }, { status: 503 }, { status: 404 }, { generation: undefined }, { generation: 2 },
      { account: user.id }, { session: "replaced-B" }, { resource: "unrelated" },
    ]) {
      assert.equal(recoveryResult(intent, { ...view(newBody), ...override }, current), "state_unknown",
        JSON.stringify(override));
    }
  }

  console.log("Contract fixtures: 576 policy rows, transport admission, identity, quota boundaries and fresh reads");
};

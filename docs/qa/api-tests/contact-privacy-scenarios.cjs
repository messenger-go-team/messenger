// A reference oracle for the planned contract, not an Auth/History runtime test.
// Keep the axes and expected outcomes explicit so each downstream implementation
// can rerun them through its real entry points.
const assert = require("node:assert/strict");

module.exports = ({ validateDecision, validateRead, examples, user, secondUserId, canonicalID, isUUID }) => {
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
  const reverseOrigins = [absent, "auto", "manual"];
  function decide(a) {
    if (!a.senderExists || !a.recipientExists || a.senderBlocked || a.recipientBlocked) {
      return { decision: "deny" };
    }
    if (a.mode === "manual_contacts" && a.recipientOrigin !== "manual") {
      return { decision: "deny" };
    }
    if (a.mode === "all" && a.recipientOrigin === absent) {
      return { decision: "allow", post_commit_contact: { contact_revision: a.revision } };
    }
    return { decision: "allow" };
  }
  let policyCases = 0;
  for (const [mode, recipientOrigin, unblocked] of modeMatrix) {
    for (const blocks of directions) {
      for (const [senderExists, recipientExists] of accounts) {
        for (const senderOrigin of reverseOrigins) {
          for (const existingChat of [false, true]) {
            const state = {
              mode, recipientOrigin, senderExists, recipientExists, senderOrigin, existingChat,
              senderBlocked: blocks.includes("A-blocks-B"),
              recipientBlocked: blocks.includes("B-blocks-A"),
              revision: "revision_1",
            };
            const expected = blocks.length || !senderExists || !recipientExists ? "deny" : unblocked;
            const value = decide(state);
            assert.ok(validateDecision(value), JSON.stringify(state));
            assert.deepEqual(value, examples[expected].value, JSON.stringify(state));
            policyCases++;
          }
        }
      }
    }
  }

  function history() {
    const accepted = new Map();
    const seenDirections = new Set();
    const pending = [];
    let deliveries = 0;
    function send({ actor = "A", recipient = "B", chatId,
      key, body = "fixture", attachmentIds = [], replyToMessageId = "", member = true,
      decision = examples.allWithoutContact.value, store = "ok", writable = true }) {
      // Model already validated send inputs. The real WS parser normalizes
      // UUIDs, not message text; attachment order and optional reply matter.
      if (!member) return "forbidden";
      actor = canonicalID(actor);
      recipient = canonicalID(recipient);
      chatId = canonicalID(chatId ?? [actor, recipient].sort().join(":"));
      const operation = JSON.stringify([chatId, actor, canonicalID(key)]);
      const fingerprint = JSON.stringify([body, attachmentIds.map(canonicalID), canonicalID(replyToMessageId)]);
      const previous = accepted.get(operation);
      if (previous) return previous.fingerprint === fingerprint ? previous.ack : "idempotency_conflict";
      if (!writable || !validateDecision(decision)) return "temporarily_unavailable";
      if (decision.decision === "deny") return "forbidden";
      if (store === "not-committed" || store === "cancelled") return "temporarily_unavailable";
      const ack = "saved-" + (accepted.size + 1);
      const direction = JSON.stringify([actor, recipient]);
      const first = !seenDirections.has(direction);
      // These effects are one conceptual commit, not independent saves.
      accepted.set(operation, { ack, fingerprint });
      seenDirections.add(direction);
      if (first && decision.post_commit_contact) {
        pending.push({
          message: ack, actor, recipient, revision: decision.post_commit_contact.contact_revision,
        });
      }
      deliveries++;
      return store === "lost-ack" ? "temporarily_unavailable" : ack;
    }
    return {
      send,
      pending,
      markPrior: (actor, recipient) => seenDirections.add(JSON.stringify([canonicalID(actor), canonicalID(recipient)])),
      counts: () => [accepted.size, deliveries, pending.length],
    };
  }
  const offer = examples.allWithoutContact.value;
  const noOffer = examples.allowWithoutAuto.value;
  const deny = examples.deny.value;
  {
    const h = history();
    for (const [overrides, outcome] of [
      [{ member: false }, "forbidden"],
      [{ decision: deny }, "forbidden"],
      [{ decision: null }, "temporarily_unavailable"],
      [{ decision: { decision: "allow", post_commit_contact: {} } }, "temporarily_unavailable"],
      [{ store: "cancelled" }, "temporarily_unavailable"],
      [{ store: "not-committed" }, "temporarily_unavailable"],
      [{ writable: false }, "temporarily_unavailable"],
    ]) {
      assert.equal(h.send({ key: "attempt", ...overrides }), outcome);
      assert.deepEqual(h.counts(), [0, 0, 0], "no first message or auto intent before commit");
    }
    assert.equal(h.send({ key: "attempt", store: "lost-ack" }), "temporarily_unavailable");
    assert.deepEqual(h.counts(), [1, 1, 1]);
    assert.equal(h.send({ key: "attempt", decision: deny }), "saved-1",
      "retry reuses the recorded ACK after policy changes");
    assert.equal(h.send({ key: "attempt", member: false }), "forbidden");
    assert.equal(h.send({ key: "attempt", body: "different" }), "idempotency_conflict");
    assert.deepEqual(h.counts(), [1, 1, 1]);
    assert.deepEqual(h.pending[0], { message: "saved-1", actor: "A", recipient: "B", revision: "revision_1" });
  }
  {
    const h = history();
    const [file1, file2, file3, target1, target2] = Array.from({ length: 5 }, (_, i) =>
      "00000000-0000-4000-8000-00000000000" + (i + 1));
    const first = { chatId: "A:B", key: "shared-client-id", attachmentIds: [file1, file2],
      replyToMessageId: target1 };
    assert.equal(h.send(first), "saved-1");
    assert.equal(h.send({ ...first, attachmentIds: [file1, file2], decision: deny }), "saved-1");
    for (const altered of [
      { body: "edited" },
      { attachmentIds: [file1, file3] },
      { attachmentIds: [file2, file1] },
      { attachmentIds: [] },
      { replyToMessageId: target2 },
      { replyToMessageId: "" },
    ]) {
      assert.equal(h.send({ ...first, ...altered }), "idempotency_conflict", JSON.stringify(altered));
    }
    const anotherChat = { ...first, chatId: "A:C", recipient: "C" };
    assert.equal(h.send({ ...anotherChat, decision: deny }), "forbidden",
      "a receipt cannot bypass policy in another chat");
    assert.deepEqual(h.counts(), [1, 1, 1]);
    assert.equal(h.send(anotherChat), "saved-2", "same client ID is new in another chat");
    assert.equal(h.send({ ...first, actor: "B", recipient: "A", replyToMessageId: "" }), "saved-3",
      "same client ID is new for the other sender in the same chat");
    assert.equal(h.send({ ...first, actor: "B", recipient: "A" }), "idempotency_conflict",
      "adding a reply to the saved payload is also a conflict");
    assert.deepEqual(h.counts(), [3, 3, 3]);
  }
  {
    const h = history();
    const first = {
      actor: user.id, recipient: secondUserId,
      chatId: "abcdef01-0000-4000-8000-000000000001",
      key: "abcdef02-0000-4000-8000-000000000002",
      attachmentIds: ["abcdef03-0000-4000-8000-000000000003"],
      replyToMessageId: "abcdef04-0000-4000-8000-000000000004",
      body: "Case-sensitive text",
    };
    const same = Object.fromEntries(Object.entries(first).map(([field, value]) => [
      field, field === "body" ? value : Array.isArray(value) ? value.map((id) => id.toUpperCase()) : value.toUpperCase(),
    ]));
    assert.equal(h.send(first), "saved-1");
    assert.equal(h.send({ ...same, decision: deny }), "saved-1", "same UUIDs preserve an exact retry");
    assert.equal(h.send({ ...same, body: first.body.toUpperCase() }), "idempotency_conflict",
      "UUID normalization does not change message text");
    assert.equal(h.send({ ...same, key: "abcdef05-0000-4000-8000-000000000005" }), "saved-2");
    assert.deepEqual(h.counts(), [2, 2, 1], "the differently cased pair is not a new direction");
  }
  for (const keys of [["concurrent-A", "concurrent-B"], ["concurrent-B", "concurrent-A"]]) {
    const h = history();
    // Two replicas got the same valid offer; each possible serial order
    // of their commits produces exactly one first-send intent.
    assert.equal(h.send({ key: keys[0], decision: offer }), "saved-1");
    assert.equal(h.send({ key: keys[1], decision: offer }), "saved-2");
    assert.deepEqual(h.counts(), [2, 2, 1]);
    assert.equal(h.pending[0].message, "saved-1");
  }
  {
    const prior = history();
    prior.markPrior("A", "B");
    assert.equal(prior.send({ key: "historical-direction" }), "saved-1");
    assert.deepEqual(prior.counts(), [1, 1, 0], "old directed messages are not backfilled");

    const reverse = history();
    reverse.markPrior("B", "A");
    assert.equal(reverse.send({ key: "reverse-only" }), "saved-1");
    assert.deepEqual(reverse.counts(), [1, 1, 1], "the opposite direction is independent");

    const existing = history();
    assert.equal(existing.send({ key: "first-with-existing-contact", decision: noOffer }), "saved-1");
    assert.equal(existing.send({ key: "later-after-deletion", decision: offer }), "saved-2");
    assert.deepEqual(existing.counts(), [2, 2, 0], "later messages do not restart introductory delivery");
  }

  const day = 24 * 60 * 60;
  const now = 2 * day;
  const admission503 = { status: 503, code: "temporarily_unavailable" };
  const invalid422 = { status: 422, code: "validation_error" };
  const missing404 = { status: 404, code: "user_not_found" };
  const unauth401 = { status: 401, code: "unauthorized" };
  function authState() {
    // Durable Auth scope: handled events span all pairs, quota/mode belong
    // to the owner, contact changes are directional, and any actual change
    // to either directed block advances the same pair-wide generation.
    return { handled: new Map(), owners: new Map(), pairs: new Map(), blocks: new Map(),
      absentAccounts: new Set() };
  }
  function contacts({ auth = authState(), owner = "B", peer = "A", origin = absent,
    manualTimes = [], revision = 1 } = {}) {
    owner = canonicalID(owner);
    peer = canonicalID(peer);
    const pair = JSON.stringify([owner, peer]);
    const unorderedPair = JSON.stringify([owner, peer].sort());
    if (!auth.owners.has(owner)) auth.owners.set(owner, { manualTimes, mode: "all" });
    if (!auth.pairs.has(pair)) auth.pairs.set(pair, { origin, revision });
    if (!auth.blocks.has(unorderedPair)) auth.blocks.set(unorderedPair, { blockedBy: new Set(), version: 0 });
    const ownerState = auth.owners.get(owner);
    const contact = auth.pairs.get(pair);
    const blocks = auth.blocks.get(unorderedPair);
    const currentRevision = () => "revision_" + contact.revision
      + (blocks.version ? "_block_" + blocks.version : "");
    const snapshot = () => ({
      ...contact, contactRevision: currentRevision(), blocked: blocks.blockedBy.size !== 0,
      ownBlock: blocks.blockedBy.has(owner), mode: ownerState.mode,
      manualTimes: [...ownerState.manualTimes], handled: [...auth.handled],
    });
    // Symbolic A to E IDs denote validated accounts in the policy diagrams.
    // Real UUID inputs and bad path parameters are exercised below.
    function authorizeTarget(writesRecord) {
      if (!isUUID(peer) && !/^[A-E]$/.test(peer)) return invalid422;
      if (writesRecord && owner === peer) return invalid422;
      if (auth.absentAccounts.has(owner)) return unauth401;
      if (writesRecord && auth.absentAccounts.has(peer)) return missing404;
      return null;
    }
    function mutate(op, { compatible = true, time = now } = {}) {
      if (!compatible) return admission503;
      const rejected = authorizeTarget(op === "put");
      if (rejected) return rejected;
      if (owner === peer) return { status: 204 };
      if (op === "delete") {
        contact.origin = absent;
        // An accepted removal advances the pair marker even if it is empty.
        contact.revision++;
      } else if (contact.origin !== "manual") {
        const used = ownerState.manualTimes.filter((at) => at > time - day && at <= time);
        if (used.length >= 100) {
          return { status: 429, code: "manual_contact_limit",
            retryAfter: Math.ceil(Math.min(...used) + day - time) };
        }
        ownerState.manualTimes.push(time);
        contact.origin = "manual";
        contact.revision++;
      }
      return { status: 204 };
    }
    function setBlock(wantBlock, compatible = true) {
      if (!compatible) return admission503;
      const rejected = authorizeTarget(wantBlock);
      if (rejected) return rejected;
      if (owner === peer) return { status: 204 };
      if (wantBlock !== blocks.blockedBy.has(owner)) {
        if (wantBlock) blocks.blockedBy.add(owner);
        else blocks.blockedBy.delete(owner);
        blocks.version++;
      }
      return { status: 204 };
    }
    function setMode(mode, compatible) {
      if (!compatible) return admission503;
      if (auth.absentAccounts.has(owner)) return unauth401;
      if (mode !== "all" && mode !== "manual_contacts") return invalid422;
      ownerState.mode = mode;
      return { status: 200 };
    }
    function apply(event, compatible = true) {
      if (!compatible) return admission503;
      const [actor, recipient, message] = [event.actor, event.recipient, event.message].map(canonicalID);
      assert.equal(recipient, owner, "fixture dispatch uses the actual recipient");
      assert.equal(actor, peer, "fixture dispatch uses the actual sender");
      const expected = JSON.stringify([actor, recipient, event.revision]);
      if (auth.handled.has(message)) {
        return auth.handled.get(message) === expected
          ? { status: 204 } : { status: 409, code: "idempotency_conflict" };
      }
      const bothExist = !auth.absentAccounts.has(actor) && !auth.absentAccounts.has(recipient);
      if (bothExist && !blocks.blockedBy.size && contact.origin === absent && event.revision === currentRevision()) {
        contact.origin = "auto";
        contact.revision++;
      }
      auth.handled.set(message, expected);
      return { status: 204 };
    }
    return { snapshot, mutate, setMode, apply,
      block: (compatible) => setBlock(true, compatible),
      unblock: (compatible) => setBlock(false, compatible),
    };
  }
  const event = { message: "saved-1", actor: "A", recipient: "B", revision: "revision_1" };
  {
    const auth = authState();
    const owner = secondUserId;
    const peer = user.id;
    const otherPeer = "abcdef10-0000-4000-8000-000000000010";
    const other = contacts({ auth, owner, peer: otherPeer, origin: "manual", manualTimes: Array(100).fill(now) });
    const reverse = contacts({ auth, owner: peer, peer: owner, origin: "manual" });
    const self = contacts({ auth, owner, peer: owner.toUpperCase() });
    const invalid = contacts({ auth, owner, peer: "not-a-uuid" });
    const missing = contacts({ auth, owner: owner.toUpperCase(), peer: peer.toUpperCase() });
    auth.absentAccounts.add(peer);
    for (const [target, put, deletion] of [
      [self, invalid422, { status: 204 }],
      [invalid, invalid422, invalid422],
      [missing, missing404, { status: 204 }],
    ]) {
      const current = target.snapshot();
      const others = [other.snapshot(), reverse.snapshot()];
      assert.deepEqual(target.mutate("put"), put, "invalid target fails even at capacity");
      assert.deepEqual(target.block(), put);
      assert.deepEqual(target.snapshot(), current, "a rejected PUT does not change state or quota");
      assert.deepEqual(target.unblock(), deletion);
      assert.deepEqual(target.snapshot(), current, "no block to remove");
      assert.deepEqual(target.mutate("delete"), deletion);
      assert.deepEqual(target.mutate("delete"), deletion, "same response on repeated deletion");
      if (target === missing) {
        const after = target.snapshot();
        assert.equal(after.origin, absent);
        assert.equal(after.revision, current.revision + 2, "accepted distinct-target DELETE still invalidates its marker");
        assert.deepEqual({ ...after, revision: current.revision, contactRevision: current.contactRevision }, current);
      } else {
        assert.deepEqual(target.snapshot(), current, "self or malformed DELETE has no effect");
      }
      assert.deepEqual([other.snapshot(), reverse.snapshot()], others);
    }
    const before = reverse.snapshot();
    assert.deepEqual(reverse.mutate("put"), unauth401);
    assert.deepEqual(reverse.mutate("delete"), unauth401);
    assert.deepEqual(reverse.block(), unauth401);
    assert.deepEqual(reverse.unblock(), unauth401);
    assert.deepEqual(reverse.setMode("manual_contacts", true), unauth401);
    assert.deepEqual(reverse.snapshot(), before, "a missing actor cannot write");
    const validOwner = other.snapshot();
    assert.deepEqual(other.setMode("bad_mode", true), invalid422);
    assert.deepEqual(other.snapshot(), validOwner);
  }
  {
    const auth = authState();
    const actor = user.id;
    const recipient = secondUserId;
    const canonical = { message: "abcdef11-0000-4000-8000-000000000011", actor, recipient, revision: "revision_1" };
    const mixed = { ...canonical, message: canonical.message.toUpperCase(),
      actor: actor.toUpperCase(), recipient: recipient.toUpperCase() };
    const first = contacts({ auth, owner: recipient, peer: actor });
    const alias = contacts({ auth, owner: mixed.recipient, peer: mixed.actor });
    const reverse = contacts({ auth, owner: mixed.actor, peer: mixed.recipient });
    assert.equal(reverse.block().status, 204);
    assert.ok(first.snapshot().blocked && alias.snapshot().blocked);
    assert.equal(reverse.unblock().status, 204);
    assert.equal(first.snapshot().contactRevision, alias.snapshot().contactRevision);
    const fresh = { ...canonical, revision: first.snapshot().contactRevision };
    assert.deepEqual(first.apply(fresh), { status: 204 });
    const before = alias.snapshot();
    assert.deepEqual(alias.apply({ ...mixed, revision: fresh.revision }), { status: 204 });
    assert.deepEqual(alias.snapshot(), before, "UUID casing does not create a second ledger entry or pair");
    assert.equal(before.origin, "auto");
    assert.equal(before.handled.length, 1);
    assert.deepEqual(alias.apply({ ...mixed, revision: fresh.revision.toUpperCase() }),
      { status: 409, code: "idempotency_conflict" }, "opaque revisions remain case-sensitive");
  }
  {
    const old = contacts({ origin: "manual" });
    assert.equal(old.apply(event).status, 204);
    assert.equal(old.snapshot().origin, "manual", "an old/manual record cannot be downgraded");
    assert.equal(old.snapshot().manualTimes.length, 0, "backfill is not a manual action");
  }
  for (const plan of [["put", "auto"], ["auto", "put"]]) {
    const c = contacts();
    for (const step of plan) {
      assert.equal((step === "auto" ? c.apply(event) : c.mutate(step)).status, 204);
    }
    assert.equal(c.snapshot().origin, "manual");
    assert.equal(c.snapshot().manualTimes.length, 1, "promotion or concurrent explicit add consumes one");
    assert.equal(c.mutate("put").status, 204);
    assert.equal(c.apply(event).status, 204);
    assert.equal(c.snapshot().origin, "manual");
    assert.equal(c.snapshot().manualTimes.length, 1);
  }
  {
    const times = Array(99).fill(now - day + 1);
    const auth = authState();
    const c = contacts({ auth, manualTimes: times });
    const another = contacts({ auth, peer: "C" });
    assert.equal(c.apply(event).status, 204);
    assert.equal(times.length, 99);
    assert.equal(c.mutate("put").status, 204);
    assert.equal(times.length, 100);
    assert.deepEqual(another.mutate("put"), { status: 429, code: "manual_contact_limit", retryAfter: 1 });
    assert.equal(c.mutate("put").status, 204, "manual repeat succeeds at capacity");
    assert.equal(c.mutate("delete").status, 204);
    assert.equal(times.length, 100, "deletion does not refund a slot");
    assert.equal(another.mutate("put", { time: now + 1 }).status, 204);
  }
  {
    const c = contacts({ manualTimes: Array(100).fill(now - day + 0.125) });
    assert.deepEqual(c.mutate("put"), { status: 429, code: "manual_contact_limit", retryAfter: 1 });
    assert.equal(c.mutate("put", { time: now + 0.125 }).status, 204, "left boundary expires exactly");
  }
  {
    // These tags belong to local request context, never to the wire body.
    const context = { account: secondUserId, session: "current-B" };
    const actionContext = { ...context, generation: 1 };
    const readContext = { ...context, generation: 2, reconciles: actionContext.generation };
    const sameScope = (first, second) => canonicalID(first.account) === canonicalID(second.account)
      && first.session === second.session && first.resource === second.resource;
    const active = (resource, overrides = {}) => ({
      ...context, resource, generation: 2, latestMutation: 1, pendingWrites: 0, ...overrides,
    });
    function planReadAfterUnknown(action, latest) {
      if (!sameScope(action, latest)) return "ignore";
      // A newer operation suppresses stale UI results, not the need to
      // refresh current state. Do not retry the old request.
      return latest.pendingWrites ? "defer_refresh" : "read_current";
    }
    function reconcileUnknown(action, freshRead, latest = active(action.resource)) {
      if (freshRead?.status !== 200 || !sameScope(action, freshRead) || !sameScope(freshRead, latest)
          || latest.pendingWrites || freshRead.generation !== latest.generation
          || freshRead.generation <= action.generation || freshRead.reconciles !== action.generation) {
        return "state_unknown";
      }
      if (!validateRead(action.resource, freshRead)) return "state_unknown";
      if (latest.latestMutation !== action.generation) return "refresh_only";
      const body = freshRead.body;
      const peer = canonicalID(action.peer);
      const current = action.resource === "contacts"
        ? body.contacts.find(({ id }) => canonicalID(id) === peer)?.origin ?? absent
        : action.resource === "mode" ? body.mode : body.user_ids.some((id) => canonicalID(id) === peer);
      return current === action.desired ? "no_write_needed" : "new_explicit_intent";
    }
    const headers = { "cache-control": "private, no-store", "content-type": "application/json; charset=utf-8" };
    const contactPut = { ...actionContext, resource: "contacts", peer: user.id, desired: "manual" };
    const contactDelete = { ...contactPut, desired: absent };
    const modePut = { ...actionContext, resource: "mode", desired: "manual_contacts" };
    const blockPut = { ...actionContext, resource: "blocks", peer: user.id, desired: true };
    const blockDelete = { ...blockPut, desired: false };
    const currentView = (c, overrides = {}) => ({
      ...readContext, status: 200, resource: "contacts", headers,
      body: {
        origins_included: true,
        contacts: c.snapshot().origin === absent ? [] : [{ ...user, origin: c.snapshot().origin }],
      },
      ...overrides,
    });
    const modeView = (c, overrides = {}) => ({
      ...readContext, status: 200, resource: "mode", headers, body: { mode: c.snapshot().mode }, ...overrides,
    });
    const blockView = (c, overrides = {}) => ({
      ...readContext, status: 200, resource: "blocks", headers,
      body: { user_ids: c.snapshot().ownBlock ? [user.id] : [] },
      ...overrides,
    });
    const auth = authState();
    const firstDevice = contacts({ auth });
    const secondDevice = contacts({ auth });
    // Enumerate each response's actual successful body, then reject
    // malformed/headerless/wrong-scope siblings before interpreting state.
    for (const [action, current, badBodies] of [
      [contactDelete, currentView(firstDevice), [
        null, { contacts: [] }, { origins_included: false, contacts: [] },
        { origins_included: true, contacts: [null] },
        { origins_included: true, contacts: [user] },
        { origins_included: true, contacts: [{ ...user, origin: "untyped" }] },
        { origins_included: true, contacts: [{ ...user, id: "urn:uuid:" + user.id, origin: "manual" }] },
        { origins_included: true, contacts: [
          { ...user, origin: "auto" }, { ...user, id: user.id.toUpperCase(), origin: "manual" },
        ] },
        { origins_included: true, contacts: [], blocked_by: [secondUserId] },
      ]],
      [{ ...modePut, desired: "all" }, modeView(firstDevice), [
        null, {}, { mode: "invalid" }, { mode: "all", user_id: user.id },
      ]],
      [blockDelete, blockView(firstDevice), [
        null, {}, { user_ids: [null] }, { user_ids: ["invalid"] },
        { user_ids: ["urn:uuid:" + user.id] },
        { user_ids: [secondUserId, secondUserId] },
        { user_ids: [secondUserId, secondUserId.toUpperCase()] },
        { user_ids: [user.id, secondUserId] },
        { user_ids: [], blocked_by: [secondUserId] },
      ]],
    ]) {
      assert.equal(reconcileUnknown(action, current), "no_write_needed");
      for (const bad of badBodies) {
        assert.equal(reconcileUnknown(action, { ...current, body: bad }),
          "state_unknown", JSON.stringify([action.resource, bad]));
      }
      for (const overrides of [
        { headers: undefined },
        { headers: { "content-type": "application/json" } },
        { headers: { "cache-control": "private, no-store" } },
        { headers: { ...headers, "cache-control": "no-store" } },
        { headers: { ...headers, "cache-control": "private" } },
        { headers: { ...headers, "cache-control": "public" } },
        { headers: { ...headers, "content-type": "text/plain" } },
        { headers: { ...headers, "content-type": "application/json-invalid" } },
        { headers: { ...headers, "content-type": "invalid" } },
        { status: 503 }, { status: 404 }, { account: "C" },
        { session: "replaced-B" }, { resource: "unrelated" },
        { generation: 1 }, { generation: undefined }, { reconciles: undefined },
      ]) {
        assert.equal(reconcileUnknown(action, { ...current, ...overrides }), "state_unknown",
          JSON.stringify([action.resource, overrides]));
      }
    }
    for (const [oldAction, snapshot] of [
      [contactDelete, currentView(firstDevice)], [modePut, modeView(firstDevice)], [blockDelete, blockView(firstDevice)],
    ]) {
      const current = active(oldAction.resource);
      assert.equal(planReadAfterUnknown(oldAction, current), "read_current");
      for (const scope of [{ session: "new-login-B" }, { account: user.id }, { resource: "unrelated" }]) {
        assert.equal(planReadAfterUnknown(oldAction, { ...current, ...scope }), "ignore");
      }
      assert.equal(reconcileUnknown(oldAction, { ...snapshot, generation: 1 }, { ...current, generation: 1 }),
        "state_unknown", "a recovery read gets a generation of its own");
      assert.notEqual(reconcileUnknown(oldAction, snapshot), "state_unknown", "current response can be used");
      for (const latest of [
        { ...current, generation: 3 }, // New write or refresh started.
        { ...current, generation: 4 }, // More recent read already superseded the old one.
        { ...current, pendingWrites: 1 },
        { ...current, session: "new-login-B" },
        { ...current, account: user.id },
        { ...current, resource: "unrelated" },
      ]) {
        assert.equal(reconcileUnknown(oldAction, snapshot, latest), "state_unknown",
          "ignore a delayed snapshot: " + JSON.stringify(latest));
      }
      const newAction = { ...oldAction, generation: 3 };
      const newRead = { ...snapshot, generation: 4, reconciles: 3 };
      const latestRead = { ...current, generation: 4, latestMutation: 3 };
      assert.notEqual(reconcileUnknown(newAction, newRead, latestRead), "state_unknown");
      assert.equal(reconcileUnknown(oldAction, newRead, latestRead), "state_unknown",
        "the old action cannot consume a later operation's response");
    }
    // The transport can only tell us the write's result is unknown.
    // Model a GET that reads old state before commit, then loses the write
    // response, for each resource. This requires another read, not a write.
    for (const [action, read, commit, success] of [
      [contactPut, currentView, (c) => c.mutate("put"), 204],
      [modePut, modeView, (c) => c.setMode("manual_contacts", true), 200],
      [blockPut, blockView, (c) => c.block(), 204],
    ]) {
      const c = contacts();
      const duringWrite = active(action.resource, { pendingWrites: 1 });
      const stale = read(c, { reconciles: undefined }); // GET started before commit.
      assert.equal(planReadAfterUnknown(action, duringWrite), "defer_refresh");
      assert.equal(commit(c).status, success);
      const committed = c.snapshot();
      const onTimeout = { ...duringWrite, pendingWrites: 0 };
      assert.equal(planReadAfterUnknown(action, onTimeout), "read_current",
        "a GET issued during the write did not settle the resource");
      const latest = { ...onTimeout, generation: 3 };
      const fresh = read(c, { generation: latest.generation });
      assert.notDeepEqual(stale.body, fresh.body);
      assert.equal(reconcileUnknown(action, stale, latest), "state_unknown");
      assert.equal(reconcileUnknown(action, fresh, latest), "no_write_needed");
      assert.deepEqual(c.snapshot(), committed, "refresh does not touch the state");

      const newerInFlight = { ...latest, generation: 4, latestMutation: 4, pendingWrites: 1 };
      assert.equal(planReadAfterUnknown(action, newerInFlight), "defer_refresh");
      assert.equal(reconcileUnknown(action, fresh, newerInFlight), "state_unknown");
      const afterNewer = { ...newerInFlight, pendingWrites: 0 };
      assert.equal(planReadAfterUnknown(action, afterNewer), "read_current");
      const current = { ...afterNewer, generation: 5 };
      const after = read(c, { generation: 5 });
      assert.equal(reconcileUnknown(action, after, current), "refresh_only",
        "display current state without prompting action on the old intent");
      assert.equal(reconcileUnknown(action, after, { ...current, generation: 6 }), "state_unknown",
        "superseded read cannot clear the need for a current response");
      assert.equal(planReadAfterUnknown(action, { ...afterNewer, session: "new-login-B" }), "ignore",
        "read-only recovery still belongs to the original live session");
    }
    for (const [oldAction, write] of [
      [contactPut, (c) => c.mutate("put")], [blockPut, (c) => c.block()],
    ]) {
      const shared = authState();
      const first = contacts({ auth: shared });
      const other = contacts({ auth: shared, peer: "C" });
      assert.equal(write(first).status, 204);
      assert.equal(write(other).status, 204); // A later explicit write for a different peer.
      const otherID = "7e378c63-cc43-42ce-9441-01593de75dca";
      const body = oldAction.resource === "contacts"
        ? { origins_included: true, contacts: [
          { ...user, origin: first.snapshot().origin },
          { id: otherID, username: "Carol", avatar_version: null, origin: other.snapshot().origin },
        ] }
        : { user_ids: [[user.id, first], [otherID, other]].filter(([, state]) => state.snapshot().ownBlock)
          .map(([id]) => id).sort() };
      const settled = active(oldAction.resource, { generation: 3, latestMutation: 3 });
      assert.equal(planReadAfterUnknown(oldAction, settled), "read_current", "refresh the full list, not just the old peer");
      const current = { ...settled, generation: 4 };
      const response = { ...readContext, status: 200, resource: oldAction.resource, headers, body, generation: 4 };
      const before = [first.snapshot(), other.snapshot()];
      assert.equal(reconcileUnknown(oldAction, response, current), "refresh_only");
      assert.deepEqual([first.snapshot(), other.snapshot()], before);
    }
    const mixedContactView = currentView(firstDevice, {
      body: { origins_included: true, contacts: [{ ...user, origin: "manual" }] },
    });
    const mixedBlockView = blockView(firstDevice, { body: { user_ids: [user.id] } });
    const peer = user.id.toUpperCase();
    const account = context.account.toUpperCase();
    for (const [action, read, desiredResult] of [
      [contactDelete, mixedContactView, "new_explicit_intent"],
      [contactPut, mixedContactView, "no_write_needed"],
      [blockDelete, mixedBlockView, "new_explicit_intent"],
      [blockPut, mixedBlockView, "no_write_needed"],
    ]) {
      assert.equal(reconcileUnknown({ ...action, account, peer }, read), desiredResult,
        "an accepted expanded response cannot mistake different UUID casing for absence");
    }

    assert.equal(firstDevice.mutate("put").status, 204); // Reply lost on the first device.
    assert.equal(reconcileUnknown(contactPut, currentView(firstDevice)), "no_write_needed");
    assert.equal(secondDevice.mutate("delete").status, 204);
    assert.equal(reconcileUnknown(contactPut, currentView(firstDevice)), "new_explicit_intent");
    assert.equal(firstDevice.snapshot().origin, absent);
    assert.equal(firstDevice.snapshot().manualTimes.length, 1, "do not undo DELETE or spend a slot on read");
    assert.equal(reconcileUnknown(contactPut, null), "state_unknown");
    assert.equal(reconcileUnknown(contactPut, currentView(firstDevice, { body: { contacts: [] } })), "state_unknown");
    assert.equal(reconcileUnknown(contactPut, currentView(firstDevice, { account: "C" })), "state_unknown");

    assert.equal(firstDevice.mutate("put").status, 204); // A new explicit action.
    assert.equal(firstDevice.snapshot().origin, "manual");
    assert.equal(firstDevice.snapshot().manualTimes.length, 2);
    assert.equal(firstDevice.mutate("delete").status, 204); // Reply lost.
    assert.equal(secondDevice.mutate("put").status, 204);
    assert.equal(reconcileUnknown(contactDelete, currentView(firstDevice)), "new_explicit_intent");
    assert.equal(firstDevice.snapshot().origin, "manual", "do not undo an intervening PUT");

    assert.equal(firstDevice.setMode("manual_contacts", true).status, 200); // Reply lost.
    assert.equal(reconcileUnknown(modePut, modeView(firstDevice)), "no_write_needed");
    assert.equal(secondDevice.setMode("all", true).status, 200);
    assert.equal(reconcileUnknown(modePut, modeView(firstDevice)), "new_explicit_intent");
    assert.equal(firstDevice.snapshot().mode, "all", "do not undo the later choice of mode");
    assert.equal(reconcileUnknown(modePut, modeView(firstDevice, { status: 404 })), "state_unknown");
    assert.equal(reconcileUnknown(modePut, modeView(firstDevice, { session: "replaced-B" })), "state_unknown");

    assert.equal(firstDevice.block().status, 204); // Reply lost.
    assert.equal(reconcileUnknown(blockPut, blockView(firstDevice)), "no_write_needed");
    assert.equal(secondDevice.unblock().status, 204);
    assert.equal(reconcileUnknown(blockPut, blockView(firstDevice)), "new_explicit_intent");
    assert.ok(!firstDevice.snapshot().ownBlock, "do not re-block after another device unblocks");

    assert.equal(firstDevice.block().status, 204); // A fresh user decision.
    assert.equal(firstDevice.unblock().status, 204); // Reply lost.
    assert.equal(secondDevice.block().status, 204);
    assert.equal(reconcileUnknown(blockDelete, blockView(firstDevice)), "new_explicit_intent");
    assert.ok(firstDevice.snapshot().ownBlock, "do not undo a later block");
    assert.equal(reconcileUnknown(blockDelete, blockView(firstDevice, { status: 503 })), "state_unknown");
    assert.equal(reconcileUnknown(blockDelete, currentView(firstDevice)), "state_unknown",
      "a legacy contacts list is not a substitute for the block resource");

    assert.equal(firstDevice.unblock().status, 204);
    const reverse = contacts({ auth, owner: "A", peer: "B" });
    assert.equal(reverse.block().status, 204);
    assert.ok(firstDevice.snapshot().blocked && !firstDevice.snapshot().ownBlock);
    assert.equal(reconcileUnknown(blockDelete, blockView(firstDevice)), "no_write_needed",
      "the read describes only the owner's block, not the other actor's block");
    assert.ok(firstDevice.snapshot().blocked, "reconciliation doesn't remove the opposite block");
  }
  {
    // At rollback an incompatible handler must not confirm/consume anything.
    const fencedAuth = authState();
    const fenced = contacts({ auth: fencedAuth });
    const previous = fenced.snapshot();
    assert.deepEqual(fenced.mutate("put", { compatible: false }), admission503);
    assert.deepEqual(fenced.mutate("delete", { compatible: false }), admission503);
    assert.deepEqual(fenced.block(false), admission503);
    assert.deepEqual(fenced.unblock(false), admission503);
    assert.deepEqual(fenced.setMode("manual_contacts", false), admission503);
    assert.deepEqual(fenced.apply(event, false), admission503);
    assert.deepEqual(fenced.snapshot(), previous);
    const reopened = contacts({ auth: fencedAuth });
    assert.equal(reopened.apply(event).status, 204, "recovery resumes original untouched intent");
    assert.equal(reopened.snapshot().origin, "auto", "503 was not a deletion confirmation");

    const shared = authState();
    const supported = contacts({ auth: shared });
    const differentRecipient = contacts({ auth: shared, owner: "C" });
    const differentSender = contacts({ auth: shared, peer: "D" });
    assert.equal(supported.mutate("delete").status, 204, "compatible empty DELETE is accepted");
    assert.equal(supported.snapshot().revision, 2);
    assert.equal(supported.apply(event).status, 204);
    assert.equal(supported.snapshot().origin, absent, "queued stale intent cannot create a deleted contact");
    const reopenedNoOp = contacts({ auth: shared });
    const beforeReplay = reopenedNoOp.snapshot();
    assert.equal(reopenedNoOp.apply(event).status, 204, "lost response on no-op is replayable after reopen");
    const conflict = { status: 409, code: "idempotency_conflict" };
    assert.deepEqual(reopenedNoOp.apply({ ...event, revision: "revision_2" }), conflict);
    assert.deepEqual(differentRecipient.apply({ ...event, recipient: "C" }), conflict);
    assert.deepEqual(differentSender.apply({ ...event, actor: "D" }), conflict);
    assert.deepEqual(reopenedNoOp.snapshot(), beforeReplay);
    assert.equal(differentRecipient.snapshot().origin, absent, "another recipient must not reuse handled message_id");
    assert.equal(differentSender.snapshot().origin, absent, "another sender must not reuse handled message_id");

    const receivedAuth = authState();
    const received = contacts({ auth: receivedAuth });
    assert.equal(received.apply(event).status, 204);
    const otherPair = contacts({ auth: receivedAuth, owner: "E" });
    assert.deepEqual(otherPair.apply({ ...event, recipient: "E" }), conflict);
    assert.equal(otherPair.snapshot().origin, absent, "success also reserves message_id globally");
    const before = received.snapshot();
    assert.equal(received.apply(event).status, 204);
    assert.deepEqual(received.snapshot(), before, "lost response on a success is replayable");
    assert.equal(received.mutate("delete").status, 204);
    assert.equal(received.apply(event).status, 204);
    assert.equal(received.snapshot().origin, absent, "replay of a successful intent cannot resurrect a contact");

    const modeChanged = contacts();
    assert.equal(modeChanged.setMode("manual_contacts", true).status, 200);
    assert.equal(modeChanged.apply(event).status, 204, "accepted all-mode intent retains its original decision");
    assert.equal(modeChanged.snapshot().origin, "auto");
    assert.deepEqual(decide({ senderExists: true, recipientExists: true,
      mode: modeChanged.snapshot().mode, recipientOrigin: modeChanged.snapshot().origin }), deny,
    "auto from a prior accepted message is not manual in the new mode");

  }
  {
    // All nonempty subsets of accounts disappearing after a successful
    // first send but before its pending intent reaches Auth.
    for (const missing of [["A"], ["B"], ["A", "B"]]) {
      const h = history();
      assert.equal(h.send({ key: "first-before-account-disappears" }), "saved-1");
      assert.deepEqual(h.counts(), [1, 1, 1]);
      const pending = h.pending[0];
      const auth = authState();
      const receiver = contacts({ auth });
      for (const id of missing) auth.absentAccounts.add(id);
      assert.equal(receiver.apply(pending).status, 204);
      assert.equal(receiver.snapshot().origin, absent, "an absent sender or recipient makes delivery a no-op");
      assert.equal(receiver.snapshot().handled.length, 1, "the no-op reserves message_id globally");
      assert.equal(receiver.apply(pending).status, 204, "an exact repeat during account absence is replayable");
      // Even if both IDs are present again, replaying the processed event
      // does not change the result, regardless of current eligibility.
      auth.absentAccounts.clear();
      const restored = contacts({ auth });
      const old = restored.snapshot();
      assert.equal(restored.apply(pending).status, 204);
      assert.deepEqual(restored.snapshot(), old);
      assert.equal(restored.snapshot().origin, absent);
      const conflict = { status: 409, code: "idempotency_conflict" };
      assert.deepEqual(restored.apply({ ...pending, revision: "revision_2" }), conflict);
      const other = contacts({ auth, owner: "C" });
      assert.deepEqual(other.apply({ ...pending, recipient: "C" }), conflict);
      assert.equal(other.snapshot().origin, absent);
      assert.equal(h.send({ key: "later-after-no-op" }), "saved-2");
      assert.deepEqual(h.counts(), [2, 2, 1], "the no-op did not start a later auto attempt");
    }
  }
  {
    const reverse = { ...event, message: "saved-2", actor: "B", recipient: "A" };
    for (const blockedBy of ["A", "B"]) {
      for (const arrival of ["while-blocked", "after-unblock"]) {
        const auth = authState();
        const a = contacts({ auth, owner: "A", peer: "B" });
        const b = contacts({ auth, owner: "B", peer: "A" });
        const actor = blockedBy === "A" ? a : b;
        const other = blockedBy === "A" ? b : a;
        const markers = () => [a.snapshot().contactRevision, b.snapshot().contactRevision];
        const initial = markers();
        assert.equal(actor.unblock().status, 204); // A no-op with no block.
        assert.deepEqual(markers(), initial);
        assert.equal(actor.block().status, 204);
        const blocked = markers();
        assert.notEqual(blocked[0], initial[0]);
        assert.notEqual(blocked[1], initial[1], "the other direction is also invalidated");
        assert.ok(actor.snapshot().ownBlock && !other.snapshot().ownBlock);
        assert.ok(a.snapshot().blocked && b.snapshot().blocked);
        assert.equal(actor.block().status, 204);
        assert.deepEqual(markers(), blocked, "repeated block is a no-op");
        if (arrival === "after-unblock") {
          assert.equal(actor.unblock().status, 204);
          const unblocked = markers();
          assert.notEqual(unblocked[0], initial[0], "unblock must not restore the old marker");
          assert.notEqual(unblocked[1], initial[1]);
          assert.notEqual(unblocked[0], blocked[0]);
          assert.notEqual(unblocked[1], blocked[1]);
          assert.ok(!a.snapshot().blocked && !b.snapshot().blocked);
          assert.equal(actor.unblock().status, 204);
          assert.deepEqual(markers(), unblocked);
        }
        // Separate histories per arrival. A post-unblock no-op cannot be
        // explained by prior deduplication: neither event has arrived yet.
        assert.equal(b.apply(event).status, 204);
        assert.equal(a.apply(reverse).status, 204);
        assert.equal(a.snapshot().origin, absent);
        assert.equal(b.snapshot().origin, absent);
        if (arrival === "while-blocked") assert.equal(actor.unblock().status, 204);
        assert.equal(b.apply(event).status, 204);
        assert.equal(a.apply(reverse).status, 204);
        assert.equal(a.snapshot().origin, absent, "a prior no-op is still replayable after unblock");
        assert.equal(b.snapshot().origin, absent);
      }
    }

    const auth = authState();
    const a = contacts({ auth, owner: "A", peer: "B" });
    assert.equal(a.block().status, 204);
    // Shared history must exist for the opposite direction even if its
    // contact record was absent when the block took effect.
    const b = contacts({ auth, owner: "B", peer: "A" });
    assert.notEqual(b.snapshot().contactRevision, event.revision);
    assert.equal(b.block().status, 204);
    assert.equal(a.unblock().status, 204);
    assert.ok(!a.snapshot().ownBlock && b.snapshot().ownBlock);
    assert.ok(a.snapshot().blocked && b.snapshot().blocked, "the other owner's block survives");
    const justBeforeNoOp = b.snapshot().contactRevision;
    assert.equal(a.unblock().status, 204);
    assert.equal(b.snapshot().contactRevision, justBeforeNoOp);
    assert.equal(b.apply(event).status, 204);
    assert.equal(b.snapshot().origin, absent);
    // Even a matching marker is insufficient while blocked. In practice
    // Auth wouldn't issue a fresh hint in this blocked snapshot.
    assert.equal(b.apply({ ...event, message: "current-marker", revision: justBeforeNoOp }).status, 204);
    assert.equal(b.snapshot().origin, absent);

    const earlierCommit = authState();
    const received = contacts({ auth: earlierCommit });
    const sender = contacts({ auth: earlierCommit, owner: "A", peer: "B" });
    assert.equal(received.apply(event).status, 204);
    assert.equal(sender.block().status, 204);
    assert.equal(sender.unblock().status, 204);
    assert.equal(received.snapshot().origin, "auto", "block operations do not delete contacts");
    assert.equal(received.apply(event).status, 204, "an already applied event still returns its ACK");
    assert.equal(received.mutate("delete").status, 204);
    assert.equal(received.apply(event).status, 204);
    assert.equal(received.snapshot().origin, absent, "successful replay cannot revive a removed contact");
  }
  assert.equal(policyCases, 576);
  console.log("Contract fixtures: 576 policy snapshots, first/retry/order, manual quota and rollback/recovery");
};

// A reference oracle for the planned contract, not an Auth/History runtime test.
// Keep the axes and expected outcomes explicit so each downstream implementation
// can rerun them through its real entry points.
const assert = require("node:assert/strict");

module.exports = ({ validateDecision, examples }) => {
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
    function send({ actor = "A", recipient = "B", chatId = [actor, recipient].sort().join(":"),
      key, body = "fixture", attachmentIds = [], replyToMessageId = "", member = true,
      decision = examples.allWithoutContact.value, store = "ok", writable = true }) {
      // The public send contract uses chat, sender and client message UUID.
      // Compare already canonical IDs exactly, including order and optional reply.
      if (!member) return "forbidden";
      const operation = JSON.stringify([chatId, actor, key]);
      const fingerprint = JSON.stringify([body, attachmentIds, replyToMessageId]);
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
      markPrior: (actor, recipient) => seenDirections.add(JSON.stringify([actor, recipient])),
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
  function authState() {
    // Durable Auth scope: handled events span all pairs; quotas/mode are
    // per owner; origins, block state and revisions are per directed pair.
    return { handled: new Map(), owners: new Map(), pairs: new Map() };
  }
  function contacts({ auth = authState(), owner = "B", peer = "A", origin = absent,
    manualTimes = [], revision = 1 } = {}) {
    const pair = JSON.stringify([owner, peer]);
    if (!auth.owners.has(owner)) auth.owners.set(owner, { manualTimes, mode: "all" });
    if (!auth.pairs.has(pair)) auth.pairs.set(pair, { origin, revision, blocked: false });
    const ownerState = auth.owners.get(owner);
    const contact = auth.pairs.get(pair);
    const snapshot = () => ({
      ...contact, mode: ownerState.mode, manualTimes: [...ownerState.manualTimes], handled: [...auth.handled],
    });
    function mutate(op, { compatible = true, time = now } = {}) {
      if (!compatible) return admission503;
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
    function block(compatible) {
      if (!compatible) return admission503;
      if (!contact.blocked) {
        contact.blocked = true;
        contact.revision++;
      }
      return { status: 204 };
    }
    function setMode(mode, compatible) {
      if (!compatible) return admission503;
      ownerState.mode = mode;
      return { status: 200 };
    }
    function apply(event, compatible = true) {
      if (!compatible) return admission503;
      assert.equal(event.recipient, owner, "fixture dispatch uses the actual recipient");
      assert.equal(event.actor, peer, "fixture dispatch uses the actual sender");
      const expected = JSON.stringify([event.actor, event.recipient, event.revision]);
      if (auth.handled.has(event.message)) {
        return auth.handled.get(event.message) === expected
          ? { status: 204 } : { status: 409, code: "idempotency_conflict" };
      }
      if (!contact.blocked && contact.origin === absent && event.revision === "revision_" + contact.revision) {
        contact.origin = "auto";
        contact.revision++;
      }
      auth.handled.set(event.message, expected);
      return { status: 204 };
    }
    return { snapshot, mutate, block, setMode, apply };
  }
  const event = { message: "saved-1", actor: "A", recipient: "B", revision: "revision_1" };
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
    // Reconciliation is a read, not another write. The account tag is UI
    // request context (not a public response field).
    function reconcileUnknown(op, owner, peer, freshRead) {
      if (freshRead?.account !== owner || freshRead?.body?.origins_included !== true) return "state_unknown";
      const current = freshRead.body.contacts.find(({ id }) => id === peer)?.origin ?? absent;
      const desired = op === "put" ? "manual" : absent;
      return current === desired ? "no_write_needed" : "new_explicit_intent";
    }
    const currentView = (c, account = "B") => ({
      account,
      body: {
        origins_included: true,
        contacts: c.snapshot().origin === absent ? [] : [{ id: "A", origin: c.snapshot().origin }],
      },
    });
    const auth = authState();
    const firstDevice = contacts({ auth });
    const secondDevice = contacts({ auth });
    assert.equal(firstDevice.mutate("put").status, 204); // Reply lost on the first device.
    assert.equal(reconcileUnknown("put", "B", "A", currentView(firstDevice)), "no_write_needed");
    assert.equal(secondDevice.mutate("delete").status, 204);
    assert.equal(reconcileUnknown("put", "B", "A", currentView(firstDevice)), "new_explicit_intent");
    assert.equal(firstDevice.snapshot().origin, absent);
    assert.equal(firstDevice.snapshot().manualTimes.length, 1, "do not undo DELETE or spend a slot on read");
    assert.equal(reconcileUnknown("put", "B", "A", null), "state_unknown");
    assert.equal(reconcileUnknown("put", "B", "A", { account: "B", body: { contacts: [] } }), "state_unknown");
    assert.equal(reconcileUnknown("put", "B", "A", currentView(firstDevice, "C")), "state_unknown");

    assert.equal(firstDevice.mutate("put").status, 204); // A new explicit action.
    assert.equal(firstDevice.snapshot().origin, "manual");
    assert.equal(firstDevice.snapshot().manualTimes.length, 2);
    assert.equal(firstDevice.mutate("delete").status, 204); // Reply lost.
    assert.equal(secondDevice.mutate("put").status, 204);
    assert.equal(reconcileUnknown("delete", "B", "A", currentView(firstDevice)), "new_explicit_intent");
    assert.equal(firstDevice.snapshot().origin, "manual", "do not undo an intervening PUT");
  }
  {
    // At rollback an incompatible handler must not confirm/consume anything.
    const fencedAuth = authState();
    const fenced = contacts({ auth: fencedAuth });
    const previous = fenced.snapshot();
    assert.deepEqual(fenced.mutate("put", { compatible: false }), admission503);
    assert.deepEqual(fenced.mutate("delete", { compatible: false }), admission503);
    assert.deepEqual(fenced.block(false), admission503);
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

    const blockedLater = contacts();
    assert.equal(blockedLater.block(true).status, 204);
    assert.equal(blockedLater.apply(event).status, 204);
    assert.equal(blockedLater.snapshot().origin, absent);
  }
  assert.equal(policyCases, 576);
  console.log("Contract fixtures: 576 policy snapshots, first/retry/order, manual quota and rollback/recovery");
};

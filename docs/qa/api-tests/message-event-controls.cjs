// #305: offline contract vectors. No mutation handlers or HTTP routes are live yet.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Ajv = require("ajv/dist/2020");
const addFormats = require("ajv-formats");
const YAML = require("yaml");
const { responseSchema, specs } = require("./collection/schema.cjs");

const contract = YAML.parse(fs.readFileSync(
  path.resolve(__dirname, "../../../api/openapi/history-events.yaml"), "utf8",
));
const schemas = specs.history.components.schemas;
const ajv = new Ajv({ strict: true });
addFormats(ajv);
ajv.addFormat("int64", { type: "number", validate: Number.isSafeInteger });
ajv.addKeyword({ keyword: "components", valid: true });
ajv.addKeyword({
  keyword: "x-maxUtf8Bytes", type: "string", schemaType: "number",
  validate: (n, s) => s.isWellFormed() && Buffer.byteLength(s) <= n,
});
ajv.addSchema({ components: specs.history.components }, "https://contract.test/history.yaml");
function response(route) {
  const operation = contract.paths["/chats/{chat_id}/" + route].get;
  const ok = operation.responses["200"];
  assert.equal(ok.headers["Cache-Control"].$ref, "#/components/headers/NoStore");
  return ajv.compile({
    $id: "https://contract.test/" + route,
    components: contract.components,
    ...ok.content["application/json"].schema,
  });
}
const snapshot = response("message-snapshot");
const page = response("message-events");
assert.deepEqual(contract.security, [{ accessToken: [] }]);

// Serialize the complete envelope, not a byte estimate of only the payload.
// Escape each UTF-16 code unit: an astral point becomes two \uXXXX escapes.
const wire = (event) => JSON.stringify(event).replace(/[&\u0080-\uFFFF]/g,
  (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const limit = 64 * 1024;
function measure(event) {
  const encoded = wire(event);
  const bytes = Buffer.byteLength(encoded, "utf8");
  assert.ok(bytes <= limit, event.type + " exceeds 64 KiB: " + bytes);
  assert.deepEqual(JSON.parse(encoded), event);
  return bytes;
}
function budget(envelope, attachment) {
  const { chat_id, message_id, seq, sender_id } = envelope.payload;
  const maxFiles = schemas.AttachmentLimits.properties.max_files_per_message.maximum;
  const body = "📎".repeat(schemas.Message.properties.body.maxLength);
  const file_name = "&".repeat(schemas.AttachmentFileName["x-maxUtf8Bytes"]);
  const attachments = Array.from({ length: maxFiles }, (_, i) => ({
    ...attachment, file_name,
    id: "70000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"),
  }));
  const payload = { ...envelope.payload, body, attachments };
  const base = measure({ ...envelope, payload });
  // Reservation only: full quotes, reactions and author profiles stay out of WS.
  const extended = { ...payload, has_reply: true, has_reactions: true, author_version: seq };
  const reserved = measure({ ...envelope, payload: extended });
  assert.equal(extended.author_version, Number.MAX_SAFE_INTEGER);
  assert.ok(reserved > base);
  const ref = { chat_id, message_id, seq, message_seq: seq - 1 };
  const command = { chat_id, message_id, command_id: envelope.id };
  for (const [action, type] of [
    ["edit", "message.edited"], ["hide", "message.hidden"], ["delete", "message.deleted"],
  ]) {
    measure({ ...envelope, type, payload: ref });
    measure({ ...envelope, type: "message.mutation_ack",
      payload: { ...ref, command_id: command.command_id, type } });
    measure({ ...envelope, type: "message." + action,
      payload: action === "edit" ? { ...command, body } : command });
  }
  // Exact boundary and one byte over, including the JSON field overhead.
  const padded = (extra) => ({ ...envelope, payload: { ...extended, extra } });
  const n = limit - measure(padded(""));
  assert.equal(measure(padded("a".repeat(n))), limit);
  assert.throws(() => measure(padded("a".repeat(n + 1))), /65537/);
  assert.throws(() => measure({ ...envelope, payload: { ...extended, quote: body } }), /exceeds/);
  console.log(`WS: ${base} bytes; with reply/reactions/author: ${reserved} bytes`);
  return { id: message_id, chat_id, sender_id, seq: 7, body, attachments,
    created_at: "2026-12-16T00:00:00Z" };
}

// Example in docs/message-events.md: two accounts, one filtered page, an
// operation after the bound and a late response from before the deletion.
function recovery(message) {
  const state = { status: "visible", version_seq: 7, message };
  const first = { snapshot_seq: 40, last_message_seq: 39, items: [state], next_before_seq: 7 };
  assert.ok(snapshot(first), JSON.stringify(snapshot.errors));
  assert.ok(!snapshot({ ...first, snapshot_seq: Number.MAX_SAFE_INTEGER + 1 }));
  const target = { message_id: message.id, message_seq: 7 };
  const hidden = { type: "message.hidden", seq: 41, message_seq: 39,
    message_id: "40000000-0000-4000-8000-000000000039",
    state: { status: "hidden", version_seq: 41 } };
  const edited = { ...target, type: "message.edited", seq: 42, state: {
    ...state, version_seq: 42, edited_at: "2026-12-17T00:00:00Z",
    message: { ...message, body: "Изменено" },
  } };
  const created = { type: "message.new", seq: 43, message_seq: 43,
    message_id: "40000000-0000-4000-8000-000000000043" };
  created.state = { status: "visible", version_seq: 43,
    message: { ...message, id: created.message_id, seq: 43 } };
  const deleted = { ...target, type: "message.deleted", seq: 44,
    state: { status: "deleted", version_seq: 44 } };
  const log = [hidden, edited, created, deleted];
  function scan(reader, after, through) {
    const row = log.find((e) => e.seq > after && e.seq <= through);
    const next = row?.seq ?? through;
    const events = !row || (row === hidden && reader !== "B") ? [] : [row];
    const result = { through_seq: through, next_after_seq: next, has_more: next < through, events };
    assert.ok(page(result), JSON.stringify(page.errors));
    return result;
  }
  const gap = scan("A", 40, 43);
  assert.deepEqual(gap, { through_seq: 43, next_after_seq: 41, has_more: true, events: [] });
  assert.deepEqual(scan("B", 40, 43).events, [hidden]);
  assert.deepEqual(scan("A", gap.next_after_seq, 43).events, [edited]);
  assert.equal(scan("A", 42, 43).has_more, false);
  assert.deepEqual(scan("A", 43, 44).events, [deleted]);
  assert.equal(scan("A", 43, 43).next_after_seq, 43);
  const stale = { ...edited, state: deleted.state };
  assert.ok(page({ ...gap, next_after_seq: 42, events: [stale] }));
  for (const bad of [
    { ...deleted, state }, { ...hidden, state }, { ...edited, state: hidden.state },
    { ...deleted, state: { ...deleted.state, message } }, { ...hidden, actor_id: message.sender_id },
    { ...edited, seq: 0 }, { ...edited, message_seq: 0 },
  ]) assert.ok(!page({ through_seq: 44, next_after_seq: 44, has_more: false, events: [bad] }));
  const versions = new Map([[message.id, state]]);
  for (const e of [edited, edited, stale, deleted, edited, { ...edited, state }]) {
    if (e.state.version_seq > versions.get(e.message_id).version_seq)
      versions.set(e.message_id, e.state);
  }
  assert.deepEqual(versions.get(message.id), { status: "deleted", version_seq: 44 });
}


/** Decision vectors for #305; these do not execute REST, RPC or a socket writer. */
function reviewVectors() {
  const { response: error, validate } = responseSchema("history", "/chats/{chat_id}/read", "post", 422);
  const example = error.content["application/json"].example;
  assert.equal(example.code, "validation_error");
  assert.ok(validate(example), JSON.stringify(validate.errors));
  assert.equal(validate({ ...example, code: "invalid_seq" }), false);
  assert.ok(validate.errors.some((entry) => entry.instancePath === "/code" && entry.keyword === "const"));

  // 41 and 44 are creations. 42 is a mutation; 43 is unused. 44 remains
  // a creation position after deletion, but a later operation is not one.
  const receipts = { privateRead: 41, privateDelivered: 41, publicRead: 41, publicDelivered: 41 };
  function acknowledge({ member = true, active = true, mode = "ws-read", seq }) {
    if (!member) return { http: [403, "chat_membership_required"], ws: "forbidden",
      rpc: "PERMISSION_DENIED", receipts, broadcast: false };
    if (seq < 0 || seq > 45 || (active && ![0, 41, 44].includes(seq)))
      return { http: [422, "validation_error"], ws: "invalid_seq", rpc: "OUT_OF_RANGE",
        receipts, broadcast: false };
    const next = Math.max(receipts.publicRead, seq);
    if (mode === "rest-read") return { receipts: { ...receipts, privateRead: next,
      privateDelivered: next } };
    if (mode === "ws-delivered") return { receipts: { ...receipts, publicDelivered: next } };
    assert.equal(mode, "ws-read");
    return { receipts: { privateRead: next, privateDelivered: next,
      publicRead: next, publicDelivered: next } };
  }
  for (const mode of ["rest-read", "ws-read", "ws-delivered"]) {
    const rejection = { http: [422, example.code], ws: "invalid_seq", rpc: "OUT_OF_RANGE",
      receipts, broadcast: false };
    assert.deepEqual(acknowledge({ mode, seq: 42 }), rejection);
    assert.deepEqual(acknowledge({ mode, seq: 43 }), rejection);
    assert.equal(acknowledge({ mode, member: false, seq: 42 }).rpc, "PERMISSION_DENIED");
    assert.deepEqual(acknowledge({ mode, seq: 0 }).receipts, receipts);
  }
  assert.equal(acknowledge({ active: false, seq: 42 }).receipts.publicRead, 42);
  assert.equal(acknowledge({ seq: 44 }).receipts.publicRead, 44);
  assert.deepEqual(acknowledge({ mode: "rest-read", seq: 44 }).receipts,
    { ...receipts, privateRead: 44, privateDelivered: 44 });
  assert.deepEqual(acknowledge({ mode: "ws-delivered", seq: 44 }).receipts,
    { ...receipts, publicDelivered: 44 });
  assert.equal(acknowledge({ seq: 45 }).rpc, "OUT_OF_RANGE");

  function retry({ member, sameKeyAndCommand, status, result }) {
    if (!member) return { rpc: "PERMISSION_DENIED", ws: "forbidden" };
    assert.ok(sameKeyAndCommand && ["hidden", "deleted"].includes(status));
    return { rpc: "OK", ack: { ...result, duplicate: true }, broadcast: false };
  }
  const save = { message_id: "40000000-0000-4000-8000-000000000044", seq: 44,
    created_at: "2026-12-17T00:00:00Z" };
  const mutation = { event: { message_id: save.message_id, message_seq: 44, seq: 45,
    type: "message.deleted" } };
  for (const result of [save, mutation]) {
    assert.deepEqual(retry({ member: false, sameKeyAndCommand: true, result }),
      { rpc: "PERMISSION_DENIED", ws: "forbidden" });
    for (const status of ["hidden", "deleted"])
      assert.deepEqual(retry({ member: true, sameKeyAndCommand: true, status, result }),
        { rpc: "OK", ack: { ...result, duplicate: true }, broadcast: false });
  }

  // Read is already complete and the old body is buffered in Chat.
  // Evaluate the final barrier, not the snapshot returned by GetMessageEvent.
  function handoff({ commitBefore, effect, recipient, ready = true, ordered = true }) {
    if (!ready || !ordered) return "drop";
    if (commitBefore && (["edit", "delete"].includes(effect) ||
      (["hide", "revoke"].includes(effect) && recipient === "A"))) return "drop";
    return "handed_off";
  }
  for (const effect of ["edit", "delete", "hide", "revoke"]) {
    assert.equal(handoff({ commitBefore: true, effect, recipient: "A" }), "drop");
    assert.equal(handoff({ commitBefore: false, effect, recipient: "A" }), "handed_off");
  }
  for (const effect of ["hide", "revoke"])
    assert.equal(handoff({ commitBefore: true, effect, recipient: "B" }), "handed_off");
  assert.equal(handoff({ ready: false }), "drop");
  assert.equal(handoff({ ordered: false }), "drop");
}


// NEW(41) was handed off before DELETE(42), but arrives after a fresh
// snapshot. The new cache has no tombstone, and its absence is intentional.
function lateNewAfterSnapshot(message) {
  function installSnapshot(value) {
    assert.ok(snapshot(value), JSON.stringify(snapshot.errors));
    return { floor: value.snapshot_seq, cursor: value.snapshot_seq,
      items: new Map(value.items.map((item) => [item.message.id, item])) };
  }
  function applyNew(cache, frame) {
    if (frame.seq <= cache.floor) return false;
    cache.items.set(frame.id, { status: "visible", version_seq: frame.seq, message: frame });
    return true;
  }
  const delayed = { ...message, seq: 41 };
  const cache = installSnapshot({ snapshot_seq: 42, last_message_seq: 41,
    items: [], next_before_seq: null });
  assert.equal(cache.items.has(delayed.id), false);
  assert.equal(applyNew(cache, delayed), false);
  assert.equal(cache.items.has(delayed.id), false);
  assert.equal(cache.cursor, 42);

  const next = { ...message, id: "40000000-0000-4000-8000-000000000043", seq: 43 };
  assert.equal(applyNew(cache, next), true);
  assert.equal(cache.cursor, 42); // WS did not commit REST progress.
  const visible = { status: "visible", version_seq: 43, message: next };
  const nextCache = installSnapshot({ snapshot_seq: 43, last_message_seq: 43,
    items: [visible], next_before_seq: null });
  assert.equal(applyNew(nextCache, { ...next, body: "old frame" }), false);
  assert.deepEqual(nextCache.items.get(next.id), visible);
}

function attachmentRetryAfterDeletion(message) {
  const attachment = message.attachments[0];
  const chat_id = message.chat_id;
  const client_msg_id = "50000000-0000-4000-8000-000000000001";
  const firstEnvelopeId = "50000000-0000-4000-8000-000000000002";
  const repeatEnvelopeId = "50000000-0000-4000-8000-000000000003";
  const original = { message_id: message.id, seq: message.seq, created_at: message.created_at };
  const command = { chat_id, client_msg_id, attachment_ids: [attachment.id], body: message.body };
  let journal;
  let deleted = false;
  let creations = 0;
  let broadcasts = 0;
  function save(request) {
    if (!journal) {
      journal = { command: structuredClone(request), result: original };
      creations++;
      return { ...original, duplicate: false, attachments: [attachment] };
    }
    assert.deepEqual(request, journal.command);
    return { ...journal.result, duplicate: true, attachments: deleted ? [] : [attachment] };
  }
  function handleSaved(id, result, supportsRedactedDuplicate = true) {
    const ids = result.attachments.map(({ id }) => id);
    const complete = ids.length === command.attachment_ids.length &&
      ids.every((id, i) => id === command.attachment_ids[i]);
    if (!complete && !(supportsRedactedDuplicate && result.duplicate && ids.length === 0))
      return { type: "error", id, code: "internal_error" };
    if (!result.duplicate) broadcasts++;
    const { message_id, seq, created_at } = result;
    return { type: "message.ack", id, payload: { chat_id, client_msg_id,
      message_id, seq, created_at } };
  }
  // The client never sees firstAck. It retries the unchanged send after delete.
  const firstAck = handleSaved(firstEnvelopeId, save(command));
  assert.equal(firstAck.type, "message.ack");
  deleted = true;
  const recovered = save({ ...command });
  assert.deepEqual(recovered, { ...original, duplicate: true, attachments: [] });
  assert.equal(handleSaved(repeatEnvelopeId, recovered, false).code, "internal_error");
  assert.deepEqual(handleSaved(repeatEnvelopeId, recovered), { ...firstAck, id: repeatEnvelopeId });
  assert.equal(handleSaved(repeatEnvelopeId, { ...recovered, duplicate: false }).code, "internal_error");
  assert.equal(handleSaved(repeatEnvelopeId, { ...recovered,
    attachments: [{ ...attachment, id: original.message_id }] }).code, "internal_error");
  assert.equal(creations, 1);
  assert.equal(broadcasts, 1);
}

module.exports = (envelope, attachment) => {
  const message = budget(envelope, attachment);
  recovery(message);
  reviewVectors();
  lateNewAfterSnapshot(message);
  attachmentRetryAfterDeletion(message);
};

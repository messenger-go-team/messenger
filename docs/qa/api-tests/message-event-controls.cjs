// #305: offline contract vectors. No mutation handlers or HTTP routes are live yet.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Ajv = require("ajv/dist/2020");
const addFormats = require("ajv-formats");
const YAML = require("yaml");
const { specs } = require("./collection/schema.cjs");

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

module.exports = (envelope, attachment) => recovery(budget(envelope, attachment));

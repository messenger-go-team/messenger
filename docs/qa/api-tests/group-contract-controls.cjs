const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Ajv2020 = require("ajv/dist/2020");
const addFormats = require("ajv-formats");
const YAML = require("yaml");
const { specs, validateResponse } = require("./collection/schema.cjs");

const groups = YAML.parse(fs.readFileSync(
  path.join(__dirname, "../../../api/openapi/history-groups.yaml"), "utf8",
));
assert.equal(groups.openapi, "3.1.0");
const specsByName = { "history-groups.yaml": groups, "history.yaml": specs.history };
const id = (file) => "https://contract.test/" + file;

function resolveReference(file, ref) {
  const match = /^(?:\.\/([^#]+))?#\/(.+)$/.exec(ref);
  assert.ok(match, "unexpected reference " + ref);
  return match[2].split("/").reduce((o, key) => o?.[key], specsByName[match[1] || file]);
}
function absoluteRefs(value, file) {
  if (Array.isArray(value)) return value.map((child) => absoluteRefs(child, file));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    if (key !== "$ref") return [key, absoluteRefs(child, file)];
    assert.ok(resolveReference(file, child), "unresolved reference " + child);
    return [key, new URL(child, id(file)).href];
  }));
}

const ajv = new Ajv2020({ allErrors: true });
addFormats(ajv);
ajv.addFormat("int64", { type: "number", validate: Number.isSafeInteger });
ajv.addKeyword({ keyword: "example", valid: true });
ajv.addKeyword({ keyword: "components", valid: true });
ajv.addKeyword({
  keyword: "x-maxUtf8Bytes",
  type: "string",
  schemaType: "number",
  validate: (max, value) => value.isWellFormed() && Buffer.byteLength(value, "utf8") <= max,
});
for (const [file, spec] of Object.entries(specsByName)) {
  ajv.addSchema({ $id: id(file), components: absoluteRefs(spec.components, file) });
}
const planned = "history-groups.yaml";
const validateGroupList = ajv.compile({
  $ref: id(planned) + "#/components/schemas/GroupList",
});
const validateCreateGroup = ajv.compile({
  $ref: id(planned) + "#/components/schemas/CreateGroup",
});
const validateMembers = ajv.compile({
  $ref: id(planned) + "#/components/schemas/GroupMembers",
});
const validateAdd = ajv.compile({
  $ref: id(planned) + "#/components/schemas/AddGroupMember",
});
for (const route of Object.values(groups.paths)) absoluteRefs(route, planned);
assert.equal(groups.paths["/chats/groups"].get.operationId, "listGroups");
assert.equal(groups.paths["/chats/groups"].get.responses["200"]
  .content["application/json"].schema.$ref, "#/components/schemas/GroupList");
assert.equal(specs.history.paths["/chats/groups"], undefined);
assert.equal(specs.history.paths["/chats"].get.operationId, "listChats");

const uuid = (n) => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");
const actor = uuid(1), other = uuid(2), chat = uuid(3), membership = uuid(4);
const time = "2026-12-16T12:00:00Z";
const msg = (seq, sender_id) => ({
  id: uuid(100 + seq), chat_id: chat, seq, sender_id, body: "тест", created_at: time,
});
const record = {
  id: chat, type: "closed", created_at: time, title: "Тестовая группа",
  owner_id: other, membership_id: membership,
};
const messages = [
  msg(1, other), msg(2, other), msg(3, actor), msg(4, other), msg(5, other), msg(6, other),
];
const prior = { joinedAfter: 1, leftThrough: 3 };
const after = { joinedAfter: 5, leftThrough: null };

// Reference oracle for the decision vectors, not a runtime HTTP server.
// The expected rows and visible seqs below are explicit, not inferred from the oracle.
function project({ periods, rows, cursor, group = record }) {
  if (!periods.some((p) => p.leftThrough === null)) return { visible: [], groups: [] };
  const visible = rows.filter((m) =>
    group.type === "open" || periods.some((p) =>
      m.seq > p.joinedAfter && (p.leftThrough === null || m.seq <= p.leftThrough)),
  );
  return {
    visible: visible.map((m) => m.seq),
    groups: [{
      ...group,
      last_message: visible.reduce((prev, m) => (!prev || m.seq > prev.seq ? m : prev), null),
      unread_count: visible.filter((m) => m.sender_id !== actor && m.seq > cursor).length,
    }],
  };
}
for (const [label, input, visible, last, unread] of [
  ["inactive", { periods: [prior], rows: messages, cursor: 1 }, [], null, null],
  ["rejoined, gap data is newer", { periods: [prior, after], rows: messages.slice(0, 5), cursor: 1 }, [2, 3], 3, 1],
  ["new inbound, cursor persists", { periods: [prior, after], rows: messages, cursor: 2 }, [2, 3, 6], 6, 1],
  ["new inbound, two intervals unread", { periods: [prior, after], rows: messages, cursor: 1 }, [2, 3, 6], 6, 2],
  ["empty first window", { periods: [after], rows: messages.slice(0, 5), cursor: 0 }, [], null, 0],
  ["open current participant", { periods: [after], rows: messages, cursor: 0, group: { ...record, type: "open" } }, [1, 2, 3, 4, 5, 6], 6, 5],
]) {
  const got = project(input);
  assert.deepEqual(got.visible, visible, label);
  assert.equal(got.groups.length, unread === null ? 0 : 1, label);
  assert.equal(got.groups[0]?.last_message?.seq ?? null, last, label);
  assert.equal(got.groups[0]?.unread_count ?? null, unread, label);
  assert.ok(validateGroupList({ groups: got.groups }), JSON.stringify(validateGroupList.errors));
}
// The delayed mutation arrived after rejoin, but its source message is still hidden.
const queued = [
  { type: "edit", sourceSeq: 4, mutatedAtSeq: 7 },
  { type: "delete", sourceSeq: 5, mutatedAtSeq: 8 },
  { type: "push", sourceSeq: 6 },
];
const deliveries = (periods) => {
  const { visible } = project({ periods, rows: messages, cursor: 1 });
  return queued.filter((event) => visible.includes(event.sourceSeq)).map((event) => event.type);
};
assert.deepEqual(deliveries([prior]), []);
assert.deepEqual(deliveries([prior, after]), ["push"]);

function nextOwner(current) {
  return [...current]
    .sort((a, b) => a.joinedAt - b.joinedAt || (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0))
    [0]?.userId ?? null;
}
assert.equal(nextOwner([
  { userId: uuid(1), firstJoinedAt: 1, joinedAt: 80 },
  { userId: uuid(3), joinedAt: 20 },
  { userId: uuid(2), joinedAt: 20 },
]), uuid(2));
assert.equal(nextOwner([]), null);

assert.ok(validateCreateGroup({ type: "open", title: "Тест" }));
assert.ok(validateCreateGroup({ type: "closed", title: "Тест" }));
assert.ok(!validateCreateGroup({ type: "personal", title: "Тест" }));
assert.ok(!validateCreateGroup({ type: "open", title: "Тест", owner_id: actor }));
assert.ok(validateAdd({ username: "bob_2" }));
assert.ok(!validateAdd({ username: "bob_2", user_id: actor }));
assert.ok(validateMembers({
  owner_id: other,
  members: [{ membership_id: membership, user: { id: other, username: "bob_2" } }],
}));
const group = project({ periods: [prior, after], rows: messages, cursor: 1 }).groups[0];
assert.ok(!validateGroupList({ groups: [{ ...group, last_seq: 10 }] }), "no global activity");
assert.ok(!validateGroupList({ groups: [{ ...group, last_message: undefined }] }), "explicit null or message");
assert.ok(!validateGroupList({ groups: [{ ...group, unread_count: -1 }] }), "no negative unread");

const headers = { "content-type": "application/json" };
const oldResponse = {
  chats: [{
    id: uuid(8), created_at: time, type: "personal",
    members: [{ id: actor, username: "alice_1" }, { id: other, username: "bob_2" }],
    last_message: null, unread_count: 0,
  }],
};
const checkLegacy = (payload) => validateResponse("history", "/chats", "get", 200, payload, headers);
checkLegacy(oldResponse);
assert.throws(() => checkLegacy({ chats: [...oldResponse.chats, group] }), /OpenAPI response mismatch/);
assert.throws(() => checkLegacy({
  chats: [{ ...oldResponse.chats[0], type: "closed" }],
}), /OpenAPI response mismatch/);
assert.throws(() => checkLegacy({ ...oldResponse, groups: [group] }), /OpenAPI response mismatch/);
assert.throws(() => checkLegacy({
  chats: [{ ...oldResponse.chats[0], members: [oldResponse.chats[0].members[0]] }],
}), /OpenAPI response mismatch/);
console.log("Planned group contract and legacy personal-list controls passed (fixtures only)");

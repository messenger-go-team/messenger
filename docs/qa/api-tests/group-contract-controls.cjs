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

const createOp = groups.paths["/chats/groups"].post;
const memberOps = groups.paths["/chats/groups/{chat_id}/members"];
const endOp = groups.paths["/chats/groups/{chat_id}/members/{membership_id}"].delete;
const validateKey = ajv.compile(memberOps.post.parameters.find((p) => p.name === "Idempotency-Key").schema);

function checkErrorCodes(operation, status, expectedCodes) {
  const subject = operation.responses[status];
  const response = subject.$ref ? resolveReference(planned, subject.$ref) : subject;
  const json = response.content["application/json"];
  const validate = ajv.compile(absoluteRefs(json.schema, planned));
  const examples = json.example ? [json.example] : Object.values(json.examples).map((e) => e.value);
  const codes = json.schema.allOf[1].properties.code;
  assert.deepEqual(codes.enum ?? [codes.const], expectedCodes);
  assert.deepEqual(examples.map((e) => e.code), expectedCodes);
  for (const body of examples) {
    assert.ok(validate(body), JSON.stringify(validate.errors));
    assert.ok(!validate({ ...body, membership_id: "private" }), "no resource metadata in errors");
  }
  for (const code of [
    "chat_membership_required", "invalid_pagination", "group_not_found",
    "group_owner_required", "invalid_group_type", "invalid_group_title",
    "group_type_conflict", "idempotency_conflict", "invalid_membership_id",
    "group_user_not_found", "unlisted",
  ].filter((code) => !expectedCodes.includes(code))) {
    assert.ok(!validate({ code, message: "Текст не определяет код" }), code);
  }
  return validate;
}
checkErrorCodes(createOp, "422", [
  "invalid_group_request", "invalid_group_type", "invalid_group_title",
]);
checkErrorCodes(memberOps.get, "404", ["group_not_found"]);
checkErrorCodes(memberOps.get, "422", ["invalid_group_id"]);
const addRoleError = checkErrorCodes(memberOps.post, "403", ["group_owner_required"]);
const addNotFound = checkErrorCodes(memberOps.post, "404", ["group_not_found"]);
const addConflict = checkErrorCodes(memberOps.post, "409", ["idempotency_conflict", "group_type_conflict"]);
const addValidation = checkErrorCodes(memberOps.post, "422", [
  "invalid_group_id", "invalid_idempotency_key", "invalid_group_request",
  "invalid_group_username", "group_user_not_found",
]);
const endRoleError = checkErrorCodes(endOp, "403", ["group_owner_required"]);
const endNotFound = checkErrorCodes(endOp, "404", ["group_not_found"]);
checkErrorCodes(endOp, "422", ["invalid_group_id", "invalid_membership_id"]);
assert.equal(endOp.responses["204"].content, undefined, "no body on repeated completion");
assert.equal(memberOps.post.responses["204"].content, undefined, "no body on accepted add");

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

// Decision oracle exercises only harmless synthetic fixtures, not a server.
function endMembership({ active, owner = false, inThisGroup = true, state }) {
  const own = inThisGroup && (state === "own-active" || state === "own-ended");
  if (state === "own-ended" && own) return [204, null];
  if (!active) return [404, "group_not_found"];
  if (own) return [204, null];
  if (!owner) return [403, "group_owner_required"];
  if (!inThisGroup || state === "unknown") return [404, "group_not_found"];
  return [204, null];
}
for (const [label, input, status, code] of [
  ["active member ends own", { active: true, state: "own-active" }, 204, null],
  ["retry after exit or group closure", { active: false, state: "own-ended" }, 204, null],
  ["retry of prior period after rejoin", { active: true, state: "own-ended" }, 204, null],
  ["former member querying own period in another group",
    { active: false, inThisGroup: false, state: "own-ended" }, 404, "group_not_found"],
  ["inactive with another known period", { active: false, state: "other-ended" }, 404, "group_not_found"],
  ["nonowner with another known period", { active: true, state: "other-active" }, 403, "group_owner_required"],
  ["nonowner with unknown period", { active: true, state: "unknown" }, 403, "group_owner_required"],
  ["owner ends other active period", { active: true, owner: true, state: "other-active" }, 204, null],
  ["owner retries other ended period", { active: true, owner: true, state: "other-ended" }, 204, null],
  ["owner with wrong group period", { active: true, owner: true, inThisGroup: false, state: "other-active" },
    404, "group_not_found"],
  ["owner with unknown period", { active: true, owner: true, state: "unknown" }, 404, "group_not_found"],
]) {
  const got = endMembership(input);
  assert.deepEqual(got, [status, code], label);
  if (status === 403 || status === 404) {
    assert.ok((status === 403 ? endRoleError : endNotFound)({ code, message: "Не выполнено." }), label);
  }
}

// Expected decision, new period, and newly accepted key are independent flags.
// Omitted lookup must stay unreachable for all refusals and accepted retries.
function addMembership({
  active = true, owner = true, type = "closed", acceptedUsername,
  username = "Bob_2", lookup, alreadyActive = false,
} = {}) {
  if (!active) return [404, "group_not_found", false, false];
  if (!owner) return [403, "group_owner_required", false, false];
  if (type !== "closed") return [409, "group_type_conflict", false, false];
  if (acceptedUsername !== undefined) {
    return acceptedUsername === username.toLowerCase()
      ? [204, null, false, false]
      : [409, "idempotency_conflict", false, false];
  }
  if (lookup === "unavailable") return [503, "service_unavailable", false, false];
  if (lookup === "missing") return [422, "group_user_not_found", false, false];
  assert.equal(lookup, "found", "unexpected directory lookup");
  return [204, null, !alreadyActive, true];
}
const addErrors = { 403: addRoleError, 404: addNotFound, 409: addConflict, 422: addValidation };
for (const [label, input, expected] of [
  ["inactive (not found) before role", { active: false, owner: false }, [404, "group_not_found", false, false]],
  ["active nonowner before directory", { owner: false }, [403, "group_owner_required", false, false]],
  ["open owner before directory", { type: "open" }, [409, "group_type_conflict", false, false]],
  ["replay after target leaves", { acceptedUsername: "bob_2" }, [204, null, false, false]],
  ["changed username with accepted key", { acceptedUsername: "bob_2", username: "Alice_1" },
    [409, "idempotency_conflict", false, false]],
  ["former owner may not replay accepted key", { owner: false, acceptedUsername: "bob_2" },
    [403, "group_owner_required", false, false]],
  ["authoritative directory miss", { lookup: "missing" }, [422, "group_user_not_found", false, false]],
  ["directory unavailable", { lookup: "unavailable" }, [503, "service_unavailable", false, false]],
  ["already active: no mutation, but accept key", { lookup: "found", alreadyActive: true },
    [204, null, false, true]],
  ["new period and key", { lookup: "found" }, [204, null, true, true]],
]) {
  const got = addMembership(input);
  assert.deepEqual(got, expected, label);
  const [status, code] = got;
  if (addErrors[status]) assert.ok(addErrors[status]({ code, message: "Не выполнено." }), label);
  if (status === 503) {
    assert.equal(resolveReference(planned, memberOps.post.responses[status].$ref)
      .content["application/json"].example.code, code);
  }
}

assert.ok(validateKey("10000000-0000-4000-A000-000000000001"));
assert.ok(validateKey("10000000-0000-4000-b000-000000000001"));
assert.ok(!validateKey("10000000-0000-7000-8000-000000000001"), "v7, not v4");
assert.ok(!validateKey("10000000-0000-4000-7000-000000000001"), "wrong variant");
assert.ok(!validateKey("10000000-0000-4000-8000-000000000001\n"), "no extra chars");
assert.ok(!validateKey(uuid(1) + "," + uuid(2)), "one header value");

const validateStoredTitle = ajv.compile({ $ref: id(planned) + "#/components/schemas/GroupTitle" });
const hundred = "\u{1F642}".repeat(100);
const trimUnicodeWhiteSpace = (value) => value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
for (const [raw, stored] of [
  ["Тест", "Тест"],
  [" \t\u0085" + hundred + "\u00A0\n", hundred],
  ["\u0085А Б\tВ\n", "А Б\tВ"],
  ["\uFEFFА", "\uFEFFА"],
  ["\uFEFF", "\uFEFF"],
]) {
  assert.ok(validateCreateGroup({ type: "closed", title: raw }), JSON.stringify(validateCreateGroup.errors));
  assert.equal(trimUnicodeWhiteSpace(raw), stored);
  assert.ok(validateStoredTitle(stored), JSON.stringify(validateStoredTitle.errors));
  if (stored !== raw) assert.ok(!validateStoredTitle(raw), "response must be normalized");
}
for (const bad of ["", " \t\u0085\u00A0\n", " \u0000 ", "А\u0000Б", "\uD800", "А".repeat(101),
  " " + "\u{1F642}".repeat(101) + " "]) {
  assert.ok(!validateCreateGroup({ type: "closed", title: bad }), JSON.stringify(bad));
  assert.ok(!validateStoredTitle(bad), JSON.stringify(bad));
}
assert.ok(!validateStoredTitle("А\n"), "response must not end with newline");
assert.ok(!validateStoredTitle(" А"), "response must not start with a space");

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

// #319 uses the same planned patterns as the in-process Go ServeMux test.
const plannedRoutes = require("./group-link-routes.json");
const membershipPaths = new Set([
  "/chats/groups",
  "/chats/groups/{chat_id}/members",
  "/chats/groups/{chat_id}/members/{membership_id}",
]);
const plannedOpenAPI = Object.fromEntries(Object.entries(groups.paths)
  .filter(([route]) => !membershipPaths.has(route))
  .flatMap(([route, pathItem]) => Object.entries(pathItem)
    .filter(([, operation]) => operation?.operationId)
    .map(([method, operation]) => [method.toUpperCase() + " " + route, operation.operationId])));
assert.deepEqual(plannedOpenAPI, plannedRoutes, "History router fixture matches all #319 operations");

// #319 models document policy boundaries; no server or credential traffic.
const linkOps = groups.paths["/groups/link"].get;
const ownerOps = groups.paths["/groups/{chat_id}/link"];
const joinOp = groups.paths["/groups/{chat_id}/join"].post;
const groupHistory = groups.paths["/groups/{chat_id}/messages"].get;
const groupSearch = groups.paths["/groups/{chat_id}/messages/search"].get;
const groupOriginal = groups.paths["/groups/{chat_id}/attachments/{attachment_id}"].get;
const groupThumbnail = groups.paths["/groups/{chat_id}/attachments/{attachment_id}/thumbnail"].get;
const groupLinkOps = [linkOps, ownerOps.get, ownerOps.post, joinOp, groupHistory,
  groupSearch, groupOriginal, groupThumbnail];
const groupLinkRequired = "#/components/parameters/RequiredGroupLink";
const groupLinkOptional = "#/components/parameters/OptionalGroupLink";
for (const op of [linkOps, joinOp]) {
  assert.ok(op.parameters.some((p) => p.$ref === groupLinkRequired));
}
for (const op of [groupHistory, groupOriginal, groupThumbnail]) {
  assert.ok(op.parameters.some((p) => p.$ref === groupLinkOptional));
}
for (const op of [groupSearch, ownerOps.get, ownerOps.post]) {
  assert.ok(!op.parameters?.some((p) => [groupLinkRequired, groupLinkOptional].includes(p.$ref)));
}
assert.deepEqual(groups.security, [{ accessToken: [] }]);
for (const op of groupLinkOps) {
  assert.deepEqual(op.security ?? groups.security, [{ accessToken: [] }]);
  assert.ok(op.responses[401]);
  assert.ok(op.responses[404]);
  assert.ok(op.responses[503]);
  for (const [status, value] of Object.entries(op.responses)) {
    assert.match(status, /^[245][0-9][0-9]$/);
    const response = value.$ref ? resolveReference(planned, value.$ref) : value;
    const cache = response.headers["Cache-Control"];
    const policy = resolveReference(planned, cache.$ref);
    assert.equal(policy.required, true);
    assert.equal(policy.schema.const, "private, no-store");
    if (response.content["application/json"]) {
      ajv.compile(absoluteRefs(response.content["application/json"].schema, planned));
    }
  }
}

const plannedSchema = (name) => ajv.compile({ $ref: id(planned) + "#/components/schemas/" + name });
const validateLinkToken = plannedSchema("GroupLinkToken");
const validateLinkState = plannedSchema("GroupLinkState");
const validateCurrentLink = plannedSchema("CurrentGroupLinkState");
const validatePreview = plannedSchema("OpenGroupPreview");
const validateRotation = plannedSchema("RotateGroupLink");
const token = Buffer.alloc(32, 71).toString("base64url");
const url = "/app/#/g/" + token;
assert.ok(validateLinkToken(token));
for (const invalid of ["", token + "=", token + "\n", token + "," + token,
  token.slice(0, -1), token.slice(0, -1) + "B", token.replace(/^./, "/")]) {
  assert.ok(!validateLinkToken(invalid), invalid);
}
assert.ok(validateLinkState({ link: { url, revision: uuid(30) } }));
assert.ok(validateCurrentLink({ link: null }));
assert.ok(!validateLinkState({ link: null }), "a rotate success always returns the issued link");
for (const invalid of ["https://example.test" + url, "/app/g/" + token, "/app/?link=" + token,
  url + "?preview=true", url + "\n"]) {
  assert.ok(!validateLinkState({ link: { url: invalid, revision: uuid(30) } }), invalid);
}
assert.ok(!validateRotation({}));
assert.ok(!validateRotation({ expected_revision: uuid(30), token }));
assert.ok(validateRotation({ expected_revision: null }));
assert.ok(validateRotation({ expected_revision: uuid(30) }));
const preview = { id: chat, type: "open", title: "Тестовая группа", viewer: "reader" };
for (const viewer of ["reader", "member", "owner"]) {
  assert.ok(validatePreview({ ...preview, viewer }));
}
assert.ok(!validatePreview({ ...preview, viewer: "unknown" }));
assert.ok(!validatePreview({ ...preview, type: "closed" }));
for (const extra of [{ token }, { url }, { owner_id: actor }, { members: [] }, { unread_count: 7 }]) {
  assert.ok(!validatePreview({ ...preview, ...extra }), "reader preview has no extra metadata");
}

const missingGroup = checkErrorCodes(groupHistory, "404", ["group_not_found"]);
const missingSearch = checkErrorCodes(groupSearch, "404", ["group_not_found"]);
const missingOriginal = checkErrorCodes(groupOriginal, "404", ["group_not_found", "attachment_not_found"]);
const missingThumbnail = checkErrorCodes(groupThumbnail, "404", ["group_not_found", "attachment_not_found"]);
checkErrorCodes(linkOps, "404", ["group_not_found"]);
checkErrorCodes(joinOp, "404", ["group_not_found"]);
checkErrorCodes(joinOp, "409", ["group_join_stale"]);
checkErrorCodes(joinOp, "422", ["invalid_group_id", "invalid_idempotency_key"]);
checkErrorCodes(ownerOps.get, "403", ["group_owner_required"]);
checkErrorCodes(ownerOps.get, "409", ["group_type_conflict"]);
checkErrorCodes(ownerOps.post, "409", ["group_type_conflict", "group_link_revision_conflict"]);
checkErrorCodes(ownerOps.post, "422", ["invalid_group_id", "invalid_group_link_request"]);

function readGroup({ operation, jwt = true, live = true, type = "open", active = false,
  currentLink = false, inPeriod = false, fileVisible = true }) {
  if (!jwt) return [401, "unauthorized"];
  if (!live || (!active && !(type === "open" && currentLink && operation !== "search"))) {
    return [404, "group_not_found"];
  }
  if (["original", "thumbnail"].includes(operation) &&
      (!fileVisible || (type === "closed" && !inPeriod))) {
    return [404, "attachment_not_found"];
  }
  return [200, null];
}
const readErrors = { history: missingGroup, search: missingSearch, original: missingOriginal, thumbnail: missingThumbnail };
for (const operation of Object.keys(readErrors)) {
  for (const [condition, [status, code]] of [
    [{ jwt: false, currentLink: true }, [401, "unauthorized"]],
    [{ currentLink: true }, operation === "search" ? [404, "group_not_found"] : [200, null]],
    [{ currentLink: false }, [404, "group_not_found"]],
    [{ currentLink: true, live: false }, [404, "group_not_found"]],
    [{ currentLink: true, type: "closed" }, [404, "group_not_found"]],
    [{ currentLink: false, active: true }, [200, null]],
  ]) {
    assert.deepEqual(readGroup({ operation, ...condition }), [status, code], operation);
    if (status === 404) assert.ok(readErrors[operation]({ code, message: "Недоступно." }));
  }
}
for (const operation of ["original", "thumbnail"]) {
  assert.deepEqual(readGroup({ operation, currentLink: true, fileVisible: false }), [404, "attachment_not_found"]);
  assert.deepEqual(readGroup({ operation, active: true, type: "closed", inPeriod: false }), [404, "attachment_not_found"]);
}

function joinGroup({ currentLink, acceptedPeriod = null, activePeriod = null }) {
  if (!currentLink) return [404, false];
  if (acceptedPeriod && acceptedPeriod !== activePeriod) return [409, false];
  return activePeriod ? [200, false] : [201, true];
}
for (const [input, expected] of [
  [{ currentLink: true }, [201, true]],
  [{ currentLink: true, activePeriod: "first" }, [200, false]],
  [{ currentLink: true, acceptedPeriod: "first", activePeriod: "first" }, [200, false]],
  [{ currentLink: true, acceptedPeriod: "first" }, [409, false]],
  [{ currentLink: true, acceptedPeriod: "first", activePeriod: "second" }, [409, false]],
  [{ currentLink: false, acceptedPeriod: "first", activePeriod: "first" }, [404, false]],
]) assert.deepEqual(joinGroup(input), expected);


const canUseMemberActions = (viewer) => viewer === "member" || viewer === "owner";
const canManageLink = (viewer) => viewer === "owner";
const linkView = (token, user, generation) => ({ token, user, generation, group: null, viewer: null });

function transitionLink(state, action) {
  const { view } = state;
  const current = view && action.generation === view.generation && action.user === view.user;
  switch (action.kind) {
    case "open":
      return { ...noLink, user: state.user, pending: state.user ? null : action.token,
        view: state.user ? linkView(action.token, state.user, action.generation) : null };
    case "login":
      return state.user === action.user ? state : { ...noLink, user: action.user,
        view: !state.user && state.pending ? linkView(state.pending, action.user, action.generation) : null };
    case "logout":
    case "cancel":
      return noLink;
    case "recheck":
      return current && action.nextGeneration > view.generation
        ? { ...state, search: false, view: { ...view, viewer: null, generation: action.nextGeneration } }
        : state;
    case "resolve":
      return current && !view.viewer && (!view.group || action.preview.id === view.group) &&
        validatePreview(action.preview)
        ? { ...state, view: { ...view, group: action.preview.id, viewer: action.preview.viewer } }
        : state;
    case "access-denied":
      return current ? { ...noLink, user: state.user } : state;
    case "response":
      if (!current || !view.viewer) return state;
      if (action.surface === "search") {
        return canUseMemberActions(view.viewer) ? { ...state, search: true } : state;
      }
      return { ...state, data: true };
    default:
      throw new Error("Unexpected link transition");
  }
}
const noLink = { user: null, pending: null, view: null, data: false, search: false };
const guest = transitionLink(noLink, { kind: "open", token, generation: 1 });
assert.equal(guest.pending, token);
assert.equal(guest.view, null, "no group request before initial login");
assert.deepEqual(transitionLink(guest, { kind: "cancel" }), noLink);
const accountA = transitionLink(guest, { kind: "login", user: actor, generation: 2 });
assert.deepEqual(accountA.view, linkView(token, actor, 2));
assert.equal(accountA.pending, null, "consume pending link only on initial guest login");
const resolve = (state, user, generation, viewer) =>
  transitionLink(state, { kind: "resolve", user, generation, preview: { ...preview, viewer } });
const response = (state, user, generation, surface = "history") =>
  transitionLink(state, { kind: "response", user, generation, surface });
const recheck = (state, user, generation, nextGeneration) =>
  transitionLink(state, { kind: "recheck", user, generation, nextGeneration });
const memberA = resolve(accountA, actor, 2, "member");
const activeA = response(response(memberA, actor, 2), actor, 2, "search");
assert.equal(activeA.data, true);
assert.equal(activeA.search, true);

for (const operation of ["history", "original", "thumbnail"]) {
  assert.deepEqual(readGroup({ operation, active: true, currentLink: true }), [200, null]);
  assert.deepEqual(readGroup({ operation, active: false, currentLink: true }), [200, null]);
  assert.deepEqual(readGroup({ operation, active: false, currentLink: false }), [404, "group_not_found"]);
}
const checkingA = recheck(activeA, actor, 2, 3);
assert.equal(canUseMemberActions(checkingA.view.viewer), false, "no member actions without fresh viewer");
assert.deepEqual(response(checkingA, actor, 3), checkingA, "200 is not a role confirmation");
assert.deepEqual(resolve(checkingA, actor, 2, "member"), checkingA, "ignore superseded role check");
const readerA = resolve(checkingA, actor, 3, "reader");
assert.equal(readerA.data, true, "valid link preserves authorized history after removal");
assert.equal(readerA.view.token, token);
assert.equal(readerA.search, false);
assert.equal(canUseMemberActions(readerA.view.viewer), false);
assert.equal(canManageLink(readerA.view.viewer), false);
assert.deepEqual(response(readerA, actor, 3), readerA, "200 under reader rights does not promote");
assert.deepEqual(response(readerA, actor, 2, "search"), readerA, "ignore prior member result");
assert.deepEqual(resolve(readerA, actor, 2, "member"), readerA, "do not re-enable member actions");
const joinedA = resolve(recheck(readerA, actor, 3, 4), actor, 4, "member");
assert.equal(canUseMemberActions(joinedA.view.viewer), true, "fresh viewer after explicit join");
const ownerA = resolve(recheck(joinedA, actor, 4, 5), actor, 5, "owner");
assert.equal(canManageLink(ownerA.view.viewer), true);
const formerOwnerA = resolve(recheck(ownerA, actor, 5, 6), actor, 6, "member");
assert.equal(canUseMemberActions(formerOwnerA.view.viewer), true);
assert.equal(canManageLink(formerOwnerA.view.viewer), false);
assert.deepEqual(resolve(formerOwnerA, actor, 5, "owner"), formerOwnerA);

const revokedA = transitionLink(readerA, { kind: "access-denied", user: actor, generation: 3 });
assert.deepEqual(revokedA, { ...noLink, user: actor });
assert.deepEqual(response(revokedA, actor, 3),
  revokedA, "late 200 cannot reopen the revoked view in the same account");
const reopenedA = transitionLink(revokedA, { kind: "open", token, generation: 7 });
assert.deepEqual(response(reopenedA, actor, 3),
  reopenedA, "late 200 cannot populate a new view in the same account");
assert.deepEqual(resolve(reopenedA, actor, 3, "reader"), reopenedA);
const loggedOut = transitionLink(activeA, { kind: "logout" });
assert.deepEqual(loggedOut, noLink);
for (const previous of [activeA, loggedOut]) {
  const accountB = transitionLink(previous, { kind: "login", user: other, generation: 8 });
  assert.deepEqual(accountB, { ...noLink, user: other });
  assert.deepEqual(response(accountB, actor, 2), accountB);
  const reopened = transitionLink(accountB, { kind: "open", token, generation: 9 });
  assert.deepEqual(reopened.view, linkView(token, other, 9));
  assert.deepEqual(resolve(reopened, actor, 9, "member"), reopened, "ignore another account's viewer");
  assert.equal(response(reopened, actor, 2).data, false);
  assert.equal(response(resolve(reopened, other, 9, "reader"), other, 9).data, true);
}
console.log("Planned group-link authorization, revocation and schema controls passed (fixtures only)");

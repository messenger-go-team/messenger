const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Ajv2020 = require("ajv/dist/2020");
const addFormats = require("ajv-formats");
const YAML = require("yaml");
const { specs, validateResponse } = require("./collection/schema.cjs");

const planned = "auth-privacy.yaml";
const auth = "auth.yaml";
const spec = YAML.parse(fs.readFileSync(
  path.join(__dirname, "../../../api/openapi", planned), "utf8",
));
assert.equal(spec.openapi, "3.1.0");
const files = { [planned]: spec, [auth]: specs.auth };
const id = (file) => "https://contract.test/" + file;

function resolve(file, reference) {
  const match = /^(?:\.\/([^#]+))?#\/(.+)$/.exec(reference);
  assert.ok(match, "unexpected reference " + reference);
  return match[2].split("/").reduce(
    (object, key) => object?.[key.replace(/~1/g, "/").replace(/~0/g, "~")],
    files[match[1] || file],
  );
}

function absoluteRefs(value, file) {
  if (Array.isArray(value)) return value.map((child) => absoluteRefs(child, file));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    if (key !== "$ref") return [key, absoluteRefs(child, file)];
    assert.ok(resolve(file, child), "unresolved reference " + child);
    return [key, new URL(child, id(file)).href];
  }));
}

const ajv = new Ajv2020({ allErrors: true });
addFormats(ajv);
for (const keyword of ["example", "components", "paths"]) {
  ajv.addKeyword({ keyword, valid: true });
}
for (const [file, value] of Object.entries(files)) {
  ajv.addSchema({
    $id: id(file),
    components: absoluteRefs(value.components, file),
    paths: absoluteRefs(value.paths, file),
  });
}

const response = (operation, status) => {
  const value = operation.responses[status];
  assert.ok(value, operation.operationId + " has no response " + status);
  return value.$ref ? resolve(planned, value.$ref) : value;
};
const compile = (schema) => ajv.compile(absoluteRefs(schema, planned));
const json = (object) => object.content["application/json"].schema;
const requestSchema = (operation) => json(operation.requestBody.$ref
  ? resolve(planned, operation.requestBody.$ref)
  : operation.requestBody);
const operation = (route, method) => spec.paths[route][method];
const get = operation("/contacts", "get");
const add = operation("/contacts/{contact_id}", "put");
const remove = operation("/contacts/{contact_id}", "delete");
const legacyContactOperations = [get, add, remove];
const getPolicy = operation("/auth/privacy/incoming-messages", "get");
const setPolicy = operation("/auth/privacy/incoming-messages", "put");
const listBlocks = operation("/auth/privacy/blocks", "get");
const block = operation("/auth/privacy/blocks/{user_id}", "put");
const unblock = operation("/auth/privacy/blocks/{user_id}", "delete");
const check = operation("/internal/dm-policy/check", "post");
const accepted = operation("/internal/dm-policy/accepted", "post");

assert.deepEqual(spec.security, [{ accessToken: [] }]);
const methods = new Set(["get", "post", "put", "delete"]);
let routes = 0;
for (const [route, pathItem] of Object.entries(spec.paths)) {
  const internal = route.startsWith("/internal/");
  const livePath = specs.auth.paths[route];
  if (!["/contacts", "/contacts/{contact_id}"].includes(route)) {
    assert.equal(livePath, undefined, route + " is not a live contract");
  }
  for (const [method, op] of Object.entries(pathItem)) {
    if (!methods.has(method)) continue;
    routes++;
    assert.deepEqual(op.security ?? spec.security,
      internal ? [{ internalServiceToken: [] }] : [{ accessToken: [] }]);
    assert.deepEqual(op.servers ?? spec.servers,
      internal ? [{ url: "http://auth:8080" }] : [{ url: "/" }]);
    if (livePath?.[method]) {
      assert.equal(op.operationId, livePath[method].operationId);
      assert.ok(Object.keys(livePath[method].responses).every((code) => code in op.responses));
    }
    for (const status of Object.keys(op.responses)) {
      const current = response(op, status);
      const ref = current.headers["Cache-Control"].$ref;
      const header = resolve(planned, ref);
      assert.equal(header.required, true);
      // Invalid include_origin is new in #322: old Auth ignored the
      // parameter and never returned 422 from GET /contacts.
      const legacyStatus = (livePath?.[method]?.responses[status] !== undefined
        && !(op === get && status === "422"))
        || (legacyContactOperations.includes(op) && status === "500");
      assert.deepEqual(header.schema, legacyStatus
        ? { type: "string", enum: ["no-store", "private, no-store"] }
        : { type: "string", const: "private, no-store" });
      if (status === "204") assert.equal(current.content, undefined);
      else assert.ok(compile(json(current)));
    }
  }
}
assert.equal(routes, 10);
for (const api of [specs.auth, specs.history]) {
  const original = api.components.schemas.UserSummary;
  assert.equal(original?.properties?.origin, undefined, "no shared user DTO disclosure");
}
const legacyRow = specs.auth.components.schemas.UserSummary;
const bareUUID = { $ref: "#/components/schemas/BareUUID" };
const { origin, id: contactID, avatar_version: avatarVersion, ...sharedFields } = spec.components.schemas.ContactWithOrigin.properties;
const { id: legacyID, avatar_version: legacyAvatar, ...legacyFields } = legacyRow.properties;
assert.deepEqual(sharedFields, legacyFields);
assert.deepEqual(legacyID, { type: "string", format: "uuid" });
assert.deepEqual(contactID, bareUUID);
assert.deepEqual(avatarVersion, { description: legacyAvatar.description, oneOf: [{ type: "null" }, bareUUID] });
assert.deepEqual(origin, { $ref: "#/components/schemas/ContactOrigin" });

const a = "8f4f2c3a-9ad8-4c6a-8f90-3d24b54a21a0";
const b = "23968cc7-c30c-47b0-a741-6b81249aa5e7";
// Match Auth/History's hexadecimal UUID normalization, not case folding of
// opaque tokens or symbolic names used only by the fixtures.
const isUUID = compile(bareUUID);
const canonicalID = (id) => isUUID(id) ? id.toLowerCase() : id;
const user = { id: a, username: "Alice", avatar_version: null };
const pair = { sender_id: a, recipient_id: b };
const contactRevision = { contact_revision: "revision_1" };
const decision = (result, extra = {}) => ({ decision: result, ...extra });

function examples(schema, positive, negative) {
  const validate = compile(schema);
  for (const value of positive) {
    assert.ok(validate(value), "rejected " + JSON.stringify(value) + ": " + JSON.stringify(validate.errors));
  }
  for (const value of negative) assert.ok(!validate(value), "accepted " + JSON.stringify(value));
}

const malformedIDs = ["urn:uuid:" + a, "{" + a + "}", a.replaceAll("-", ""), a + "\n", " " + a];
for (const route of ["/contacts/{contact_id}", "/auth/privacy/blocks/{user_id}"]) {
  examples(spec.paths[route].parameters[0].schema, [a, a.toUpperCase()], malformedIDs);
}
const legacy = { contacts: [user] };
const liveContacts = (body, cacheControl) => validateResponse("auth", "/contacts", "get", 200, body, {
  "content-type": "application/json",
  ...(cacheControl === undefined ? {} : { "cache-control": cacheControl }),
});
liveContacts(legacy, "no-store");
liveContacts(legacy, "private, no-store");
const expanded = { contacts: [{ ...user, origin: "manual" }], origins_included: true };
const expandedEmpty = { contacts: [], origins_included: true };
liveContacts(expanded, "private, no-store");
liveContacts(expandedEmpty, "private, no-store");
liveContacts({
  contacts: [{ ...user, id: a.toUpperCase(), avatar_version: b, origin: "auto" }],
  origins_included: true,
}, "private, no-store");
for (const body of [expanded, expandedEmpty]) {
  for (const cache of [undefined, "no-store", "public"]) {
    assert.throws(() => liveContacts(body, cache), /Cache-Control|expanded contacts must be private and not stored/);
  }
}
for (const id of malformedIDs) {
  for (const field of ["id", "avatar_version"]) {
    assert.throws(() => liveContacts({
      contacts: [{ ...user, origin: "manual", [field]: id }], origins_included: true,
    }, "private, no-store"), /OpenAPI response mismatch/);
  }
}
assert.throws(() => liveContacts({ contacts: [{ ...user, origin: "manual" }] }, "private, no-store"),
  /OpenAPI response mismatch/);
for (const cache of [undefined, "public"]) {
  assert.throws(() => liveContacts(legacy, cache), /Cache-Control/);
}
for (const id of malformedIDs) {
  assert.throws(() => liveContacts({ contacts: [{ ...user, id }] }, "no-store"), /OpenAPI response mismatch/);
}

const liveContactCases = [
  ["get", "/contacts", [[401, "unauthorized"], [422, "validation_error"], [500, "internal_error"]]],
  ["put", "/contacts/{contact_id}", [[204], [401, "unauthorized"], [404, "user_not_found"],
    [422, "validation_error"], [500, "internal_error"]]],
  ["delete", "/contacts/{contact_id}", [[204], [401, "unauthorized"], [422, "validation_error"],
    [500, "internal_error"]]],
];
for (const [method, route, statuses] of liveContactCases) {
  for (const [status, code] of statuses) {
    const body = code ? { code, message: "Тестовый ответ" } : "";
    const headers = {
      ...(code ? { "content-type": "application/json" } : {}),
      ...(status === 401 ? { "www-authenticate": "Bearer" } : {}),
      "cache-control": "private, no-store",
    };
    const check = (changedBody = body, changedHeaders = headers) =>
      validateResponse("auth", route, method, status, changedBody, changedHeaders);
    check();
    const legacyCache = { ...headers, "cache-control": "no-store" };
    if (method === "get" && status === 422) {
      assert.throws(() => check(body, legacyCache), /Cache-Control/);
    } else {
      check(body, legacyCache);
    }
    for (const invalid of [undefined, "public"]) {
      assert.throws(() => check(body, { ...headers, "cache-control": invalid }), /Cache-Control/);
    }
    if (status === 401) {
      for (const invalid of [undefined, "Basic"]) {
        assert.throws(() => check(body, { ...headers, "www-authenticate": invalid }), /WWW-Authenticate/);
      }
    }
    if (code) {
      const wrongCode = code === "unauthorized" ? "validation_error" : "unauthorized";
      assert.throws(() => check({ ...body, code: wrongCode }), /OpenAPI response mismatch/);
    } else {
      assert.throws(() => check({ unexpected: true }), /204 must have no JSON body/);
    }
  }
}
examples(json(response(get, "200")), [
  legacy, { contacts: [] }, { contacts: [], origins_included: true },
  { contacts: [{ ...user, origin: "manual" }], origins_included: true },
  { contacts: [{ ...user, origin: "auto" }], origins_included: true },
  { contacts: [{ ...user, id: a.toUpperCase() }] },
  { contacts: [{ ...user, id: a.toUpperCase(), avatar_version: b.toUpperCase(), origin: "manual" }],
    origins_included: true },
], [
  { contacts: [{ ...user, origin: "auto" }] },
  { contacts: [user], origins_included: true },
  { contacts: [{ ...user, origin: "unknown" }], origins_included: true },
  { contacts: [], origins_included: false },
  { contacts: [], blocked_by: [b] },
  { contacts: [user], blocked_by: [b] },
  ...malformedIDs.flatMap((id) => [
    { contacts: [{ ...user, id }] },
    { contacts: [{ ...user, id, origin: "manual" }], origins_included: true },
    { contacts: [{ ...user, avatar_version: id, origin: "manual" }], origins_included: true },
  ]),
]);
// OpenAPI headers and body are validated independently. This control also
// validates the projection-specific wire rule on the combined response.
const contactResponse = response(get, "200");
const contactHeader = compile(resolve(planned, contactResponse.headers["Cache-Control"].$ref).schema);
const contactsBody = compile(json(contactResponse));
const contactWire = (cacheControl, body) => contactHeader(cacheControl) && contactsBody(body)
  && new Set(body.contacts.map(({ id }) => canonicalID(id))).size === body.contacts.length
  // Auth orders ASCII usernames by their lowercase keys in C collation.
  && body.contacts.every(({ username }, index, list) => index === 0
    || list[index - 1].username.toLowerCase() <= username.toLowerCase())
  && (body.origins_included !== true || cacheControl === "private, no-store");
for (const otherID of [a, a.toUpperCase()]) {
  const other = { ...user, id: otherID };
  assert.ok(!contactWire("no-store", { contacts: [user, other] }), "legacy IDs must be unique");
  for (const otherOrigin of ["manual", "auto"]) {
    const rows = [{ ...user, origin: "manual" }, { ...other, origin: otherOrigin }];
    for (const contacts of [rows, [...rows].reverse()]) {
      assert.ok(!contactWire("private, no-store", { contacts, origins_included: true }),
        "expanded IDs must be unique regardless of origin and order");
    }
  }
}
const contactsReadMatrix = [
  { server: "old", optIn: false, expanded: false, cache: "no-store" },
  { server: "old", optIn: true, expanded: false, cache: "no-store" },
  { server: "new", optIn: false, expanded: false, cache: "private, no-store" },
  { server: "new", optIn: true, expanded: true, cache: "private, no-store" },
];
function matchesContactsRead({ server, optIn }, cache, body) {
  const expectExpansion = server === "new" && optIn;
  const expectCache = server === "new" ? "private, no-store" : "no-store";
  return contactWire(cache, body) && cache === expectCache
    && Object.hasOwn(body, "origins_included") === expectExpansion
    && body.contacts.every((item) => Object.hasOwn(item, "origin") === expectExpansion);
}
const sortedContactRows = [
  // Raw-case sorting puts Zulu first; locale collation can put _ before 9.
  [{ ...user, username: "alice" }, { id: b, username: "Zulu" }],
  [{ ...user, username: "alice9" }, { id: b, username: "Alice_1" }],
];
for (const input of contactsReadMatrix) {
  for (const rows of [[], [user], ...sortedContactRows]) {
    const variants = {
      legacy: { contacts: rows },
      expanded: { contacts: rows.map((row) => ({ ...row, origin: "manual" })), origins_included: true },
    };
    const expected = input.expanded ? variants.expanded : variants.legacy;
    const other = input.expanded ? variants.legacy : variants.expanded;
    assert.ok(matchesContactsRead(input, input.cache, expected), JSON.stringify(input));
    if (rows.length > 1) {
      const reversed = { ...expected, contacts: [...expected.contacts].reverse() };
      assert.ok(!matchesContactsRead(input, input.cache, reversed), "reject reversed username order");
    }
    assert.ok(!matchesContactsRead(input, input.cache, other), "reject wrong projection");
    assert.ok(!matchesContactsRead(input, undefined, expected));
    assert.ok(!matchesContactsRead(input, "public", expected));
    assert.ok(!matchesContactsRead(input, input.cache === "no-store" ? "private, no-store" : "no-store", expected));
  }
}
examples(get.parameters[0].schema, ["true"], [true, "1", "false", "True", ["true", "true"]]);
examples(requestSchema(setPolicy), [{ mode: "all" }, { mode: "manual_contacts" }], [
  {}, { mode: "contacts_only" }, { mode: null }, { mode: "all", user_id: b },
]);
const blocksSchema = json(response(listBlocks, "200"));
examples(blocksSchema, [{ user_ids: [] }, { user_ids: [b, a] }, { user_ids: [a.toUpperCase()] }], [
  { user_ids: [a, a] }, { user_ids: [a], blocked_by: [b] }, { user_ids: ["unknown"] },
  ...malformedIDs.map((id) => ({ user_ids: [id] })),
]);
// The response shape does not express ordering; also assert the wire rule.
const validateBlockList = compile(blocksSchema);
const blocksWire = (body) => validateBlockList(body) && body.user_ids.every(
  (id, index, list) => index === 0 || canonicalID(list[index - 1]) < canonicalID(id),
);
assert.ok(blocksWire({ user_ids: [] }));
assert.ok(blocksWire({ user_ids: [b, a] }));
assert.ok(!blocksWire({ user_ids: [a, b] }), "reject reversed UUID order");
assert.ok(blocksWire({ user_ids: [b, a.toUpperCase()] }), "order uses UUID values");
for (const duplicate of [[a, a.toUpperCase()], [a.toUpperCase(), a]]) {
  assert.ok(!blocksWire({ user_ids: duplicate }), "reject duplicate UUIDs despite different case");
}
examples(requestSchema(check), [pair], [
  { ...pair, actor_id: a }, { chat_id: b, sender_id: a }, { ...pair, body: "test" },
]);
// Like projections, the typed schema cannot compare canonical UUID values.
// Validate the semantic condition for both internal request shapes as well.
function pairWire(op) {
  const validate = compile(requestSchema(op));
  return (body) => validate(body) && canonicalID(body.sender_id) !== canonicalID(body.recipient_id);
}
for (const [op, payload] of [[check, pair], [accepted, { ...pair, ...contactRevision, message_id: b }]]) {
  const valid = pairWire(op);
  assert.ok(valid(payload));
  assert.ok(valid({ ...payload, sender_id: a.toUpperCase() }));
  assert.ok(!valid({ ...payload, recipient_id: a }));
  assert.ok(!valid({ ...payload, recipient_id: a.toUpperCase() }));
  const idFields = Object.keys(payload).filter((key) => key.endsWith("_id"));
  examples(requestSchema(op), [Object.fromEntries(Object.entries(payload).map(([field, value]) => [
    field, idFields.includes(field) ? value.toUpperCase() : value,
  ]))], idFields.flatMap((field) => malformedIDs.map((value) => ({ ...payload, [field]: value }))));
}
examples(json(response(check, "200")), [
  decision("deny"), decision("allow"), decision("allow", { post_commit_contact: contactRevision }),
], [
  { allowed: true }, decision("unknown"), decision("deny", { mode: "manual_contacts" }),
  decision("deny", { post_commit_contact: contactRevision }),
  decision("allow", { post_commit_contact: { contact_revision: "" } }),
  decision("allow", { post_commit_contact: { ...contactRevision, user_id: a } }),
]);
const decisionResponse = response(check, "200");
const decisionExamples = decisionResponse.content["application/json"].examples;
assert.deepEqual(decisionExamples.allWithoutContact.value,
  decision("allow", { post_commit_contact: contactRevision }));
assert.deepEqual(decisionExamples.allowWithoutAuto.value, decision("allow"));
assert.deepEqual(decisionExamples.deny.value, decision("deny"));
const decisionVariants = spec.components.schemas.DirectMessageDecision.oneOf;
assert.equal(decisionVariants.length, 3);
const responseCases = ["deny", "allowWithoutAuto", "allWithoutContact"];
for (const [index, variant] of decisionVariants.entries()) {
  const expectedCase = responseCases[index];
  examples(variant, [decisionExamples[expectedCase].value],
    responseCases.filter((name) => name !== expectedCase).map((name) => decisionExamples[name].value));
}
// Read and decision fixtures share the planned JSON media type and the
// operation's actual Cache-Control schema. Pairs preserve duplicate lines
// for negative cases; parsed maps may still carry arrays or combined values.
function singleHeader(raw, name) {
  const lines = Array.isArray(raw) ? raw : Object.entries(raw ?? {});
  const matches = lines.filter((line) => Array.isArray(line) && typeof line[0] === "string"
    && line[0].toLowerCase() === name);
  if (matches.length !== 1 || typeof matches[0][1] !== "string" || /[\r\n]/.test(matches[0][1])) return undefined;
  return matches[0][1];
}

function isJSONMedia(raw) {
  // Only test application/json. RFC 9110 §§5.6.4 and 5.6.6 allow OWS and
  // empty semicolon slots, but no whitespace around "=" in a parameter.
  // Don't recover malformed/combined field values as WHATWG MIMEType does.
  const type = /^[ \t]*application\/json[ \t]*/i.exec(raw);
  if (!type) return false;
  const parameter = /;[ \t]*(?:([!#$%&'*+.^_\x60|~\w-]+)=(?:"(?:[\t\x20-\x21\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t\x20-\x7e\x80-\xff])*"|[!#$%&'*+.^_\x60|~\w-]+)[ \t]*)?/iy;
  const seen = new Set();
  for (let offset = type[0].length; offset < raw.length; offset = parameter.lastIndex) {
    parameter.lastIndex = offset;
    const match = parameter.exec(raw);
    if (!match) return false;
    const name = match[1]?.toLowerCase();
    if (name && seen.has(name)) return false;
    if (name) seen.add(name);
  }
  return true;
}

const jsonMediaCases = {
  valid: [
    "application/json;", "application/json;\t ; ",
    " \tAPPLICATION/JSON \t;\t ; charset=utf-8\t;\t",
    'application/json; charset="utf-8"; label="a; b, c"; profile=""',
    'application/json; profile="with escaped quote \\" and backslash \\\\"',
    'application/json; profile="a\x80b\\\xffc"',
  ],
  invalid: [
    "application/json; charset =utf-8", "application/json; charset= utf-8",
    "application/json; charset = utf-8", "application/json; charset=\tutf-8",
    "application/json; charset=", "application/json; charset", "application/json; =utf-8",
    "application/json; charset=utf-8; CHARSET=utf-8", "application/json; charset=utf-8; CHARSET=ascii",
    "application/json, application/json", "application/json; charset=utf-8, text/plain",
    'application/json; profile="unterminated', 'application/json; profile="a\x7fb"',
    "application/json;\u00a0charset=utf-8", "application/json\r",
    "application /json", "application/json-invalid", "text/plain",
  ],
};
for (const media of jsonMediaCases.valid) assert.ok(isJSONMedia(media), JSON.stringify(media));
for (const media of jsonMediaCases.invalid) assert.ok(!isJSONMedia(media), JSON.stringify(media));

function jsonWireValidator(op, validateBody = compile(json(response(op, "200")))) {
  const reply = response(op, "200");
  const header = reply.headers["Cache-Control"];
  const validateCache = compile(resolve(planned, header.$ref).schema);
  return ({ headers, body }) => {
    const media = singleHeader(headers, "content-type");
    if (media === undefined || !isJSONMedia(media)) return false;
    const cache = singleHeader(headers, "cache-control");
    return validateCache(cache) && validateBody(body, cache);
  };
}
const validateParsedDecision = jsonWireValidator(check);
function decodeFixtureDecision({ headers, raw }) {
  // Fixture adapter, not a proposed History decoder: the existing YAML
  // parser flags duplicate decoded names and JSON.parse enforces JSON syntax.
  // DM-02 must exercise real History's raw HTTP path when it exists.
  if (!Buffer.isBuffer(raw)) return undefined;
  let text, body;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!validateParsedDecision({ headers, body })) return undefined;
  // After JSON.parse succeeds, literal CR and tabs can only be structural
  // whitespace. Escaped property names and escaped control characters stay
  // untouched for the duplicate scanner.
  const scanText = text.replace(/\r\n?/g, "\n").replace(/\t/g, " ");
  const syntax = YAML.parseDocument(scanText, { schema: "json", strict: true, uniqueKeys: true });
  if (syntax.errors.some(({ code }) => code === "DUPLICATE_KEY")) return undefined;
  assert.equal(syntax.errors.length, 0, "duplicate scanner cannot handle a valid JSON decision fixture");
  return body;
}
const reconcileReads = {
  contacts: jsonWireValidator(get, (body, cache) => contactWire(cache, body) && body.origins_included === true),
  mode: jsonWireValidator(getPolicy),
  blocks: jsonWireValidator(listBlocks, blocksWire),
};
require("./contact-privacy-scenarios.cjs")({
  decodeFixtureDecision,
  jsonMediaCases,
  rawPolicyCases: require("./contact-privacy-raw-policy-fixtures.json"),
  validateRead: (resource, read) => Object.hasOwn(reconcileReads, resource) && reconcileReads[resource](read),
  examples: decisionExamples,
  user,
  secondUserId: b,
  canonicalID,
});

examples(requestSchema(accepted), [{ ...pair, ...contactRevision, message_id: b }], [
  { ...pair, message_id: b }, { ...pair, ...contactRevision },
  { ...pair, ...contactRevision, message_id: b, origin: "manual" },
]);
assert.equal(response(add, "429").headers["Retry-After"].required, true);
examples(response(add, "429").headers["Retry-After"].schema,
  [1, 86400], [0, -1, 1.5, 86401, "tomorrow"]);
for (const [op, status, code] of [
  [get, "401", "unauthorized"], [get, "422", "validation_error"],
  [add, "404", "user_not_found"], [add, "429", "manual_contact_limit"],
  [add, "422", "validation_error"], [remove, "422", "validation_error"],
  [block, "404", "user_not_found"], [block, "422", "validation_error"],
  [unblock, "422", "validation_error"],
  [check, "503", "temporarily_unavailable"], [accepted, "409", "idempotency_conflict"],
]) {
  const known = { code, message: "Текст для человека" };
  examples(json(response(op, status)), [known],
    [{ ...known, code: "other" }, { ...known, contact_origin: "auto" }, { ...known, mode: "all" }]);
}
// Legacy runtime also emits 500 on storage errors, even though auth.yaml
// does not enumerate that outcome. Keep this explicit for all three verbs.
for (const op of legacyContactOperations) {
  const internalError = response(op, "500");
  const releaseError = {
    code: "internal_error",
    message: "Внутренняя ошибка сервера.",
    request_id: "legacy-request",
  };
  examples(json(internalError), [releaseError, { code: "internal_error", message: "Ошибка." }], [
    { ...releaseError, code: "temporarily_unavailable" },
    { ...releaseError, details: [{ field: "database", reason: "private" }] },
    { ...releaseError, origins_included: true },
    { code: "internal_error" },
  ]);
  const legacyCache = resolve(planned, internalError.headers["Cache-Control"].$ref).schema;
  examples(legacyCache, ["no-store", "private, no-store"], [undefined, "private", "public"]);
  examples(json(response(op, "503")),
    [{ code: "temporarily_unavailable", message: "Операция временно недоступна." }], [releaseError]);
}
assert.equal(response(remove, "204").content, undefined);
console.log("Planned contact privacy contract: 10 operations, legacy projection, security, no-store and positive/negative schema controls");

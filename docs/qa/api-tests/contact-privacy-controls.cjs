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
const setPolicy = operation("/auth/privacy/incoming-messages", "put");
const listBlocks = operation("/auth/privacy/blocks", "get");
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
      const legacyStatus = livePath?.[method]?.responses[status] !== undefined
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
const { origin, ...sharedFields } = spec.components.schemas.ContactWithOrigin.properties;
assert.deepEqual(sharedFields, legacyRow.properties);
assert.deepEqual(origin, { $ref: "#/components/schemas/ContactOrigin" });

const a = "8f4f2c3a-9ad8-4c6a-8f90-3d24b54a21a0";
const b = "23968cc7-c30c-47b0-a741-6b81249aa5e7";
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

const legacy = { contacts: [user] };
validateResponse("auth", "/contacts", "get", 200, legacy, { "content-type": "application/json" });
validateResponse("auth", "/contacts/{contact_id}", "put", 204, "", {});
validateResponse("auth", "/contacts/{contact_id}", "delete", 204, "", {});
assert.throws(() => validateResponse("auth", "/contacts", "get", 200,
  { contacts: [{ ...user, origin: "manual" }] }, { "content-type": "application/json" }));
examples(json(response(get, "200")), [
  legacy, { contacts: [] }, { contacts: [], origins_included: true },
  { contacts: [{ ...user, origin: "manual" }], origins_included: true },
  { contacts: [{ ...user, origin: "auto" }], origins_included: true },
], [
  { contacts: [{ ...user, origin: "auto" }] },
  { contacts: [user], origins_included: true },
  { contacts: [{ ...user, origin: "unknown" }], origins_included: true },
  { contacts: [], origins_included: false },
  { contacts: [], blocked_by: [b] },
  { contacts: [user], blocked_by: [b] },
]);
// OpenAPI headers and body are validated independently. This control also
// validates the projection-specific wire rule on the combined response.
const contactResponse = response(get, "200");
const contactHeader = compile(resolve(planned, contactResponse.headers["Cache-Control"].$ref).schema);
const contactsBody = compile(json(contactResponse));
const contactWire = (cacheControl, body) => contactHeader(cacheControl) && contactsBody(body)
  && (body.origins_included !== true || cacheControl === "private, no-store");
for (const body of [legacy, { contacts: [] }]) {
  assert.ok(contactWire("no-store", body));
  assert.ok(contactWire("private, no-store", body));
  assert.ok(!contactWire("private", body));
  assert.ok(!contactWire(undefined, body));
}
for (const body of [
  { contacts: [], origins_included: true },
  { contacts: [{ ...user, origin: "manual" }], origins_included: true },
]) {
  assert.ok(contactWire("private, no-store", body));
  assert.ok(!contactWire("no-store", body));
  assert.ok(!contactWire("public", body));
  assert.ok(!contactWire(undefined, body));
}
examples(get.parameters[0].schema, ["true"], [true, "1", "false", "True", ["true", "true"]]);
examples(requestSchema(setPolicy), [{ mode: "all" }, { mode: "manual_contacts" }], [
  {}, { mode: "contacts_only" }, { mode: null }, { mode: "all", user_id: b },
]);
examples(json(response(listBlocks, "200")), [{ user_ids: [] }, { user_ids: [a, b] }], [
  { user_ids: [a, a] }, { user_ids: [a], blocked_by: [b] }, { user_ids: ["unknown"] },
]);
examples(requestSchema(check), [pair], [
  { ...pair, actor_id: a }, { chat_id: b, sender_id: a }, { ...pair, body: "test" },
]);
examples(json(response(check, "200")), [
  decision("deny"), decision("allow"), decision("allow", { post_commit_contact: contactRevision }),
], [
  { allowed: true }, decision("unknown"), decision("deny", { mode: "manual_contacts" }),
  decision("deny", { post_commit_contact: contactRevision }),
  decision("allow", { post_commit_contact: { contact_revision: "" } }),
  decision("allow", { post_commit_contact: { ...contactRevision, user_id: a } }),
]);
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

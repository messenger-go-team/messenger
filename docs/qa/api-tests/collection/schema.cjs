const fs = require("node:fs");
const path = require("node:path");
const YAML = require("yaml");
const Ajv2020 = require("ajv/dist/2020");
const addFormats = require("ajv-formats");
const assert = require("node:assert/strict");
const root = path.resolve(__dirname, "../../../..");
const specs = Object.fromEntries(
  ["auth", "history"].map((name) => [
    name,
    YAML.parse(
      fs.readFileSync(path.join(root, "api/openapi", name + ".yaml"), "utf8"),
    ),
  ]),
);
const ajv = new Ajv2020({
  allErrors: true,
  strict: true,
  validateFormats: true,
});
addFormats(ajv);
ajv.addFormat("int64", { type: "number", validate: Number.isSafeInteger });
ajv.addKeyword({
  keyword: "x-maxUtf8Bytes",
  type: "string",
  schemaType: "number",
  validate: (max, value) => value.isWellFormed() && Buffer.byteLength(value, "utf8") <= max,
});
for (const keyword of ["example", "components"])
  ajv.addKeyword({ keyword, valid: true });
const cache = new Map();
function resolve(spec, value) {
  while (value?.$ref)
    value = value.$ref
      .slice(2)
      .split("/")
      .reduce((x, k) => x[k], spec);
  return value;
}
function responseSchema(api, route, method, status) {
  const key = [api, route, method, status].join(" ");
  if (cache.has(key)) return cache.get(key);
  const spec = specs[api];
  assert.equal(spec.openapi, "3.1.0");
  const response = resolve(
    spec,
    spec.paths[route][method].responses[String(status)],
  );
  assert.ok(response, "status missing from OpenAPI: " + key);
  const schema = response.content?.["application/json"]?.schema;
  const validate = schema
    ? ajv.compile({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        ...schema,
        components: spec.components,
      })
    : null;
  const result = { response, validate };
  cache.set(key, result);
  return result;
}
function validateResponse(api, route, method, status, body, headers = {}, options = {}) {
  const { response, validate } = responseSchema(api, route, method, status);
  if (api === "auth" && (route === "/contacts" || route === "/contacts/{contact_id}")) {
    for (const [name, rawHeader] of Object.entries(response.headers ?? {})) {
      const header = resolve(specs.auth, rawHeader);
      const value = headers[name.toLowerCase()];
      if (value === undefined && !header.required) continue;
      assert.ok(ajv.validate(header.schema, value), name + " does not match the contacts response contract");
    }
  }
  if (status === 204) {
    assert.equal(body, "", "204 must have no JSON body");
    return;
  }
  if (!validate) {
    const contentType = String(headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
    const schema = response.content?.[contentType]?.schema;
    assert.equal(schema?.type, "string", "response media type is missing from OpenAPI");
    assert.equal(schema.format, "binary", "binary response schema is missing");
    // Bruno can decode binary responses as text. Validate the public wire
    // headers here; Go integration compares the exact raster bytes.
    assert.match(String(headers["content-length"] || ""), /^[1-9][0-9]*$/);
    return;
  }
  assert.match(
    String(headers["content-type"] || ""),
    /^application\/json(?:;|$)/i,
  );
  const valid = validate(body);
  assert.ok(
    valid,
    "OpenAPI response mismatch: " + JSON.stringify(validate.errors),
  );
  if (api === "auth" && route === "/contacts" && method === "get" && Number(status) === 200) {
    // Headers and body are separate in OpenAPI. Enforce the marker-dependent
    // rule on the full wire response, even when the contact list is empty.
    if (body.origins_included === true) {
      assert.equal(headers["cache-control"], "private, no-store", "expanded contacts must be private and not stored");
    }
  }
  if (api === "history" && route === "/chats/{chat_id}/messages/{message_id}/context"
      && method === "get" && Number(status) === 200) {
    // JSON Schema cannot relate target_message_id to another field's value.
    const targets = body.messages.filter(({ id }) => id === body.target_message_id);
    assert.equal(targets.length, 1, "message context must contain its target exactly once");
    const needsQuote = options.includeReplyQuote === true && targets[0].has_reply === true;
    assert.equal(Object.hasOwn(body, "reply_quote"), needsQuote,
      "reply_quote must match requested projection and target marker");
  }
}
module.exports = { specs, resolve, responseSchema, validateResponse };

const assert = require("node:assert/strict");
const { specs, validateResponse } = require("./collection/schema.cjs");

const route = "/chats/{chat_id}/messages/{message_id}/context";
const headers = { "content-type": "application/json" };
const op = specs.history.paths[route].get;
const quoteParam = op.parameters.find(({ name }) => name === "include_reply_quote");
assert.deepEqual(
  { in: quoteParam.in, required: quoteParam.required, schema: quoteParam.schema },
  { in: "query", required: false, schema: { type: "boolean", const: true } },
);
const example = op.responses["200"].content["application/json"].example;
const target = example.messages.find(({ id }) => id === example.target_message_id);
const original = example.messages[0];
assert.ok(target && original && target.id !== original.id);
const context = {
  ...example,
  messages: [target],
  next_before_seq: target.seq,
  next_after_seq: target.seq,
};
const validate = (body, includeReplyQuote = false) =>
  validateResponse("history", route, "get", 200, body, headers, { includeReplyQuote });
const replies = { ...context, messages: [{ ...target, has_reply: true }] };
const available = {
  state: "available",
  message_id: original.id,
  sender_id: original.sender_id,
  excerpt: original.body,
  has_attachments: false,
};
const withQuote = (reply_quote) => ({ ...replies, reply_quote });

// Pre-reply history keeps the exact shape. The quote is keyed by the response message.
validate(context);
// Without explicit opt-in, a reply still opens with only its marker.
validate(replies);
const markedNeighbor = {
  ...example,
  messages: example.messages.map((msg) => msg.id === original.id ? { ...msg, has_reply: true } : msg),
};
validate(markedNeighbor, true);
assert.throws(() => validate(replies, true), /projection and target marker/);
assert.throws(() => validate(withQuote(available)), /projection and target marker/);
assert.throws(() => validate({ ...markedNeighbor, reply_quote: available }, true),
  /projection and target marker/);
validate(withQuote(available), true);
validate(withQuote({ ...available, excerpt: "Текст после правки" }), true);
validate(withQuote({ ...available, excerpt: "", has_attachments: true }), true);
validate(withQuote({ ...available, excerpt: "😀".repeat(160) }), true);
for (const state of ["unavailable", "deleted"]) {
  validate(withQuote({ state }), true);
  for (const [field, value] of Object.entries({
    message_id: original.id,
    sender_id: original.sender_id,
    seq: original.seq,
    excerpt: original.body,
    attachments: [],
    url: "https://example.test/attachment",
  })) {
    assert.throws(() => validate(withQuote({ state, [field]: value }), true), /OpenAPI response mismatch/);
  }
}
for (const invalid of [
  withQuote(null),
  withQuote({ state: "temporarily_unavailable" }),
  withQuote({ ...available, excerpt: "😀".repeat(161) }),
  withQuote({ ...available, excerpt: "" }),
  withQuote({ ...available, reply_quote: available }),
  { ...replies, messages: [{ ...target, has_reply: false }] },
  { ...replies, messages: [{ ...target, reply_to_message_id: original.id }] },
]) {
  assert.throws(() => validate(invalid, true), /OpenAPI response mismatch/);
}

validateResponse("history", route, "get", 404,
  specs.history.components.responses.LaterNotFound.content["application/json"].example, headers);
validateResponse("history", route, "get", 422,
  { code: "validation_error", message: "Недопустимый параметр" }, headers);
validateResponse("history", route, "get", 503,
  specs.history.components.responses.ServiceUnavailable.content["application/json"].example, headers);

console.log("Reply contract: legacy context, viewer quote and privacy/error states checked");

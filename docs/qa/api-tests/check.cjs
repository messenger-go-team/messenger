const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { cases } = require("./collection/plan.cjs");
const {
  specs,
  responseSchema,
  validateResponse,
} = require("./collection/schema.cjs");
const { redact } = require("./report.cjs");
const generated = require("./generate.cjs").generate(true);
// A Windows checkout can read a case-only path mismatch that Linux CI cannot.
const index = spawnSync(
  "git",
  ["ls-files", "--full-name", "--", "docs/qa/api-tests/collection"],
  {
    cwd: require("node:path").resolve(__dirname, "../../.."),
    encoding: "utf8",
  },
);
assert.equal(
  index.status,
  0,
  "read Git index for portable generated filenames",
);
const tracked = index.stdout.trim().split(/\r?\n/);
for (const filename of generated.keys()) {
  const expected = "docs/qa/api-tests/collection/" + filename;
  const existing = tracked.find(
    (p) => p.toLowerCase() === expected.toLowerCase(),
  );
  assert.ok(
    !existing || existing === expected,
    "Git index filename case mismatch: " +
      existing +
      " -> " +
      expected +
      "; use a two-step git mv",
  );
}
assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
// Attachment routes have live coverage in the History Go integration suite.
// Once an operation has a Bruno case, require full response coverage here too.
const pendingAttachmentOperations = new Set([
  "getAttachmentLimits",
  "uploadAttachment",
  "downloadAttachment",
  "getAttachmentThumbnail",
]);
for (const [api, spec] of Object.entries(specs))
  for (const [route, ops] of Object.entries(spec.paths))
    for (const [method, op] of Object.entries(ops)) {
      if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
      const liveCases = cases.filter(
        (c) =>
          c.api === api && c.route === route && c.method === method && !c.transport,
      );
      const pending =
        api === "history" &&
        pendingAttachmentOperations.has(op.operationId) &&
        liveCases.length === 0;
      if (!pending) {
        assert.ok(
          liveCases.some((c) => c.status < 300),
          "uncovered operation " + method + " " + route,
        );
      }
      for (const status of Object.keys(op.responses)) {
        if (pending) {
          responseSchema(api, route, method, status);
          continue;
        }
        // These failures are forced and verified at their source by Go CI.
        const goAvatarFailure =
          api === "auth" &&
          (method === "put" && route === "/me/avatar"
            ? { 500: "TestAvatarUploadIntegration", 503: "TestAvatarUploadSlots" }[status]
            : method === "get" && route === "/users/{user_id}/avatar"
              ? { 500: "TestAvatarUploadIntegration", 503: "TestAvatarReadSlots" }[status]
              : method === "delete" && route === "/me/avatar"
                ? { 500: "TestAvatarUploadIntegration" }[status]
                : undefined);
        const goInternalFailure =
          api === "auth" && method === "get" && route === "/internal/users" && status === "500"
            ? "TestInternalUsernameLookupFailure"
            : undefined;
        const goContactFailure =
          api === "auth" && ["/contacts", "/contacts/{contact_id}"].includes(route) && status === "500"
            ? "TestDirectoryIntegration"
            : undefined;
        const goFailure = goAvatarFailure || goInternalFailure || goContactFailure;
        if (goFailure) {
          const { validate } = responseSchema(api, route, method, status);
          assert.ok(validate, "missing response schema for " + goFailure);
          continue;
        }
        assert.ok(
          liveCases.some((c) => String(c.status) === status),
          "uncovered response " + method + " " + route + " " + status,
        );
      }
    }
for (const c of cases)
  if (!c.transport) responseSchema(c.api, c.route, c.method, c.status);
const avatarRead = "/users/{user_id}/avatar";
validateResponse("auth", avatarRead, "get", 200, null, {
  "content-type": "image/png",
  "content-length": "64",
});
for (const headers of [
  { "content-type": "image/svg+xml", "content-length": "64" },
  { "content-type": "image/jpeg", "content-length": "0" },
]) {
  assert.throws(() => validateResponse("auth", avatarRead, "get", 200, null, headers));
}
const user = {
  id: "8f4f2c3a-9ad8-4c6a-8f90-3d24b54a21a0",
  username: "Test",
  created_at: "2026-11-18T12:00:00Z",
};
const headers = { "content-type": "application/json" };

const historySchemas = specs.history.components.schemas;
const attachmentUpload = historySchemas.AttachmentUpload.example;
const checkUpload = (body) =>
  validateResponse("history", "/chats/{chat_id}/attachments", "post", 201, body, headers);
checkUpload(attachmentUpload);
checkUpload({ ...attachmentUpload, attachment: {
  ...attachmentUpload.attachment, media_type: "image/png", has_thumbnail: true,
} });
const thumbnailRoute = "/chats/{chat_id}/attachments/{attachment_id}/thumbnail";
for (const mediaType of ["image/jpeg", "image/png"]) {
  validateResponse("history", thumbnailRoute, "get", 200, null, {
    "content-type": mediaType, "content-length": "512",
  });
}
assert.throws(() => validateResponse("history", thumbnailRoute, "get", 200, null, {
  "content-type": "application/octet-stream", "content-length": "512",
}));

const limitsExample = specs.history.paths["/attachments/limits"].get.responses["200"]
  .content["application/json"].example;
const checkLimits = (count) =>
  validateResponse("history", "/attachments/limits", "get", 200,
    { ...limitsExample, max_files_per_message: count }, headers);
const maxFiles = historySchemas.AttachmentLimits.properties.max_files_per_message.maximum;
checkLimits(limitsExample.max_files_per_message);
checkLimits(maxFiles);
assert.throws(() => checkLimits(maxFiles + 1));

const message = {
  id: "40000000-0000-4000-8000-000000000002",
  chat_id: "20000000-0000-4000-8000-000000000001",
  sender_id: "60000000-0000-4000-8000-000000000001",
  seq: 43,
  body: "Отчёт",
  created_at: "2026-11-08T12:00:01.090Z",
};
const withAttachment = { ...message, attachments: [attachmentUpload.attachment] };
const checkHistoryMessage = (item) => validateResponse(
  "history", "/chats/{chat_id}/messages", "get", 200,
  {
    messages: [item],
    next_before_seq: null,
    next_after_seq: item.seq,
    has_more_before: false,
    has_more_after: false,
  },
  headers,
);
checkHistoryMessage(message);
checkHistoryMessage(withAttachment);
checkHistoryMessage({ ...withAttachment, body: "" });
assert.throws(() => checkHistoryMessage({ ...message, body: "" }));
assert.throws(() => checkHistoryMessage({ ...message, body: "", attachments: [] }));

for (const [fileName, bytes] of [
  ["я".repeat(125) + "a.pdf", 255],
  ["я".repeat(126) + ".pdf", 256],
  ["📎".repeat(62) + "abc.pdf", 255],
  ["📎".repeat(63) + ".pdf", 256],
]) {
  assert.equal(Buffer.byteLength(fileName, "utf8"), bytes);
  const attachment = { ...attachmentUpload.attachment, file_name: fileName };
  const upload = { ...attachmentUpload, attachment };
  const saved = { ...message, attachments: [attachment] };
  if (bytes === 255) {
    checkUpload(upload);
    checkHistoryMessage(saved);
  } else {
    assert.throws(() => checkUpload(upload), /x-maxUtf8Bytes/);
    assert.throws(() => checkHistoryMessage(saved), /x-maxUtf8Bytes/);
  }
}

const attachments = Array.from({ length: maxFiles + 1 }, (_, index) => ({
  ...attachmentUpload.attachment,
  id: "70000000-0000-4000-8000-" + String(index + 1).padStart(12, "0"),
}));
checkHistoryMessage({ ...message, attachments: attachments.slice(0, maxFiles) });
assert.throws(() => checkHistoryMessage({ ...message, attachments }), /maxItems/);

const longestMediaType = historySchemas.AttachmentMediaType.enum.reduce(
  (longest, candidate) => candidate.length > longest.length ? candidate : longest,
);
const maxTimestamp = "9999-12-31T23:59:59.999999999Z";
const emptyEvent = {
  type: "message.new",
  id: "50000000-0000-4000-8000-000000000001",
  ts: maxTimestamp,
  payload: {
    chat_id: message.chat_id,
    client_msg_id: "30000000-0000-4000-8000-000000000002",
    message_id: message.id,
    sender_id: message.sender_id,
    seq: historySchemas.Message.properties.seq.maximum,
    body: "",
    attachments: [],
    created_at: maxTimestamp,
  },
};
const attachmentWithoutName = {
  ...attachmentUpload.attachment,
  file_name: "",
  media_type: longestMediaType,
  size_bytes: historySchemas.Attachment.properties.size_bytes.maximum,
  has_thumbnail: true, // Conservative bound also combines the longest MIME.
};
require("./message-event-controls.cjs")(emptyEvent, attachmentWithoutName);
// A caption code point can use two JSON Unicode escapes. A byte of a UTF-8
// filename can contribute at most one such escape to the serialized event.
const captionBytes = historySchemas.Message.properties.body.maxLength * 12;
const fileNameBytes = historySchemas.AttachmentFileName["x-maxUtf8Bytes"] * 6;
const eventBytes = Buffer.byteLength(JSON.stringify(emptyEvent)) + captionBytes
  + maxFiles * (Buffer.byteLength(JSON.stringify(attachmentWithoutName)) + fileNameBytes)
  + maxFiles - 1; // Commas between attachments.
assert.ok(eventBytes <= 64 * 1024, `message.new can take ${eventBytes} bytes`);
console.log(`Attachment names checked at 255/256 UTF-8 bytes; message.new budget: ${eventBytes} bytes`);
const replyEventBytes = eventBytes + Buffer.byteLength(',"has_reply":true');
assert.ok(replyEventBytes <= 64 * 1024, `message.new reply can take ${replyEventBytes} bytes`);
console.log(`message.new reply budget: ${replyEventBytes} bytes`);

validateResponse("auth", "/me", "get", 200, user, headers);
for (const mutation of [
  { ...user, id: "bad" },
  { ...user, created_at: "invalid" },
  { ...user, extra: true },
  { username: "Test" },
])
  assert.throws(() =>
    validateResponse("auth", "/me", "get", 200, mutation, headers),
  );
validateResponse("auth", "/contacts/{contact_id}", "put", 204, "", { "cache-control": "no-store" });
assert.throws(() =>
  validateResponse("auth", "/contacts/{contact_id}", "put", 204, {}, { "cache-control": "no-store" }),
);
const token = {
  token_type: "Bearer",
  access_token: "test-only",
  expires_in: 900,
};
validateResponse("auth", "/auth/login", "post", 200, token, headers);
assert.throws(() =>
  validateResponse(
    "auth",
    "/auth/login",
    "post",
    200,
    { ...token, expires_in: "900" },
    headers,
  ),
);
assert.equal(
  redact(
    "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJl refresh_token=opaque; password",
    ["password"],
  ),
  "Bearer [JWT REDACTED] refresh_token=[REDACTED]; [REDACTED]",
);
console.log(
  `OpenAPI coverage checked for ${cases.length} live requests; attachment schemas, schema rejection, 204 and redaction controls passed`,
);

const fs = require("node:fs"),
  path = require("node:path");
const workflow = require("yaml").parse(
  fs.readFileSync(
    path.resolve(
      __dirname,
      "../../../.github/workflows/api-contract-tests.yml",
    ),
    "utf8",
  ),
);
const steps = workflow.jobs.contracts.steps;
const verifier = steps.find((s) => s.id === "verify_reports"),
  upload = steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
assert.equal(verifier.run, "npm run check:reports");
assert.ok(steps.indexOf(upload) > steps.indexOf(verifier));
assert.match(upload.if, /steps\.verify_reports\.outcome == 'success'/);
assert.ok(!upload.if.includes("always()"));
console.log("Artifact upload requires successful content verification");

require("./reply-controls.cjs");

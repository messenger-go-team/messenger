FROM golang:1.27.3-alpine AS go-build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY api/gen ./api/gen
COPY internal ./internal
COPY pkg ./pkg
COPY services/auth ./services/auth
COPY services/history ./services/history
COPY cmd/migrate ./cmd/migrate
COPY docs/qa/api-tests/fixture ./docs/qa/api-tests/fixture
RUN CGO_ENABLED=0 go build -o /migrate ./cmd/migrate && CGO_ENABLED=0 go build -o /api-fixture ./docs/qa/api-tests/fixture

FROM node:24.16.0-bookworm-slim
WORKDIR /workspace/docs/qa/api-tests
# Keep Docker aligned with npm's host lock precedence. The exact-name wildcard
# lets this COPY accept an absent npm-shrinkwrap.json.
COPY docs/qa/api-tests/package.json docs/qa/api-tests/package-lock.json docs/qa/api-tests/npm-shrinkwrap.jso[n] ./
RUN npm ci --ignore-scripts
COPY docs/qa/api-tests/audit-qa.cjs ./
ARG QA_AUDIT_RUN_ID
# The supported Compose launcher passes a fresh ID before each build. Do not
# reuse an old successful audit when the exception expired or the feed changed.
RUN test -n "$QA_AUDIT_RUN_ID" && npm run audit:ci
COPY --from=go-build /migrate /usr/local/bin/migrate
COPY --from=go-build /api-fixture /usr/local/bin/api-fixture
COPY services/auth/migrations /workspace/services/auth/migrations
COPY services/history/migrations /workspace/services/history/migrations
COPY api/openapi /workspace/api/openapi
COPY docs/qa/api-tests ./
USER 65532:65532
CMD ["npm", "test"]

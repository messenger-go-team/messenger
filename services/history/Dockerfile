FROM golang:1.27.3-alpine AS build
WORKDIR /src
ENV GOTOOLCHAIN=local

COPY go.mod go.sum ./
RUN go mod download

COPY api/gen ./api/gen
COPY internal ./internal
COPY pkg ./pkg
COPY services/history ./services/history
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /history ./services/history

RUN mkdir -p /var/lib/messenger/attachments && chown 65532:65532 /var/lib/messenger/attachments

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /history /history
COPY --from=build --chown=65532:65532 /var/lib/messenger/attachments /var/lib/messenger/attachments
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/history"]

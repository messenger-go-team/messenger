package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/pkg/messageattachments"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const (
	wsMaxMessageSeq int64 = 9007199254740991
	wsRateLimited         = "rate_limited"
)

type wsEnvelope struct {
	Type    string    `json:"type"`
	ID      string    `json:"id"`
	TS      time.Time `json:"ts"`
	Payload any       `json:"payload"`
}

type wsAckPayload struct {
	ChatID      string    `json:"chat_id"`
	ClientMsgID string    `json:"client_msg_id"`
	MessageID   string    `json:"message_id"`
	Seq         int64     `json:"seq"`
	CreatedAt   time.Time `json:"created_at"`
}

type wsNewPayload struct {
	wsAckPayload
	SenderID    string                        `json:"sender_id"`
	Body        string                        `json:"body"`
	Attachments []messageattachments.Metadata `json:"attachments,omitempty"`
	HasReply    bool                          `json:"has_reply,omitempty"`
}

type wsErrorPayload struct {
	Code         string  `json:"code"`
	Message      string  `json:"message"`
	Retryable    bool    `json:"retryable"`
	RequestType  *string `json:"request_type"`
	ClientMsgID  *string `json:"client_msg_id"`
	RetryAfterMS int64   `json:"retry_after_ms,omitempty"`
}

func (ws *wsEndpoint) handleWSCommand(ctx context.Context, socket *socketSession, inbound wsInboundCommand) {
	cmd, problem := inbound.command, inbound.problem
	if problem != "" {
		ws.replyWSError(socket, cmd, problem)
		return
	}
	if isWSReceiptType(cmd.kind) {
		ws.handleWSReceipt(ctx, socket, cmd)
		return
	}
	mutation := isWSMutationType(cmd.kind)
	if wait := ws.sendLimiter.take(socket.userID); wait > 0 {
		if mutation {
			ws.mutationRejections.Inc()
		} else {
			ws.sendRejections.Inc()
		}
		// Round up so a sub-millisecond wait never becomes an early retry.
		retryAfterMS := wait.Milliseconds()
		if wait%time.Millisecond != 0 {
			retryAfterMS++
		}
		ws.replyWSErrorPayload(socket, cmd, wsErrorPayload{Code: wsRateLimited, RetryAfterMS: retryAfterMS})
		return
	}
	if mutation {
		ws.handleWSMutation(ctx, socket, cmd)
		return
	}
	if ws.history == nil {
		ws.replyWSError(socket, cmd, "temporarily_unavailable")
		return
	}

	rpcCtx, cancel := context.WithTimeout(ctx, ws.historyTimeout)
	saveStarted := time.Now()
	request := &historyv1.SaveMessageRequest{
		ChatId:        cmd.chatID,
		SenderId:      socket.userID,
		ClientMsgId:   cmd.clientMsgID,
		Body:          cmd.body,
		AttachmentIds: cmd.attachmentIDs,
	}
	var saved *historyv1.SaveMessageResponse
	var err error
	isReply, hasAttachments := cmd.replyToMessageID != "", len(cmd.attachmentIDs) != 0
	switch {
	case isReply:
		// Never retry a reply through either legacy RPC: doing so loses the
		// original and can commit an ordinary message instead.
		var result *historyv1.SaveReplyResponse
		result, err = ws.history.SaveReply(rpcCtx, &historyv1.SaveReplyRequest{
			Message: request, ReplyToMessageId: cmd.replyToMessageID,
		})
		saved = result.GetSaved()
	case hasAttachments:
		// Older History versions ignored attachment_ids in SaveMessage.
		// A distinct RPC fails before any write, even during a rolling rollback.
		var result *historyv1.SaveMessageWithAttachmentsResponse
		result, err = ws.history.SaveMessageWithAttachments(rpcCtx, &historyv1.SaveMessageWithAttachmentsRequest{Message: request})
		saved = result.GetSaved()
	default:
		saved, err = ws.history.SaveMessage(rpcCtx, request)
	}
	saveDuration := time.Since(saveStarted).Seconds()
	cancel()
	if err != nil {
		ws.hub.metrics.saveDuration.WithLabelValues(saveFailureResult(err)).Observe(saveDuration)
		if ctx.Err() != nil {
			return
		}
		rpcCode := status.Code(err)
		code := saveWSErrorCode(rpcCode, isReply, hasAttachments)
		if code == "internal_error" {
			ws.logger.Warn("history rejected message save", "grpc_code", rpcCode.String())
		}
		ws.replyWSError(socket, cmd, code)
		return
	}

	created := saved.GetCreatedAt()
	seq := saved.GetSeq()
	attachments, validAttachments := savedWSAttachments(cmd.attachmentIDs, saved.GetAttachments())
	if ws.frames != nil && saved.GetDuplicate() && len(saved.GetAttachments()) == 0 {
		validAttachments = true
	}
	if !validAttachments || !validWSUUID(saved.GetMessageId()) || seq < 1 || seq > wsMaxMessageSeq ||
		created == nil || created.CheckValid() != nil {
		ws.hub.metrics.saveDuration.WithLabelValues("invalid_response").Observe(saveDuration)
		ws.logger.Warn("history returned invalid saved message metadata")
		ws.replyWSError(socket, cmd, "internal_error")
		return
	}

	saveResult := "stored"
	if saved.GetDuplicate() {
		saveResult = "duplicate"
	}
	ws.hub.metrics.saveDuration.WithLabelValues(saveResult).Observe(saveDuration)

	ack := wsAckPayload{
		ChatID:      cmd.chatID,
		ClientMsgID: cmd.clientMsgID,
		MessageID:   strings.ToLower(saved.GetMessageId()),
		Seq:         seq,
		CreatedAt:   created.AsTime().UTC(),
	}
	ackResult := wsQueueUnavailable
	if ctx.Err() == nil {
		ackResult = ws.replyWSEvent(socket, newWSEnvelope("message.ack", cmd.id, ack))
	}
	ws.hub.metrics.ackDuration[ackResult].Observe(time.Since(inbound.receivedAt).Seconds())
	if saved.GetDuplicate() {
		return
	}

	if ws.frames != nil {
		if err := ws.publishFrameNotice(ws.fanoutCtx, socket.userID, cmd.chatID, seq, false); err != nil && ws.fanoutCtx.Err() == nil {
			ws.logger.Warn("saved message reference fanout failed")
		}
		return
	}
	event := newWSEnvelope("message.new", newWSEventID(), wsNewPayload{
		wsAckPayload: ack,
		SenderID:     socket.userID,
		Body:         cmd.body,
		Attachments:  attachments,
		HasReply:     isReply,
	})
	data, err := json.Marshal(event)
	if err != nil || len(data) > wsMaxMessageBytes {
		ws.logger.Warn("could not encode message.new")
		return
	}
	// A committed message can still reach the other participants after the sender leaves.
	if err := ws.broadcastChat(ws.fanoutCtx, jwtauth.Identity{UserID: socket.userID}, cmd.chatID, data); err != nil && ws.fanoutCtx.Err() == nil {
		ws.logger.Warn("saved message fanout failed")
	}
}

func savedWSAttachments(ids []string, saved []*historyv1.Attachment) ([]messageattachments.Metadata, bool) {
	if len(saved) != len(ids) {
		return nil, false
	}
	var files []messageattachments.Metadata
	for i, file := range saved {
		if file.GetId() != ids[i] || file.GetSizeBytes() < 1 || file.GetSizeBytes() > wsMaxMessageSeq ||
			len(file.GetFileName()) == 0 || len(file.GetFileName()) > 255 || !messageattachments.IsAllowedMediaType(file.GetMediaType()) {
			return nil, false
		}
		files = append(files, messageattachments.Metadata{
			ID: file.GetId(), FileName: file.GetFileName(), MediaType: file.GetMediaType(), SizeBytes: file.GetSizeBytes(), HasThumbnail: file.GetHasThumbnail(),
		})
	}
	return files, true
}

func saveWSErrorCode(code codes.Code, isReply, hasAttachments bool) string {
	if isReply && code == codes.NotFound {
		return "reply_unavailable"
	}
	if code == codes.Unimplemented && (isReply || hasAttachments) {
		return "temporarily_unavailable"
	}
	switch code {
	case codes.InvalidArgument:
		return "invalid_payload"
	case codes.NotFound, codes.PermissionDenied:
		return "forbidden"
	case codes.AlreadyExists:
		return "idempotency_conflict"
	case codes.FailedPrecondition:
		return "attachment_unavailable"
	case codes.ResourceExhausted:
		return wsRateLimited
	case codes.Canceled, codes.DeadlineExceeded, codes.Unavailable:
		return "temporarily_unavailable"
	default:
		return "internal_error"
	}
}

func (ws *wsEndpoint) replyWSError(socket *socketSession, cmd wsCommand, code string) {
	ws.replyWSErrorPayload(socket, cmd, wsErrorPayload{Code: code})
}

func (ws *wsEndpoint) replyWSErrorPayload(socket *socketSession, cmd wsCommand, payload wsErrorPayload) {
	if cmd.kind != "" {
		payload.RequestType = &cmd.kind
	}
	if cmd.clientMsgID != "" {
		payload.ClientMsgID = &cmd.clientMsgID
	}
	switch payload.Code {
	case "invalid_json":
		payload.Message = "Ожидается один JSON-объект."
	case "invalid_payload":
		payload.Message = "Некорректные поля команды."
	case "unsupported_type":
		payload.Message = "Команда не поддерживается."
	case "forbidden":
		payload.Message = "Нет доступа к чату."
	case "invalid_seq":
		payload.Message = "Курсор вне допустимого диапазона."
	case "idempotency_conflict":
		payload.Message = "Этот идентификатор уже использован с другим текстом или вложениями."
		if cmd.replyToMessageID != "" || isWSMutationType(cmd.kind) {
			payload.Message = "Этот идентификатор уже использован с другими параметрами."
		}
	case "reply_unavailable":
		payload.Message = "Исходное сообщение недоступно."
	case "attachment_unavailable":
		payload.Message = "Одно или несколько вложений недоступны."
	case wsRateLimited:
		payload.Message = "Сервис перегружен. Повторите позже."
		payload.Retryable = true
	case "temporarily_unavailable":
		payload.Message = "Не удалось подтвердить сохранение. Повторите позже."
		if cmd.kind == wsTypingType {
			payload.Message = "Не удалось проверить доступ к чату."
		}
		payload.Retryable = true
	default:
		payload.Message = "Внутренняя ошибка. Повторите позже."
		payload.Retryable = true
	}

	id := cmd.id
	if id == "" {
		id = newWSEventID()
	}
	ws.replyWSEvent(socket, newWSEnvelope("error", id, payload))
}

func newWSEnvelope(kind, id string, payload any) wsEnvelope {
	return wsEnvelope{Type: kind, ID: id, TS: time.Now().UTC(), Payload: payload}
}

func newWSEventID() string {
	var id [16]byte
	_, _ = rand.Read(id[:])
	id[6] = id[6]&0x0f | 0x40
	id[8] = id[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}

func (ws *wsEndpoint) replyWSEvent(socket *socketSession, event wsEnvelope) wsEnqueueResult {
	data, err := json.Marshal(event)
	if len(data) > wsMaxMessageBytes {
		if problem, ok := event.Payload.(wsErrorPayload); ok {
			problem.RequestType = nil
			event.Payload = problem
			data, err = json.Marshal(event)
		}
	}
	if err != nil || len(data) > wsMaxMessageBytes {
		ws.logger.Warn("could not encode WebSocket reply")
		return wsReplyEncodingError
	}
	ws.hub.mu.Lock()
	defer ws.hub.mu.Unlock()
	user := ws.hub.users[socket.userID]
	if ws.hub.closed || user == nil || !time.Now().Before(socket.expiresAt) {
		return wsQueueUnavailable
	}
	// A registered tab of the same user must not keep a removed socket's queue alive.
	if _, registered := user.sockets[socket]; !registered {
		return wsQueueUnavailable
	}
	return socket.enqueue(data)
}

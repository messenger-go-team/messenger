package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/internal/frameguard"
	"github.com/messenger-go-team/messenger/pkg/jwtauth"
	"github.com/messenger-go-team/messenger/pkg/messageattachments"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
)

const (
	wsMutationEdit   = "message.edit"
	wsMutationHide   = "message.hide"
	wsMutationDelete = "message.delete"
	wsMutationAck    = "message.mutation_ack"
	frameNoticeType  = "internal.message_event.v1"
	frameRPCTimeout  = 250 * time.Millisecond
)

type frameReference struct {
	ChatID string `json:"chat_id"`
	Seq    int64  `json:"seq"`
}

type wsMutationPayload struct {
	frameReference
	MessageID  string `json:"message_id"`
	MessageSeq int64  `json:"message_seq"`
}

type wsMutationAckPayload struct {
	wsMutationPayload
	CommandID string `json:"command_id"`
	Type      string `json:"type"`
}

type frameClient struct {
	rpc        historyv1.MessageEventServiceClient
	cfg        frameguard.Config
	root       *frameguard.Root
	owner      *frameguard.Owner
	ownerID    string
	capability string
	lanes      chan *historyv1.FrameLane
	pending    chan *historyv1.FrameLane
	ctx        context.Context
	stop       context.CancelFunc
	done       chan struct{}
	mu         sync.RWMutex // no release of the kernel witness while a writer can call send
}

func openFrameClient(ctx context.Context, cfg frameguard.Config, rpc historyv1.MessageEventServiceClient) (*frameClient, error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	root, err := frameguard.Open(cfg.Directory, cfg.Installation)
	if err != nil {
		return nil, err
	}
	id := newWSEventID()
	owner, err := root.Create(id)
	if err != nil {
		_ = root.Close()
		return nil, err
	}
	var capability [32]byte
	rand.Read(capability[:])
	f := &frameClient{rpc: rpc, cfg: cfg, root: root, owner: owner, ownerID: id, capability: hex.EncodeToString(capability[:]),
		lanes: make(chan *historyv1.FrameLane, 32), pending: make(chan *historyv1.FrameLane, 32), done: make(chan struct{})}
	if err := f.register(ctx); err != nil {
		_ = owner.Close()
		_ = root.Close()
		return nil, err
	}
	f.ctx, f.stop = context.WithCancel(context.Background())
	for i := 1; i <= cap(f.lanes); i++ {
		f.lanes <- &historyv1.FrameLane{OwnerId: id, Slot: int32(i), Generation: 1}
	}
	go f.runClose()
	return f, nil
}

// register decides while the startup witness is still locked and has not
// escaped to any writer. The internal RPC contract permits UNIMPLEMENTED
// only before entering registration (including a legacy server with no
// method). A supported peer can also mark an exact pre-write rejection
// in trailers. A canceled, lost or unmarked error is not such evidence.
func (f *frameClient) register(ctx context.Context) error {
	start, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if err := start.Err(); err != nil {
		return errors.Join(err, f.owner.DiscardUnregistered())
	}
	if !f.checkWitness() {
		return errors.Join(errors.New("guarded frame owner witness unavailable"), f.owner.DiscardUnregistered())
	}
	if err := start.Err(); err != nil {
		return errors.Join(err, f.owner.DiscardUnregistered())
	}
	i := f.root.Identity()
	var trailer metadata.MD
	_, err := f.rpc.RegisterFrameOwner(f.credentials(start, true), &historyv1.RegisterFrameOwnerRequest{
		OwnerId: f.ownerID, InstallationId: i.Installation, BootId: i.Boot, RootDevice: i.Device, RootInode: i.Inode,
		OwnerDevice: f.owner.Device, OwnerInode: f.owner.Inode,
	}, grpc.Trailer(&trailer))
	if err != nil && start.Err() == nil {
		switch status.Code(err) {
		case codes.Unimplemented:
			return errors.Join(errors.New("guarded frame owner registration not supported"), f.owner.DiscardUnregistered())
		case codes.Unauthenticated, codes.PermissionDenied, codes.FailedPrecondition, codes.Unavailable:
			if marks := trailer.Get(frameguard.RegistrationOutcomeTrailer); len(marks) == 1 && marks[0] == frameguard.RegistrationNotAttempted {
				message := "guarded frame owner registration not attempted"
				if status.Code(err) == codes.Unauthenticated {
					message = "guarded frame owner registration authentication rejected"
				}
				return errors.Join(errors.New(message), f.owner.DiscardUnregistered())
			}
		}
	}
	f.owner.Preserve()
	if err != nil {
		return errors.New("guarded frame owner registration failed")
	}
	return nil
}

func (f *frameClient) credentials(ctx context.Context, owner bool) context.Context {
	if owner {
		return metadata.AppendToOutgoingContext(ctx, frameguard.ServiceHeader, f.cfg.Token, frameguard.OwnerHeader, f.capability)
	}
	return metadata.AppendToOutgoingContext(ctx, frameguard.ServiceHeader, f.cfg.Token)
}

func (f *frameClient) checkWitness() bool {
	proof, err := f.root.Probe(f.ownerID, f.root.Identity(), f.owner.Device, f.owner.Inode)
	if proof != nil {
		_ = proof.Close()
	}
	return err == nil && proof == nil
}

func (f *frameClient) ready(ctx context.Context) bool {
	f.mu.RLock()
	defer f.mu.RUnlock()
	if f.ctx.Err() != nil || ctx.Err() != nil || !f.checkWitness() {
		return false
	}
	probe, cancel := context.WithTimeout(ctx, frameRPCTimeout)
	defer cancel()
	_, err := f.rpc.CheckFrameOwner(f.credentials(probe, true), &historyv1.CheckFrameOwnerRequest{
		OwnerId: f.ownerID, OwnerDevice: f.owner.Device, OwnerInode: f.owner.Inode,
	})
	return err == nil && probe.Err() == nil && f.ctx.Err() == nil && f.checkWitness()
}

func (f *frameClient) Close() {
	f.stop()
	// A paused writer still holds the read side. Do not release our owner's
	// kernel witness until every such writer has definitively left handoff.
	f.mu.Lock()
	defer f.mu.Unlock()
	<-f.done
	_ = f.owner.Close()
	_ = f.root.Close()
}

func (f *frameClient) runClose() {
	defer close(f.done)
	for {
		select {
		case <-f.ctx.Done():
			return
		case lane := <-f.pending:
			ctx, cancel := context.WithTimeout(f.ctx, frameRPCTimeout)
			_, err := f.rpc.CloseMessageFrame(f.credentials(ctx, true), &historyv1.CloseMessageFrameRequest{Lane: lane})
			cancel()
			if err == nil {
				if lane.Generation < wsMaxMessageSeq {
					f.lanes <- &historyv1.FrameLane{OwnerId: lane.OwnerId, Slot: lane.Slot, Generation: lane.Generation + 1}
				}
			} else {
				// Neither reuse a generation nor release on timeout. Each lane
				// owns a single pending slot; this enqueue is bounded.
				f.pending <- lane
				select {
				case <-f.ctx.Done():
					return
				case <-time.After(100 * time.Millisecond):
				}
			}
		}
	}
}

func (f *frameClient) deliver(ctx context.Context, socket *socketSession, ref frameReference) error {
	f.mu.RLock()
	defer f.mu.RUnlock()
	if f.ctx.Err() != nil || ctx.Err() != nil || socket.wire == nil || !f.checkWitness() {
		return nil
	}
	var lane *historyv1.FrameLane
	select {
	case lane = <-f.lanes:
	default:
		return nil
	}
	// Close even if Acquire timed out: if that RPC arrives late, Close fences
	// this generation. Never transfer writer ownership to the RPC goroutine.
	defer func() { f.pending <- lane }()
	probe, cancel := context.WithTimeout(ctx, frameRPCTimeout)
	got, err := f.rpc.AcquireMessageFrame(f.credentials(probe, true), &historyv1.AcquireMessageFrameRequest{
		Lane: lane, Reference: &historyv1.GetMessageEventRequest{ChatId: ref.ChatID, Seq: ref.Seq, RequesterId: socket.userID},
	})
	probeErr := probe.Err()
	cancel()
	if err != nil || probeErr != nil {
		return nil
	}
	data, ok := frameEventJSON(got.GetProjection(), ref)
	if !ok {
		return nil
	}
	frame, ok := encodeTextFrame(data)
	if !ok {
		return nil
	}
	_, err = socket.wire.tryText(frame, func() bool {
		return ctx.Err() == nil && f.ctx.Err() == nil && time.Now().Before(socket.expiresAt)
	})
	return err
}

func frameEventName(k historyv1.MessageEventKind) string {
	switch k {
	case historyv1.MessageEventKind_MESSAGE_EVENT_KIND_NEW:
		return "message.new"
	case historyv1.MessageEventKind_MESSAGE_EVENT_KIND_EDITED:
		return "message.edited"
	case historyv1.MessageEventKind_MESSAGE_EVENT_KIND_HIDDEN:
		return "message.hidden"
	case historyv1.MessageEventKind_MESSAGE_EVENT_KIND_DELETED:
		return "message.deleted"
	default:
		return ""
	}
}

func validFrameEvent(e *historyv1.MessageEvent, ref frameReference) bool {
	kind := frameEventName(e.GetKind())
	if kind == "" || e.GetChatId() != ref.ChatID || e.GetSeq() != ref.Seq ||
		!frameguard.CanonicalUUID(e.GetMessageId()) || e.GetMessageSeq() < 1 || e.GetSeq() > wsMaxMessageSeq {
		return false
	}
	if kind == "message.new" {
		return e.GetSeq() == e.GetMessageSeq()
	}
	return e.GetSeq() > e.GetMessageSeq()
}

func frameEventJSON(projection *historyv1.GetMessageEventResponse, ref frameReference) ([]byte, bool) {
	e, created := projection.GetEvent(), projection.GetCreated()
	if !validFrameEvent(e, ref) {
		return nil, false
	}
	kind := frameEventName(e.Kind)
	var payload any
	if kind == "message.new" {
		if created == nil || !frameguard.CanonicalUUID(created.GetSenderId()) ||
			!validWSClientID(created.GetClientMsgId()) || created.GetCreatedAt() == nil ||
			created.GetCreatedAt().CheckValid() != nil || len(created.GetAttachments()) > messageattachments.MaxCount {
			return nil, false
		}
		ids := make([]string, 0, len(created.Attachments))
		seen := make(map[string]bool)
		for _, file := range created.Attachments {
			id := file.GetId()
			if seen[id] || !frameguard.CanonicalUUID(id) {
				return nil, false
			}
			seen[id] = true
			ids = append(ids, id)
		}
		attachments, ok := savedWSAttachments(ids, created.Attachments)
		if !ok || (!validWSBody(created.Body) && (created.Body != "" || len(attachments) == 0)) {
			return nil, false
		}
		payload = wsNewPayload{
			wsAckPayload: wsAckPayload{ChatID: e.ChatId, ClientMsgID: created.ClientMsgId, MessageID: e.MessageId, Seq: e.Seq,
				CreatedAt: created.CreatedAt.AsTime().UTC()},
			SenderID: created.SenderId, Body: created.Body, Attachments: attachments, HasReply: created.HasReply,
		}
	} else {
		if created != nil {
			return nil, false
		}
		payload = wsMutationPayload{frameReference: ref, MessageID: e.MessageId, MessageSeq: e.MessageSeq}
	}
	data, err := json.Marshal(newWSEnvelope(kind, newWSEventID(), payload))
	return data, err == nil && len(data) <= wsMaxMessageBytes
}

func parseFrameNotice(raw []byte) (frameReference, bool) {
	event, duplicate := decodeWSObject(raw)
	if duplicate || len(event) != 4 || wsString(event["type"]) != frameNoticeType ||
		!validWSUUID(wsString(event["id"])) || !validWSTime(wsString(event["ts"])) {
		return frameReference{}, false
	}
	body, duplicate := decodeWSObject(event["payload"])
	if duplicate || len(body) != 2 || !validRedisSequence(body["seq"], 1) ||
		!frameguard.CanonicalUUID(wsString(body["chat_id"])) {
		return frameReference{}, false
	}
	var ref frameReference
	err := json.Unmarshal(event["payload"], &ref)
	return ref, err == nil
}

func (ws *wsEndpoint) publishFrameNotice(ctx context.Context, actor, chat string, seq int64, private bool) error {
	data, err := json.Marshal(newWSEnvelope(frameNoticeType, newWSEventID(), frameReference{chat, seq}))
	if err != nil {
		return err
	}
	if private {
		// Choose the issuer's user channel before doing any chat fanout.
		ctx, cancel := context.WithTimeout(ctx, ws.historyTimeout)
		defer cancel()
		return ws.broker.Publish(ctx, []string{actor}, data)
	}
	return ws.broadcastChat(ctx, jwtauth.Identity{UserID: actor}, chat, data)
}

func isWSMutationType(kind string) bool {
	return kind == wsMutationEdit || kind == wsMutationHide || kind == wsMutationDelete
}

func (ws *wsEndpoint) handleWSMutation(ctx context.Context, socket *socketSession, cmd wsCommand) {
	if ws.frames == nil {
		ws.replyWSError(socket, cmd, "unsupported_type")
		return
	}
	in := &historyv1.MutateMessageRequest{ChatId: cmd.chatID, ActorId: socket.userID, MessageId: cmd.messageID, CommandId: cmd.commandID}
	want := ""
	switch cmd.kind {
	case wsMutationEdit:
		in.Action = &historyv1.MutateMessageRequest_EditBody{EditBody: cmd.body}
		want = "message.edited"
	case wsMutationHide:
		in.Action = &historyv1.MutateMessageRequest_Hide{Hide: &emptypb.Empty{}}
		want = "message.hidden"
	case wsMutationDelete:
		in.Action = &historyv1.MutateMessageRequest_DeleteForAll{DeleteForAll: &emptypb.Empty{}}
		want = "message.deleted"
	}
	rpc, cancel := context.WithTimeout(ctx, ws.historyTimeout)
	got, err := ws.frames.rpc.MutateMessage(ws.frames.credentials(rpc, false), in)
	cancel()
	if err != nil {
		if ctx.Err() == nil {
			ws.replyWSError(socket, cmd, mutationWSErrorCode(status.Code(err)))
		}
		return
	}
	e := got.GetEvent()
	ref := frameReference{ChatID: cmd.chatID, Seq: e.GetSeq()}
	if e.GetMessageId() != cmd.messageID || !validFrameEvent(e, ref) || frameEventName(e.GetKind()) != want {
		if ctx.Err() == nil {
			ws.replyWSError(socket, cmd, "internal_error")
		}
		return
	}
	if ctx.Err() == nil {
		ws.replyWSEvent(socket, newWSEnvelope(wsMutationAck, cmd.id, wsMutationAckPayload{
			wsMutationPayload: wsMutationPayload{frameReference: ref, MessageID: e.MessageId, MessageSeq: e.MessageSeq},
			CommandID:         cmd.commandID, Type: want,
		}))
	}
	if !got.Duplicate {
		if err := ws.publishFrameNotice(ws.fanoutCtx, socket.userID, cmd.chatID, e.Seq, want == "message.hidden"); err != nil && ws.fanoutCtx.Err() == nil {
			ws.logger.Warn("saved mutation fanout failed")
		}
	}
}

func mutationWSErrorCode(code codes.Code) string {
	switch code {
	case codes.InvalidArgument:
		return "invalid_payload"
	case codes.PermissionDenied, codes.NotFound:
		return "forbidden"
	case codes.AlreadyExists:
		return "idempotency_conflict"
	case codes.Unimplemented:
		return "unsupported_type"
	case codes.OutOfRange:
		return "invalid_seq"
	case codes.Unavailable, codes.DeadlineExceeded, codes.Canceled:
		return "temporarily_unavailable"
	default:
		return "internal_error"
	}
}

func parseWSMutation(cmd wsCommand, p map[string]json.RawMessage) (wsCommand, string) {
	cmd.chatID = strings.ToLower(wsString(p["chat_id"]))
	cmd.messageID = strings.ToLower(wsString(p["message_id"]))
	cmd.commandID = strings.ToLower(wsString(p["command_id"]))
	if !validWSUUID(cmd.chatID) || !validWSUUID(cmd.messageID) || !validWSClientID(cmd.commandID) {
		return cmd, "invalid_payload"
	}
	if cmd.kind == wsMutationEdit {
		var body *string
		if len(p) != 4 || json.Unmarshal(p["body"], &body) != nil || body == nil ||
			!validWSBodyEscapes(p["body"]) || (*body != "" && !validWSBody(*body)) {
			return cmd, "invalid_payload"
		}
		cmd.body = *body
	} else if len(p) != 3 {
		return cmd, "invalid_payload"
	}
	return cmd, ""
}

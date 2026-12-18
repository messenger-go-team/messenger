package main

import (
	"context"
	"errors"

	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/timestamppb"
)

type messageSaver interface {
	Save(context.Context, messages.Input) (messages.Saved, error)
}

func (s *historyGRPC) SaveMessageWithAttachments(ctx context.Context, r *historyv1.SaveMessageWithAttachmentsRequest) (*historyv1.SaveMessageWithAttachmentsResponse, error) {
	message := r.GetMessage()
	if len(message.GetAttachmentIds()) == 0 {
		return nil, status.Error(codes.InvalidArgument, "attachments required")
	}
	saved, err := s.SaveMessage(ctx, message)
	if err != nil {
		return nil, err
	}
	return &historyv1.SaveMessageWithAttachmentsResponse{Saved: saved}, nil
}

func (s *historyGRPC) SaveReply(ctx context.Context, r *historyv1.SaveReplyRequest) (*historyv1.SaveReplyResponse, error) {
	if !chats.ValidRPCID(r.GetReplyToMessageId()) {
		return nil, status.Error(codes.InvalidArgument, "invalid reply target")
	}
	saved, err := s.saveMessage(ctx, r.GetMessage(), r.GetReplyToMessageId())
	if err != nil {
		return nil, err
	}
	return &historyv1.SaveReplyResponse{Saved: saved}, nil
}

func (s *historyGRPC) SaveMessage(ctx context.Context, r *historyv1.SaveMessageRequest) (*historyv1.SaveMessageResponse, error) {
	return s.saveMessage(ctx, r, "")
}

func (s *historyGRPC) saveMessage(ctx context.Context, r *historyv1.SaveMessageRequest, replyTarget string) (*historyv1.SaveMessageResponse, error) {
	if r == nil {
		return nil, status.Error(codes.InvalidArgument, "invalid message")
	}
	in := messages.Input{ChatID: r.ChatId, SenderID: r.SenderId, ClientID: r.ClientMsgId, Body: r.Body, AttachmentIDs: r.AttachmentIds, ReplyToMessageID: replyTarget}
	if err := messages.Validate(in); err != nil {
		return nil, status.Error(codes.InvalidArgument, "invalid message")
	}
	if s.messages == nil {
		return nil, status.Error(codes.Unavailable, "message storage unavailable")
	}
	saved, err := s.messages.Save(ctx, in)
	if err != nil {
		// Cancellation takes precedence over a storage diagnostic.
		if ctx.Err() != nil {
			return nil, status.FromContextError(ctx.Err()).Err()
		}
		switch {
		case errors.Is(err, messages.ErrInvalid):
			return nil, status.Error(codes.InvalidArgument, "invalid message")
		case errors.Is(err, messages.ErrAttachmentUnavailable):
			return nil, status.Error(codes.FailedPrecondition, "attachment unavailable")
		case errors.Is(err, messages.ErrReplyUnavailable) && replyTarget != "":
			return nil, status.Error(codes.NotFound, "reply original unavailable")
		case errors.Is(err, messages.ErrChatNotFound):
			if replyTarget != "" {
				return nil, status.Error(codes.PermissionDenied, "chat membership required")
			}
			return nil, status.Error(codes.NotFound, "chat not found")
		case errors.Is(err, messages.ErrNotMember):
			return nil, status.Error(codes.PermissionDenied, "chat membership required")
		case errors.Is(err, messages.ErrConflict):
			return nil, status.Error(codes.AlreadyExists, "idempotency conflict")
		case errors.Is(err, messages.ErrSeqExhausted):
			return nil, status.Error(codes.OutOfRange, "chat sequence exhausted")
		default:
			return nil, rpcError(ctx, err)
		}
	}
	timestamp := timestamppb.New(saved.CreatedAt)
	if !chats.ValidRPCID(saved.ID) || saved.Seq < 1 || saved.Seq > messages.MaxSeq || timestamp.CheckValid() != nil {
		return nil, status.Error(codes.DataLoss, "invalid stored message metadata")
	}
	out := &historyv1.SaveMessageResponse{MessageId: saved.ID, Seq: saved.Seq, CreatedAt: timestamp, Duplicate: saved.Duplicate}
	for _, attachment := range saved.Attachments {
		out.Attachments = append(out.Attachments, &historyv1.Attachment{
			Id: attachment.ID, FileName: attachment.FileName, MediaType: attachment.MediaType, SizeBytes: attachment.SizeBytes, HasThumbnail: attachment.HasThumbnail,
		})
	}
	return out, nil
}

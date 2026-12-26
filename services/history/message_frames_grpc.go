package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"errors"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/internal/frameguard"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

type messageEventsGRPC struct {
	historyv1.UnimplementedMessageEventServiceServer
	root  *frameguard.Root
	store postgres.FrameStore
	token string
	edits *postgres.Repository
}

func (s *messageEventsGRPC) ready(ctx context.Context) error {
	if err := s.root.Check(); err != nil {
		return err
	}
	return s.store.Ready(ctx)
}

func oneFrameCredential(ctx context.Context, key string) string {
	md, _ := metadata.FromIncomingContext(ctx)
	values := md.Get(key)
	if len(values) != 1 {
		return ""
	}
	return values[0]
}

func (s *messageEventsGRPC) authenticate(ctx context.Context) error {
	if s.root == nil {
		return status.Error(codes.Unimplemented, "guarded message transport unavailable")
	}
	token := oneFrameCredential(ctx, frameguard.ServiceHeader)
	if subtle.ConstantTimeCompare([]byte(token), []byte(s.token)) != 1 {
		return status.Error(codes.Unauthenticated, "internal service authentication required")
	}
	return nil
}

func ownerHash(ctx context.Context) ([]byte, error) {
	capability := oneFrameCredential(ctx, frameguard.OwnerHeader)
	if !frameguard.ValidServiceToken(capability) {
		return nil, status.Error(codes.PermissionDenied, "frame owner authentication required")
	}
	hash := sha256.Sum256([]byte(capability))
	return hash[:], nil
}

func validFrameLane(lane *historyv1.FrameLane) bool {
	return frameguard.CanonicalUUID(lane.GetOwnerId()) && lane.GetSlot() >= 1 && lane.GetSlot() <= 32 && lane.GetGeneration() >= 1
}

func validFrameReference(r *historyv1.GetMessageEventRequest) bool {
	return frameguard.CanonicalUUID(r.GetChatId()) && frameguard.CanonicalUUID(r.GetRequesterId()) &&
		r.GetSeq() >= 1 && r.GetSeq() <= 9007199254740991
}

func frameLookupError(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return status.FromContextError(ctx.Err()).Err()
	}
	if errors.Is(err, sql.ErrNoRows) {
		return status.Error(codes.NotFound, "message event not available")
	}
	return status.Error(codes.Unavailable, "message frame authority unavailable")
}

func (s *messageEventsGRPC) MutateMessage(ctx context.Context, r *historyv1.MutateMessageRequest) (*historyv1.MutateMessageResponse, error) {
	if err := s.authenticate(ctx); err != nil {
		return nil, err
	}
	edit, supported := r.GetAction().(*historyv1.MutateMessageRequest_EditBody)
	if !supported || edit == nil || s.edits == nil {
		// #310 and #311 own the other state transitions in History.
		return nil, status.Error(codes.Unimplemented, "message mutation writes not enabled")
	}
	if err := messages.ValidateEdit(r.GetChatId(), r.GetMessageId(), r.GetActorId(), r.GetCommandId(), edit.EditBody); err != nil {
		return nil, mutationEditError(ctx, err)
	}
	if err := s.root.Check(); err != nil {
		return nil, mutationEditError(ctx, err)
	}
	seq, position, duplicate, err := s.edits.EditMessage(ctx, r.GetChatId(), r.GetMessageId(), r.GetActorId(), r.GetCommandId(), edit.EditBody)
	if err != nil {
		return nil, mutationEditError(ctx, err)
	}
	return &historyv1.MutateMessageResponse{Event: &historyv1.MessageEvent{
		ChatId: r.GetChatId(), MessageId: r.GetMessageId(), Seq: seq, MessageSeq: position,
		Kind: historyv1.MessageEventKind_MESSAGE_EVENT_KIND_EDITED,
	}, Duplicate: duplicate}, nil
}

func mutationEditError(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return status.FromContextError(ctx.Err()).Err()
	}
	var pg *pgconn.PgError
	var state string
	if errors.As(err, &pg) {
		state = pg.Code
	}
	switch {
	case errors.Is(err, messages.ErrInvalid) || state == "22023":
		return status.Error(codes.InvalidArgument, "invalid message edit")
	case state == "P0274":
		return status.Error(codes.PermissionDenied, "message edit forbidden")
	case errors.Is(err, postgres.ErrEditDisabled) || state == "P0276":
		return status.Error(codes.Unimplemented, "message edit disabled")
	case state == "P0266":
		return status.Error(codes.AlreadyExists, "message mutation command conflict")
	case state == "22003":
		return status.Error(codes.OutOfRange, "message sequence exhausted")
	default:
		// Includes an unknown commit outcome. The caller must retry the
		// exact same command without guessing whether it committed.
		return status.Error(codes.Unavailable, "message edit not confirmed")
	}
}

func ownerRegistrationNotAttempted(ctx context.Context, err error) (*historyv1.RegisterFrameOwnerResponse, error) {
	// If delivery fails, Chat gets no proof and keeps the original inode.
	_ = grpc.SetTrailer(ctx, metadata.Pairs(frameguard.RegistrationOutcomeTrailer, frameguard.RegistrationNotAttempted))
	return nil, err
}

func (s *messageEventsGRPC) RegisterFrameOwner(ctx context.Context, r *historyv1.RegisterFrameOwnerRequest) (*historyv1.RegisterFrameOwnerResponse, error) {
	if err := s.authenticate(ctx); err != nil {
		return ownerRegistrationNotAttempted(ctx, err)
	}
	hash, err := ownerHash(ctx)
	if err != nil {
		return ownerRegistrationNotAttempted(ctx, err)
	}
	o := postgres.FrameOwner{ID: r.GetOwnerId(), Identity: frameguard.Identity{Installation: r.GetInstallationId(), Boot: r.GetBootId(),
		Device: r.GetRootDevice(), Inode: r.GetRootInode()}, OwnerDevice: r.GetOwnerDevice(), OwnerInode: r.GetOwnerInode()}
	proof, err := s.root.Probe(o.ID, o.Identity, o.OwnerDevice, o.OwnerInode)
	if proof != nil {
		_ = proof.Close()
		return ownerRegistrationNotAttempted(ctx, status.Error(codes.FailedPrecondition, "frame owner lock is not held"))
	}
	if err != nil {
		return ownerRegistrationNotAttempted(ctx, status.Error(codes.FailedPrecondition, "frame owner cannot be verified"))
	}
	ok, err := s.store.Register(ctx, o, hash)
	if errors.Is(err, postgres.ErrFrameRegistrationNotAttempted) {
		return ownerRegistrationNotAttempted(ctx, status.Error(codes.Unavailable, "frame owner registration not attempted"))
	}
	if err != nil || !ok {
		return nil, status.Error(codes.Unavailable, "frame owner registration refused")
	}
	return &historyv1.RegisterFrameOwnerResponse{}, nil
}

func (s *messageEventsGRPC) CheckFrameOwner(ctx context.Context, r *historyv1.CheckFrameOwnerRequest) (*historyv1.CheckFrameOwnerResponse, error) {
	if err := s.authenticate(ctx); err != nil {
		return nil, err
	}
	hash, err := ownerHash(ctx)
	if err != nil {
		return nil, err
	}
	o := postgres.FrameOwner{ID: r.GetOwnerId(), Identity: s.root.Identity(), OwnerDevice: r.GetOwnerDevice(), OwnerInode: r.GetOwnerInode()}
	proof, err := s.root.Probe(o.ID, o.Identity, o.OwnerDevice, o.OwnerInode)
	if proof != nil {
		_ = proof.Close()
	}
	if proof != nil || err != nil {
		return nil, status.Error(codes.Unavailable, "frame owner witness unavailable")
	}
	if err := s.store.CheckOwner(ctx, o, hash); err != nil {
		return nil, frameLookupError(ctx, err)
	}
	return &historyv1.CheckFrameOwnerResponse{}, nil
}

func (s *messageEventsGRPC) GetMessageEvent(ctx context.Context, r *historyv1.GetMessageEventRequest) (*historyv1.GetMessageEventResponse, error) {
	if err := s.authenticate(ctx); err != nil {
		return nil, err
	}
	if !validFrameReference(r) {
		return nil, status.Error(codes.InvalidArgument, "invalid message event reference")
	}
	out, err := s.store.Get(ctx, r)
	if err != nil {
		return nil, frameLookupError(ctx, err)
	}
	return out, nil
}

func (s *messageEventsGRPC) AcquireMessageFrame(ctx context.Context, r *historyv1.AcquireMessageFrameRequest) (*historyv1.AcquireMessageFrameResponse, error) {
	if err := s.authenticate(ctx); err != nil {
		return nil, err
	}
	if !validFrameReference(r.GetReference()) || !validFrameLane(r.GetLane()) {
		return nil, status.Error(codes.InvalidArgument, "invalid frame admission request")
	}
	hash, err := ownerHash(ctx)
	if err != nil {
		return nil, err
	}
	if err := s.root.Check(); err != nil {
		return nil, frameLookupError(ctx, err)
	}
	out, err := s.store.Acquire(ctx, r, s.root.Identity(), hash)
	if err != nil {
		return nil, frameLookupError(ctx, err)
	}
	return &historyv1.AcquireMessageFrameResponse{Projection: out}, nil
}

func (s *messageEventsGRPC) CloseMessageFrame(ctx context.Context, r *historyv1.CloseMessageFrameRequest) (*historyv1.CloseMessageFrameResponse, error) {
	if err := s.authenticate(ctx); err != nil {
		return nil, err
	}
	if !validFrameLane(r.GetLane()) {
		return nil, status.Error(codes.InvalidArgument, "invalid frame close request")
	}
	hash, err := ownerHash(ctx)
	if err != nil {
		return nil, err
	}
	ok, err := s.store.Close(ctx, r.GetLane(), hash)
	if err != nil || !ok {
		return nil, status.Error(codes.Unavailable, "frame close not confirmed")
	}
	return &historyv1.CloseMessageFrameResponse{}, nil
}

func (s *messageEventsGRPC) reap(ctx context.Context, logger *slog.Logger) {
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	var after string
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			query, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
			owners, err := s.store.Owners(query, after)
			cancel()
			if err != nil {
				continue
			}
			if len(owners) == 0 {
				after = ""
				continue
			}
			for _, owner := range owners {
				after = owner.ID
				proof, err := s.root.Probe(owner.ID, owner.Identity, owner.OwnerDevice, owner.OwnerInode)
				if err != nil || proof == nil {
					continue
				}
				// Keep the kernel witness held through durable retirement.
				retiring, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
				err = s.store.Retire(retiring, owner)
				cancel()
				_ = proof.Close()
				if err != nil && ctx.Err() == nil {
					logger.Warn("message frame owner retirement not confirmed")
				}
			}
		}
	}
}

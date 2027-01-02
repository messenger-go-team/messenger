package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	historyv1 "github.com/messenger-go-team/messenger/api/gen/history/v1"
	"github.com/messenger-go-team/messenger/internal/frameguard"
	"github.com/messenger-go-team/messenger/internal/metrics"
	"github.com/messenger-go-team/messenger/services/history/internal/attachments"
	"github.com/messenger-go-team/messenger/services/history/internal/authclient"
	"github.com/messenger-go-team/messenger/services/history/internal/chats"
	"github.com/messenger-go-team/messenger/services/history/internal/groups"
	"github.com/messenger-go-team/messenger/services/history/internal/later"
	"github.com/messenger-go-team/messenger/services/history/internal/messages"
	"github.com/messenger-go-team/messenger/services/history/internal/postgres"
	"github.com/messenger-go-team/messenger/services/history/internal/push"
	"github.com/messenger-go-team/messenger/services/history/internal/reading"
	"google.golang.org/grpc"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
)

func run(ctx context.Context, c config, logger *slog.Logger) error {
	dbcfg, err := pgx.ParseConfig(c.DatabaseURL)
	if err != nil {
		return errors.New("invalid HISTORY_DATABASE_URL")
	}
	db := stdlib.OpenDB(*dbcfg)
	defer func() { _ = db.Close() }()
	db.SetMaxOpenConns(16)
	db.SetMaxIdleConns(4)
	db.SetConnMaxLifetime(30 * time.Minute)

	// Presence is best effort. Its queries cannot use all regular History connections.
	presenceDB := stdlib.OpenDB(*dbcfg)
	defer func() { _ = presenceDB.Close() }()
	presenceDB.SetMaxOpenConns(4)
	presenceDB.SetMaxIdleConns(2)
	presenceDB.SetConnMaxLifetime(30 * time.Minute)
	startup, cancel := context.WithTimeout(ctx, 5*time.Second)
	err = db.PingContext(startup)
	if err == nil && !c.MessageFrames.Enabled() {
		err = postgres.RequireLegacyFrameMode(startup, db)
		if err != nil {
			cancel()
			return errors.New("cannot confirm legacy message transport mode")
		}
	}
	cancel()
	if err != nil {
		return errors.New("connect to history database failed")
	}
	var attachmentStorage *attachments.Store
	if c.AttachmentDir != "" {
		// Prepare once so a fresh local directory can become ready without
		// requiring an upload to hit an endpoint behind the readiness gate.
		if err := os.MkdirAll(c.AttachmentDir, 0700); err != nil {
			logger.Warn("attachment directory could not be prepared", "error", err)
		}
		store, closeStore := newAttachmentStore(c, dbcfg)
		attachmentStorage = store
		defer closeStore()
		cleanupCtx, stopCleanup := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() { defer close(done); reapAttachments(cleanupCtx, store, logger) }()
		defer func() { stopCleanup(); <-done }()
	}
	repo := &postgres.Repository{
		WebPush:                   c.WebPush.PublicKey != "",
		CheckEditedSendReplay:     true,
		DB:                        db,
		MaxFilesPerMessage:        c.AttachmentLimits.MaxFilesPerMessage,
		MaxMessageAttachmentBytes: c.AttachmentLimits.MaxMessageBytes,
	}
	savedRepo := &postgres.LaterRepository{DB: db}
	authClient := authclient.New(c.AuthURL, c.InternalToken)
	service := &chats.Service{Repo: repo, Users: authClient}
	pushes := &push.Service{DB: db, Sessions: authClient, Sender: push.NewProvider(c.WebPush)}
	httpListener, err := (&net.ListenConfig{}).Listen(ctx, "tcp", c.HTTPAddr)
	if err != nil {
		return fmt.Errorf("listen HTTP: %w", err)
	}
	defer func() { _ = httpListener.Close() }()
	grpcListener, err := (&net.ListenConfig{}).Listen(ctx, "tcp", c.GRPCAddr)
	if err != nil {
		return fmt.Errorf("listen gRPC: %w", err)
	}
	defer func() { _ = grpcListener.Close() }()
	var ready atomic.Bool
	// Saving a message needs attachment metadata in PostgreSQL. Readiness
	// of the upload and download storage is checked separately by HTTP.
	checkRPCReady := historyReadiness(repo, savedRepo, nil)
	baseHTTPReady := historyReadiness(repo, savedRepo, attachmentStorage)
	checkHTTPReady := func(ctx context.Context) error {
		if err := baseHTTPReady(ctx); err != nil {
			return err
		}
		return repo.GroupLinksReady(ctx)
	}
	rpcMetrics := metrics.NewRequests("history", "grpc")
	collectors := append(rpcMetrics.Collectors(),
		metrics.NewDBPoolCollector("history", db),
		metrics.NewDBPoolCollector("history_presence", presenceDB),
	)
	var frameService *messageEventsGRPC
	if c.MessageFrames.Enabled() {
		root, err := frameguard.Open(c.MessageFrames.Directory, c.MessageFrames.Installation)
		if err != nil {
			return err
		}
		defer func() { _ = root.Close() }()
		admissionDB, terminalDB := stdlib.OpenDB(*dbcfg), stdlib.OpenDB(*dbcfg)
		defer func() { _ = admissionDB.Close(); _ = terminalDB.Close() }()
		admissionDB.SetMaxOpenConns(4)
		terminalDB.SetMaxOpenConns(2)
		// Priority waiters pin a physical connection. Do not take slots
		// away from normal reads or from admission Close/Retire.
		priorityDB := stdlib.OpenDB(*dbcfg)
		defer func() { _ = priorityDB.Close() }()
		priorityDB.SetMaxOpenConns(2)
		repo.FramePriority = postgres.NewFramePriority(priorityDB)
		store := postgres.FrameStore{Admission: admissionDB, Terminal: terminalDB}
		frameService = &messageEventsGRPC{root: root, store: store, token: c.MessageFrames.Token, edits: repo}
		probe := frameService.ready
		startup, cancel := context.WithTimeout(ctx, 3*time.Second)
		err = probe(startup)
		cancel()
		if err != nil {
			return errors.New("guarded message frame store unavailable")
		}
		oldRPC, oldHTTP := checkRPCReady, checkHTTPReady
		checkRPCReady = func(ctx context.Context) error {
			if err := oldRPC(ctx); err != nil {
				return err
			}
			return probe(ctx)
		}
		checkHTTPReady = func(ctx context.Context) error {
			if err := oldHTTP(ctx); err != nil {
				return err
			}
			return probe(ctx)
		}
		ctx, stop := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() { defer close(done); frameService.reap(ctx, logger) }()
		defer func() { stop(); <-done }()
	}
	if attachmentStorage != nil {
		collectors = append(collectors,
			metrics.NewDBPoolCollector("history_attachment_metadata", attachmentStorage.DB),
			metrics.NewDBPoolCollector("history_attachment_upload", attachmentStorage.UploadDB),
		)
	}
	routes := chatRoutes(service, c.JWTVerifier, &reading.Service{Repo: repo, Users: service.Users}, &later.Service{Repo: savedRepo})
	groupRoutes(routes, groups.Service{Repo: repo}, c.JWTVerifier)
	groupLinkRoutes(routes, repo, c.JWTVerifier)
	groupReadRoutes(routes, repo, c.JWTVerifier)
	groupMembershipRoutes(routes, groups.MembershipService{
		Repo: repo, Users: authClient, Resolve: authClient.ResolveUsername,
	}, c.JWTVerifier)
	pushRoutes(routes.handle, pushes, c.JWTVerifier, c.WebPush.PublicKey)
	if repo.WebPush {
		check, stop := context.WithTimeout(ctx, 3*time.Second)
		err = push.CheckReady(check, db)
		stop()
		if err != nil {
			return err
		}
		worker, stopWorker := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() { defer close(done); pushes.Run(worker, logger) }()
		defer func() { stopWorker(); <-done }()
	}
	if attachmentStorage != nil {
		attachmentRoutes(routes.handle, attachmentStorage, c.AttachmentLimits, c.JWTVerifier)
	}
	web := newHistoryHTTPServer(newServiceHandlerWithReadiness(&ready, logger, routes, checkHTTPReady, collectors...), logger)
	rpc := grpc.NewServer(
		grpc.ChainUnaryInterceptor(rpcMetrics.UnaryServerInterceptor(historyv1.HistoryService_ServiceDesc), rpcLogging(logger)),
		grpc.MaxRecvMsgSize(1<<20),
	)
	presenceRepo := &postgres.Repository{DB: presenceDB}
	historyv1.RegisterHistoryServiceServer(rpc, &historyGRPC{repo: repo, presence: presenceRepo, messages: messages.New(repo), receipts: repo})
	reaperCtx, stopReaper := context.WithCancel(ctx)
	reaperDone := make(chan struct{})
	go func() {
		defer close(reaperDone)
		reapPresenceGrants(reaperCtx, presenceRepo)
	}()
	defer func() {
		stopReaper()
		<-reaperDone
	}()
	if frameService != nil {
		historyv1.RegisterMessageEventServiceServer(rpc, frameService)
	}
	healthpb.RegisterHealthServer(rpc, &historyHealth{ready: &ready, check: checkRPCReady, guarded: frameService != nil})
	return serveHistory(ctx, web, rpc, httpListener, grpcListener, &ready, c.ShutdownTimeout, logger)
}

// Uploads pin a PostgreSQL session for their advisory lock. Keep those slots
// separate from short attachment queries and cleanup, as well as History RPCs.
func newAttachmentStore(c config, dbcfg *pgx.ConnConfig) (*attachments.Store, func()) {
	metadataDB := stdlib.OpenDB(*dbcfg)
	metadataDB.SetMaxOpenConns(2)
	metadataDB.SetMaxIdleConns(2)
	uploadDB := stdlib.OpenDB(*dbcfg)
	uploadDB.SetMaxOpenConns(4)
	uploadDB.SetMaxIdleConns(2)
	store := &attachments.Store{
		DB: metadataDB, UploadDB: uploadDB, Dir: c.AttachmentDir,
		Quota: c.AttachmentQuota, MinFree: c.AttachmentMinFree,
	}
	return store, func() {
		_ = store.Close()
		_ = uploadDB.Close()
		_ = metadataDB.Close()
	}
}

func newHistoryHTTPServer(handler http.Handler, logger *slog.Logger) *http.Server {
	return &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    1 << 20,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelError),
	}
}

func serveHistory(ctx context.Context, web *http.Server, rpc *grpc.Server, httpListener, grpcListener net.Listener, ready *atomic.Bool, timeout time.Duration, logger *slog.Logger) error {
	results := make(chan error, 2)
	go func() {
		err := web.Serve(httpListener)
		if errors.Is(err, http.ErrServerClosed) {
			err = nil
		}
		results <- err
	}()
	connections := &grpcConnections{Listener: grpcListener, conns: make(map[*grpcConnection]struct{})}
	go func() { results <- rpc.Serve(connections) }()
	ready.Store(true)
	logger.Info("servers listening", "http_addr", httpListener.Addr().String(), "grpc_addr", grpcListener.Addr().String())
	var first error
	received := 0
	select {
	case <-ctx.Done():
	case first = <-results:
		received = 1
		if first == nil {
			first = errors.New("server stopped unexpectedly")
		}
	}
	ready.Store(false)
	shutdown, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	done := make(chan struct{})
	go func() { rpc.GracefulStop(); close(done) }()
	if err := web.Shutdown(shutdown); err != nil {
		_ = web.Close()
		first = errors.Join(first, errors.New("HTTP shutdown deadline exceeded"))
	}
	force := func() error {
		connections.forceClose()
		_ = web.Close()
		// Stop itself can wait behind GracefulStop. Completion of either
		// gRPC stop or Serve is not a prerequisite for returning a timeout.
		go rpc.Stop()
		logger.Error("shutdown deadline exceeded; transports closed")
		return errors.Join(first, errors.New("gRPC shutdown deadline exceeded"))
	}
	select {
	case <-done:
	case <-shutdown.Done():
		return force()
	}
	for received < 2 {
		select {
		case err := <-results:
			first = errors.Join(first, err)
			received++
		case <-shutdown.Done():
			return force()
		}
	}
	logger.Info("servers stopped")
	return first
}

// Readiness checks the schema and grants used by History's active endpoints.
// Keep the checks on the same runtime role rather than a migration-owner DSN.
func historyReadiness(repo *postgres.Repository, saved *postgres.LaterRepository, storage *attachments.Store) func(context.Context) error {
	return func(ctx context.Context) error {
		if err := repo.Ready(ctx); err != nil {
			return err
		}
		if err := repo.MessageEditsReady(ctx); err != nil {
			return err
		}
		if err := repo.ReceiptsReady(ctx); err != nil {
			return err
		}
		if err := saved.Ready(ctx); err != nil {
			return err
		}
		// With Push enabled, regular message creation also depends on the
		// outbox. Both HTTP and gRPC must notice lost schema or role access.
		if repo.WebPush {
			if err := push.CheckReady(ctx, repo.DB); err != nil {
				return err
			}
		}
		if storage != nil {
			return storage.Ready(ctx)
		}
		return nil
	}
}

// reapAttachments bounds work per pass and does not occupy History's RPC pool.
func reapAttachments(ctx context.Context, store *attachments.Store, logger *slog.Logger) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		cleanupCtx, stopCleanup := context.WithTimeout(ctx, 5*time.Second)
		for page := 0; page < 100; page++ {
			_, more, err := store.CleanupBatch(cleanupCtx)
			if err != nil && ctx.Err() == nil {
				logger.Warn("attachment cleanup failed")
			}
			if cleanupCtx.Err() != nil || !more {
				break
			}
		}
		stopCleanup()

		// Directory traversal has one budget for the entire pass, independently of
		// a damaged database candidate. The cursor continues on the next pass.
		scanCtx, stop := context.WithTimeout(ctx, 5*time.Second)
		for page := 0; page < 50; page++ {
			_, more, err := store.SweepOrphans(scanCtx)
			if err != nil {
				if ctx.Err() == nil {
					logger.Warn("attachment orphan scan failed")
				}
				break
			}
			if !more {
				break
			}
		}
		stop()

		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

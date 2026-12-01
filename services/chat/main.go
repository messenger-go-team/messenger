package main

import (
	"context"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	if len(os.Args) == 2 && os.Args[1] == "healthcheck" {
		os.Exit(healthcheck())
	}
	os.Exit(mainCode())
}

// Rootless staging uses a scratch image. Probe the running process with no shell
// or sidecar, using the staging listener and the application's own readiness.
func healthcheck() int {
	client := http.Client{
		Timeout: 2 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	response, err := client.Get("http://127.0.0.1:8080/readyz")
	if err != nil {
		return 1
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}

func mainCode() int {
	cfg, err := loadConfig(os.LookupEnv)
	if err != nil {
		newLogger(os.Stderr, "chat", slog.LevelInfo).Error("invalid configuration", "error", err)
		return 1
	}
	logger := newLogger(os.Stdout, cfg.ServiceName, cfg.LogLevel)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := run(ctx, cfg, logger); err != nil {
		logger.Error("service stopped with error", "error", err)
		return 1
	}
	return 0
}

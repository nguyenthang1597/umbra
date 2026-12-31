package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"github.com/moby/moby/client"

	"umbra/agent/internal/config"
	"umbra/agent/internal/runner"
)

var version = "0.1.0-dev"

func main() {
	var (
		configPath  string
		once        bool
		showVersion bool
	)
	flag.StringVar(&configPath, "config", "", "Path to config.toml")
	flag.BoolVar(&once, "once", false, "Claim and execute at most one job, then exit")
	flag.BoolVar(&showVersion, "version", false, "Print agent version and exit")
	flag.Parse()

	if showVersion {
		fmt.Println(version)
		return
	}

	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	}))

	cfg, err := config.Load(configPath, os.Getenv, once)
	if err != nil {
		logger.Error("invalid configuration", "err", err)
		os.Exit(2)
	}

	dockerOpts := []client.Opt{client.FromEnv}
	if cfg.DockerHost != "" {
		dockerOpts = append(dockerOpts, client.WithHost(cfg.DockerHost))
	}
	dockerClient, err := client.New(dockerOpts...)
	if err != nil {
		logger.Error("failed to initialize container runtime client", "err", err)
		os.Exit(1)
	}
	defer dockerClient.Close()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	agent := &runner.Agent{
		Config:  cfg,
		Version: version,
		Docker:  dockerClient,
		Logger:  logger,
	}
	if err := agent.Run(ctx); err != nil {
		logger.Error("agent exited with error", "err", err)
		os.Exit(1)
	}
}

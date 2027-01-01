package runner

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"connectrpc.com/connect"
	"github.com/moby/moby/client"

	"umbra/agent/internal/config"
	"umbra/agent/internal/dind"
	"umbra/agent/internal/discovery"
	"umbra/agent/internal/logshipper"
	runnerv1 "umbra/agent/internal/proto/runnerv1"
	"umbra/agent/internal/proto/runnerv1/runnerv1connect"
	"umbra/agent/internal/spot"
	"umbra/agent/internal/updater"
)

const (
	DefaultHeartbeatInterval = 10 * time.Second
	DefaultSelfAbortTimeout  = 45 * time.Second
	UpdateCheckInterval      = 15 * time.Minute
)

var (
	ErrCanceled      = errors.New("job canceled by control plane")
	ErrAborted       = errors.New("lease aborted by control plane")
	ErrHeartbeatLost = errors.New("lost heartbeat for 45s; self-aborting job")
	ErrShutdown      = errors.New("runner_shutdown")
)

// Executor runs a single claimed job.
type Executor interface {
	Execute(
		ctx context.Context,
		job *runnerv1.JobAssignment,
		shipper *logshipper.Shipper,
		createArtifact dind.CreateArtifactUploadFunc,
	) dind.Result
}

// Agent orchestrates registration, claiming, heartbeating, execution, and lifecycle hooks.
type Agent struct {
	Config            config.Config
	Version           string
	Docker            *client.Client
	HTTPClient        *http.Client
	Logger            *slog.Logger
	HeartbeatInterval time.Duration
	SelfAbortTimeout  time.Duration
	// Optional overrides for unit tests.
	ExecutorOverride Executor
	CapsOverride     *discovery.Capabilities
}

// Run discovers host capabilities, registers if needed, cleans orphans, and loops claiming jobs.
func (a *Agent) Run(ctx context.Context) error {
	if a.Logger == nil {
		a.Logger = slog.Default()
	}
	if a.HTTPClient == nil {
		a.HTTPClient = &http.Client{Timeout: 60 * time.Second}
	}
	if a.HeartbeatInterval <= 0 {
		a.HeartbeatInterval = DefaultHeartbeatInterval
	}
	if a.SelfAbortTimeout <= 0 {
		a.SelfAbortTimeout = DefaultSelfAbortTimeout
	}

	var caps discovery.Capabilities
	if a.CapsOverride != nil {
		caps = *a.CapsOverride
	} else {
		var err error
		caps, err = discovery.Discover(ctx, a.Docker, discovery.Options{
			Once:             a.Config.Once,
			IMDSURL:          a.Config.IMDSURL,
			ProviderOverride: a.Config.ProviderOverride,
		})
		if err != nil {
			return fmt.Errorf("host capability discovery failed: %w", err)
		}
	}

	a.Logger.Info("discovered host capabilities",
		"os", caps.OS,
		"arch", caps.Arch,
		"provider", caps.Provider.String(),
		"isolation_tier", caps.IsolationTier.String(),
		"one_shot", caps.IsOneShot,
	)

	runnerID := a.Config.RunnerID
	runnerToken := a.Config.RunnerToken

	if runnerToken == "" {
		anonClient := runnerv1connect.NewRunnerServiceClient(a.HTTPClient, a.Config.GatewayURL)
		resp, err := anonClient.RegisterRunner(ctx, connect.NewRequest(&runnerv1.RegisterRunnerRequest{
			RegistrationToken: a.Config.RegistrationToken,
			Name:              a.Config.Name,
			Os:                caps.OS,
			Arch:              caps.Arch,
			Provider:          caps.Provider,
			IsolationTier:     caps.IsolationTier,
			IsOneShot:         caps.IsOneShot,
			CustomLabels:      a.Config.Labels,
			Host:              caps.Host,
		}))
		if err != nil {
			return fmt.Errorf("register runner: %w", err)
		}
		runnerID = resp.Msg.RunnerId
		runnerToken = resp.Msg.RunnerToken
		if resp.Msg.HeartbeatIntervalSeconds > 0 && a.HeartbeatInterval == DefaultHeartbeatInterval {
			a.HeartbeatInterval = time.Duration(resp.Msg.HeartbeatIntervalSeconds) * time.Second
		}
		if !a.Config.Once && a.Config.StateFile != "" {
			if err := config.SaveState(a.Config.StateFile, config.SavedIdentity{
				RunnerID:    runnerID,
				RunnerToken: runnerToken,
			}); err != nil {
				a.Logger.Warn("could not persist runner identity", "err", err)
			}
		}
		a.Logger.Info("registered runner", "runner_id", runnerID, "labels", resp.Msg.Labels)
	}

	rpc := runnerv1connect.NewRunnerServiceClient(
		a.HTTPClient,
		a.Config.GatewayURL,
		connect.WithInterceptors(bearerAuthInterceptor(runnerToken)),
	)

	// Orphan janitor: clean any leftover resources from a prior crash before claiming work.
	if a.Docker != nil {
		if _, err := dind.CleanupOrphans(ctx, a.Docker, runnerID, a.Logger); err != nil {
			a.Logger.Warn("orphan janitor failed", "err", err)
		}
	}

	var executor Executor = a.ExecutorOverride
	if executor == nil {
		executor = &dind.Engine{
			Docker:        a.Docker,
			Config:        a.Config,
			IsolationTier: caps.IsolationTier,
			RunnerID:      runnerID,
			HostOS:        caps.OS,
			HostArch:      caps.Arch,
			CacheClient:   rpc,
			Logger:        a.Logger,
		}
	}

	loopCtx, cancelLoop := context.WithCancelCause(ctx)
	defer cancelLoop(nil)

	var activeCancelMu sync.Mutex
	var activeCancel context.CancelCauseFunc
	setActiveCancel := func(fn context.CancelCauseFunc) {
		activeCancelMu.Lock()
		activeCancel = fn
		activeCancelMu.Unlock()
	}
	cancelActiveJob := func(cause error) {
		activeCancelMu.Lock()
		fn := activeCancel
		activeCancelMu.Unlock()
		if fn != nil {
			fn(cause)
		}
	}

	// Propagate parent shutdown (SIGINT/SIGTERM) to any active job as runner_shutdown.
	go func() {
		<-ctx.Done()
		cancelActiveJob(ErrShutdown)
		cancelLoop(ErrShutdown)
	}()

	// Notify gateway immediately on clean shutdown so dashboard flips to OFFLINE without waiting for stale timeout.
	defer func() {
		if a.Config.Once || caps.IsOneShot {
			return
		}
		offCtx, offCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer offCancel()
		if _, err := rpc.ReportOffline(offCtx, connect.NewRequest(&runnerv1.ReportOfflineRequest{})); err != nil {
			a.Logger.Debug("failed to report offline on shutdown", "err", err)
		} else {
			a.Logger.Info("reported runner offline to gateway")
		}
	}()

	// EC2 Spot interruption watcher.
	if caps.Provider == runnerv1.Provider_PROVIDER_EC2 {
		watcher := &spot.Watcher{IMDSURL: a.Config.IMDSURL}
		go watcher.Watch(loopCtx, func(notice spot.Notice) {
			a.Logger.Warn("EC2 spot interruption notice received", "action", notice.Action, "time", notice.Time)
			cancelActiveJob(spot.ErrInterrupted)
			cancelLoop(spot.ErrInterrupted)
		})
	}

	var selfUpdater *updater.Updater
	if !a.Config.Once && !caps.IsOneShot && a.Config.UpdateURL != "" && a.Config.UpdatePublicKey != "" {
		if pub, err := updater.ParsePublicKey(a.Config.UpdatePublicKey); err == nil {
			if exe, err := os.Executable(); err == nil {
				selfUpdater = &updater.Updater{
					CurrentVersion: a.Version,
					ManifestURL:    a.Config.UpdateURL,
					PublicKey:      pub,
					BinaryPath:     exe,
				}
			}
		} else {
			a.Logger.Warn("invalid update_public_key; self-update disabled", "err", err)
		}
	}
	lastUpdateCheck := time.Time{}

	for {
		if loopCtx.Err() != nil {
			return nil
		}

		// Self-update only when idle on persistent hosts.
		if selfUpdater != nil && time.Since(lastUpdateCheck) >= UpdateCheckInterval {
			lastUpdateCheck = time.Now()
			if applied, newVer, err := selfUpdater.CheckAndApply(loopCtx); err != nil {
				a.Logger.Warn("self-update check failed", "err", err)
			} else if applied {
				a.Logger.Info("applied verified self-update; exiting for supervisor restart", "version", newVer)
				return nil
			}
		}

		claimRes, err := rpc.ClaimJob(loopCtx, connect.NewRequest(&runnerv1.ClaimJobRequest{
			WaitSeconds: a.Config.ClaimWaitSeconds,
		}))
		if err != nil {
			if loopCtx.Err() != nil {
				return nil
			}
			if connect.CodeOf(err) == connect.CodeUnauthenticated || connect.CodeOf(err) == connect.CodePermissionDenied {
				return fmt.Errorf("runner token rejected: %w", err)
			}
			a.Logger.Warn("claim job failed; backing off", "err", err)
			select {
			case <-loopCtx.Done():
				return nil
			case <-time.After(2 * time.Second):
			}
			continue
		}

		job := claimRes.Msg.GetJob()
		if job == nil {
			if a.Config.Once {
				a.Logger.Info("--once mode: no job available; exiting")
				return nil
			}
			continue
		}

		a.Logger.Info("claimed job", "job_id", job.JobId, "attempt", job.Attempt, "job_name", job.JobName)
		a.runJob(loopCtx, rpc, executor, job, setActiveCancel)

		if a.Config.Once || caps.IsOneShot {
			return nil
		}
	}
}

func (a *Agent) runJob(
	parentCtx context.Context,
	rpc runnerv1connect.RunnerServiceClient,
	executor Executor,
	job *runnerv1.JobAssignment,
	setActiveCancel func(context.CancelCauseFunc),
) {
	jobCtx, cancelJob := context.WithCancelCause(context.Background())
	setActiveCancel(cancelJob)
	defer func() {
		setActiveCancel(nil)
		cancelJob(nil)
	}()

	// Enforce job timeout locally as a safety net alongside server sweeper.
	if job.TimeoutSeconds > 0 {
		timer := time.AfterFunc(time.Duration(job.TimeoutSeconds)*time.Second, func() {
			cancelJob(errors.New("job_timeout"))
		})
		defer timer.Stop()
	}

	// If parent context already died (e.g. spot/shutdown raced claim), cancel immediately.
	if parentCtx.Err() != nil {
		cancelJob(context.Cause(parentCtx))
	}

	var aborted atomic.Bool
	onSignal := func(action runnerv1.LeaseAction) {
		switch action {
		case runnerv1.LeaseAction_LEASE_ACTION_CANCEL:
			cancelJob(ErrCanceled)
		case runnerv1.LeaseAction_LEASE_ACTION_ABORT:
			aborted.Store(true)
			cancelJob(ErrAborted)
		}
	}

	// Start heartbeat loop + 45s self-abort watchdog.
	hbStop := make(chan struct{})
	hbDone := make(chan struct{})
	go func() {
		defer close(hbDone)
		a.heartbeatLoop(hbStop, rpc, job.JobId, job.Attempt, onSignal, func() {
			aborted.Store(true)
			cancelJob(ErrHeartbeatLost)
		})
	}()

	secretsToMask := collectMaskSecrets(job)
	shipper := logshipper.New(job.JobId, job.Attempt, secretsToMask, rpc.AppendLog, onSignal)

	result := executor.Execute(jobCtx, job, shipper, rpc.CreateArtifactUpload)

	// Flush remaining masked logs before reporting final result.
	flushCtx, cancelFlush := context.WithTimeout(context.Background(), 15*time.Second)
	_ = shipper.Close(flushCtx)
	cancelFlush()

	close(hbStop)
	<-hbDone

	if aborted.Load() {
		a.Logger.Warn("job aborted locally after lease loss; skipping result report",
			"job_id", job.JobId,
			"attempt", job.Attempt,
		)
		return
	}

	cause := context.Cause(jobCtx)
	switch {
	case errors.Is(cause, spot.ErrInterrupted):
		result = dind.Result{
			Outcome:       runnerv1.JobOutcome_JOB_OUTCOME_INFRASTRUCTURE_FAILURE,
			FailureReason: "spot_interruption",
		}
	case errors.Is(cause, ErrShutdown):
		result = dind.Result{
			Outcome:       runnerv1.JobOutcome_JOB_OUTCOME_INFRASTRUCTURE_FAILURE,
			FailureReason: "runner_shutdown",
		}
	case errors.Is(cause, ErrCanceled):
		result = dind.Result{
			Outcome:       runnerv1.JobOutcome_JOB_OUTCOME_CANCELED,
			ExitCode:      130,
			FailureReason: "canceled",
		}
	}

	reportCtx, cancelReport := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancelReport()
	resp, err := rpc.ReportJobResult(reportCtx, connect.NewRequest(&runnerv1.ReportJobResultRequest{
		JobId:         job.JobId,
		Attempt:       job.Attempt,
		Outcome:       result.Outcome,
		ExitCode:      result.ExitCode,
		FailureReason: result.FailureReason,
	}))
	if err != nil {
		a.Logger.Error("failed to report job result", "job_id", job.JobId, "attempt", job.Attempt, "err", err)
		return
	}
	a.Logger.Info("reported job result",
		"job_id", job.JobId,
		"attempt", job.Attempt,
		"outcome", result.Outcome.String(),
		"accepted", resp.Msg.Accepted,
	)
}

func (a *Agent) heartbeatLoop(
	stop <-chan struct{},
	rpc runnerv1connect.RunnerServiceClient,
	jobID string,
	attempt uint32,
	onSignal func(runnerv1.LeaseAction),
	onSelfAbort func(),
) {
	var lastSuccessMu sync.Mutex
	lastSuccess := time.Now()
	getLastSuccess := func() time.Time {
		lastSuccessMu.Lock()
		defer lastSuccessMu.Unlock()
		return lastSuccess
	}
	markSuccess := func() {
		lastSuccessMu.Lock()
		lastSuccess = time.Now()
		lastSuccessMu.Unlock()
	}

	hbTicker := time.NewTicker(a.HeartbeatInterval)
	defer hbTicker.Stop()

	watchdogInterval := time.Second
	if a.SelfAbortTimeout < 2*time.Second {
		watchdogInterval = a.SelfAbortTimeout / 4
		if watchdogInterval < 10*time.Millisecond {
			watchdogInterval = 10 * time.Millisecond
		}
	}
	watchdog := time.NewTicker(watchdogInterval)
	defer watchdog.Stop()

	for {
		select {
		case <-stop:
			return
		case <-watchdog.C:
			if time.Since(getLastSuccess()) >= a.SelfAbortTimeout {
				a.Logger.Error("no successful heartbeat within self-abort window; killing job",
					"job_id", jobID,
					"attempt", attempt,
					"elapsed", time.Since(getLastSuccess()),
				)
				onSelfAbort()
				return
			}
		case <-hbTicker.C:
			reqTimeout := a.HeartbeatInterval
			if reqTimeout > 8*time.Second {
				reqTimeout = 8 * time.Second
			}
			hbCtx, cancel := context.WithTimeout(context.Background(), reqTimeout)
			resp, err := rpc.Heartbeat(hbCtx, connect.NewRequest(&runnerv1.HeartbeatRequest{
				JobId:   jobID,
				Attempt: attempt,
			}))
			cancel()
			if err != nil {
				a.Logger.Warn("heartbeat failed", "job_id", jobID, "attempt", attempt, "err", err)
				if time.Since(getLastSuccess()) >= a.SelfAbortTimeout {
					onSelfAbort()
					return
				}
				continue
			}
			markSuccess()
			action := resp.Msg.GetAction()
			if action == runnerv1.LeaseAction_LEASE_ACTION_CANCEL || action == runnerv1.LeaseAction_LEASE_ACTION_ABORT {
				onSignal(action)
				if action == runnerv1.LeaseAction_LEASE_ACTION_ABORT {
					return
				}
			}
		}
	}
}

func collectMaskSecrets(job *runnerv1.JobAssignment) []string {
	out := make([]string, 0, len(job.Secrets)+2)
	for _, v := range job.Secrets {
		if v != "" {
			out = append(out, v)
		}
	}
	if job.ScmToken != "" {
		out = append(out, job.ScmToken)
	}
	if job.Cache != nil && job.Cache.Token != "" {
		out = append(out, job.Cache.Token)
	}
	return out
}

func bearerAuthInterceptor(token string) connect.UnaryInterceptorFunc {
	return func(next connect.UnaryFunc) connect.UnaryFunc {
		return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
			req.Header().Set("Authorization", "Bearer "+token)
			return next(ctx, req)
		}
	}
}

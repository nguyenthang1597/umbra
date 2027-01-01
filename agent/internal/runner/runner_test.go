package runner

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"

	"umbra/agent/internal/config"
	"umbra/agent/internal/dind"
	"umbra/agent/internal/discovery"
	"umbra/agent/internal/logshipper"
	runnerv1 "umbra/agent/internal/proto/runnerv1"
	"umbra/agent/internal/proto/runnerv1/runnerv1connect"
)

type fakeGateway struct {
	runnerv1connect.UnimplementedRunnerServiceHandler
	mu              sync.Mutex
	claimed         bool
	failHeartbeats  bool
	cancelHeartbeat bool
	offlineCalls    atomic.Int32
	reports         []*runnerv1.ReportJobResultRequest
}

func (g *fakeGateway) RegisterRunner(
	_ context.Context,
	_ *connect.Request[runnerv1.RegisterRunnerRequest],
) (*connect.Response[runnerv1.RegisterRunnerResponse], error) {
	return connect.NewResponse(&runnerv1.RegisterRunnerResponse{
		RunnerId:                 "r-test",
		RunnerToken:              "umbra_run_test",
		HeartbeatIntervalSeconds: 1,
		LeaseSeconds:             60,
	}), nil
}

func (g *fakeGateway) ClaimJob(
	_ context.Context,
	_ *connect.Request[runnerv1.ClaimJobRequest],
) (*connect.Response[runnerv1.ClaimJobResponse], error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.claimed {
		return connect.NewResponse(&runnerv1.ClaimJobResponse{}), nil
	}
	g.claimed = true
	return connect.NewResponse(&runnerv1.ClaimJobResponse{
		Job: &runnerv1.JobAssignment{
			JobId:          "job-1",
			Attempt:        1,
			JobName:        "build",
			TimeoutSeconds: 60,
		},
	}), nil
}

func (g *fakeGateway) Heartbeat(
	_ context.Context,
	_ *connect.Request[runnerv1.HeartbeatRequest],
) (*connect.Response[runnerv1.HeartbeatResponse], error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.failHeartbeats {
		return nil, connect.NewError(connect.CodeUnavailable, context.DeadlineExceeded)
	}
	if g.cancelHeartbeat {
		return connect.NewResponse(&runnerv1.HeartbeatResponse{
			Action: runnerv1.LeaseAction_LEASE_ACTION_CANCEL,
		}), nil
	}
	return connect.NewResponse(&runnerv1.HeartbeatResponse{
		Action: runnerv1.LeaseAction_LEASE_ACTION_CONTINUE,
	}), nil
}

func (g *fakeGateway) AppendLog(
	_ context.Context,
	req *connect.Request[runnerv1.AppendLogRequest],
) (*connect.Response[runnerv1.AppendLogResponse], error) {
	return connect.NewResponse(&runnerv1.AppendLogResponse{
		Action:        runnerv1.LeaseAction_LEASE_ACTION_CONTINUE,
		AcceptedBytes: uint64(len(req.Msg.Data)),
	}), nil
}

func (g *fakeGateway) ReportJobResult(
	_ context.Context,
	req *connect.Request[runnerv1.ReportJobResultRequest],
) (*connect.Response[runnerv1.ReportJobResultResponse], error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.reports = append(g.reports, req.Msg)
	return connect.NewResponse(&runnerv1.ReportJobResultResponse{Accepted: true}), nil
}

func (g *fakeGateway) ReportOffline(
	_ context.Context,
	_ *connect.Request[runnerv1.ReportOfflineRequest],
) (*connect.Response[runnerv1.ReportOfflineResponse], error) {
	g.offlineCalls.Add(1)
	return connect.NewResponse(&runnerv1.ReportOfflineResponse{Ok: true}), nil
}

type blockingExecutor struct {
	canceled atomic.Bool
}

func (e *blockingExecutor) Execute(
	ctx context.Context,
	_ *runnerv1.JobAssignment,
	_ *logshipper.Shipper,
	_ dind.CreateArtifactUploadFunc,
) dind.Result {
	<-ctx.Done()
	e.canceled.Store(true)
	return dind.Result{Outcome: runnerv1.JobOutcome_JOB_OUTCOME_CANCELED}
}

func TestAgentSelfAbortsWhenHeartbeatLost(t *testing.T) {
	gw := &fakeGateway{failHeartbeats: true}
	mux := http.NewServeMux()
	mux.Handle(runnerv1connect.NewRunnerServiceHandler(gw))
	srv := httptest.NewServer(mux)
	defer srv.Close()

	exec := &blockingExecutor{}
	cfg := config.DefaultConfig()
	cfg.GatewayURL = srv.URL
	cfg.RegistrationToken = "umbra_reg_test"
	cfg.Once = true
	cfg.StateFile = ""

	agent := &Agent{
		Config:            cfg,
		HeartbeatInterval: 40 * time.Millisecond,
		SelfAbortTimeout:  150 * time.Millisecond,
		ExecutorOverride:  exec,
		CapsOverride: &discovery.Capabilities{
			OS:            "linux",
			Arch:          "amd64",
			Provider:      runnerv1.Provider_PROVIDER_VPS,
			IsolationTier: runnerv1.IsolationTier_ISOLATION_TIER_DIND_ROOTLESS,
			IsOneShot:     true,
		},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := agent.Run(ctx); err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if !exec.canceled.Load() {
		t.Fatal("expected job to be self-aborted when heartbeats failed")
	}
	gw.mu.Lock()
	defer gw.mu.Unlock()
	if len(gw.reports) != 0 {
		t.Fatalf("aborted job must not report result, got %d reports", len(gw.reports))
	}
}

func TestAgentCancelsJobAndReportsCanceledOnSignal(t *testing.T) {
	gw := &fakeGateway{cancelHeartbeat: true}
	mux := http.NewServeMux()
	mux.Handle(runnerv1connect.NewRunnerServiceHandler(gw))
	srv := httptest.NewServer(mux)
	defer srv.Close()

	exec := &blockingExecutor{}
	cfg := config.DefaultConfig()
	cfg.GatewayURL = srv.URL
	cfg.RegistrationToken = "umbra_reg_test"
	cfg.Once = true
	cfg.StateFile = ""

	agent := &Agent{
		Config:            cfg,
		HeartbeatInterval: 30 * time.Millisecond,
		SelfAbortTimeout:  2 * time.Second,
		ExecutorOverride:  exec,
		CapsOverride: &discovery.Capabilities{
			OS:            "linux",
			Arch:          "amd64",
			Provider:      runnerv1.Provider_PROVIDER_VPS,
			IsolationTier: runnerv1.IsolationTier_ISOLATION_TIER_DIND_ROOTLESS,
			IsOneShot:     true,
		},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := agent.Run(ctx); err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	gw.mu.Lock()
	defer gw.mu.Unlock()
	if len(gw.reports) != 1 || gw.reports[0].Outcome != runnerv1.JobOutcome_JOB_OUTCOME_CANCELED {
		t.Fatalf("expected CANCELED report, got %+v", gw.reports)
	}
}

func TestAgentReportsOfflineOnGracefulShutdown(t *testing.T) {
	gw := &fakeGateway{claimed: true}
	mux := http.NewServeMux()
	mux.Handle(runnerv1connect.NewRunnerServiceHandler(gw))
	srv := httptest.NewServer(mux)
	defer srv.Close()

	cfg := config.DefaultConfig()
	cfg.GatewayURL = srv.URL
	cfg.RegistrationToken = "umbra_reg_test"
	cfg.Once = false
	cfg.StateFile = ""

	agent := &Agent{
		Config:            cfg,
		HeartbeatInterval: 40 * time.Millisecond,
		SelfAbortTimeout:  2 * time.Second,
		ExecutorOverride:  &blockingExecutor{},
		CapsOverride: &discovery.Capabilities{
			OS:            "linux",
			Arch:          "amd64",
			Provider:      runnerv1.Provider_PROVIDER_VPS,
			IsolationTier: runnerv1.IsolationTier_ISOLATION_TIER_DIND_ROOTLESS,
			IsOneShot:     false,
		},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancel()
	if err := agent.Run(ctx); err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if gw.offlineCalls.Load() != 1 {
		t.Fatalf("expected 1 ReportOffline call on graceful shutdown, got %d", gw.offlineCalls.Load())
	}
}

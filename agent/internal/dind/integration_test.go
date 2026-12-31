package dind_test

import (
	"context"
	"encoding/base64"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/moby/moby/client"

	"umbra/agent/internal/config"
	"umbra/agent/internal/dind"
	"umbra/agent/internal/discovery"
	"umbra/agent/internal/logshipper"
	runnerv1 "umbra/agent/internal/proto/runnerv1"
)

func TestRootlessDinDEndToEndBuildMaskingArtifactsAndTeardown(t *testing.T) {
	dockerHost := os.Getenv("UMBRA_TEST_DOCKER_HOST")
	if dockerHost == "" {
		t.Skip("set UMBRA_TEST_DOCKER_HOST (e.g. unix:///run/user/1000/podman/podman.sock) to run live DinD tests")
	}

	docker, err := client.New(client.WithHost(dockerHost))
	if err != nil {
		t.Fatalf("connect docker client: %v", err)
	}
	defer docker.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()

	caps, err := discovery.Discover(ctx, docker, discovery.Options{
		Once:             false,
		ProviderOverride: "vps",
	})
	if err != nil {
		t.Fatalf("discovery failed: %v", err)
	}
	t.Logf("discovered tier=%s docker=%s", caps.IsolationTier, caps.Host.DockerVersion)
	if caps.IsolationTier != runnerv1.IsolationTier_ISOLATION_TIER_DIND_ROOTLESS &&
		caps.IsolationTier != runnerv1.IsolationTier_ISOLATION_TIER_DIND_SYSBOX {
		t.Fatalf("unexpected isolation tier: %v", caps.IsolationTier)
	}

	// Fake presigned artifact PUT endpoint.
	var artifactMu sync.Mutex
	uploaded := make(map[string][]byte)
	artifactSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		body, _ := io.ReadAll(r.Body)
		artifactMu.Lock()
		uploaded[strings.TrimPrefix(r.URL.Path, "/")] = body
		artifactMu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer artifactSrv.Close()

	cfg := config.DefaultConfig()
	cfg.DockerHost = dockerHost
	if img := os.Getenv("UMBRA_TEST_DIND_IMAGE"); img != "" {
		cfg.DinDImage = img
	}

	runnerID := "test-runner-e2e"
	engine := &dind.Engine{
		Docker:        docker,
		Config:        cfg,
		IsolationTier: caps.IsolationTier,
		RunnerID:      runnerID,
		Logger:        slog.New(slog.NewTextHandler(os.Stderr, nil)),
	}

	secretVal := "umbra_super_secret_42"
	jobID := "e2e-build-1"
	var logMu sync.Mutex
	var shippedLogs strings.Builder
	shipper := logshipper.New(jobID, 1, []string{secretVal}, func(
		_ context.Context,
		req *connect.Request[runnerv1.AppendLogRequest],
	) (*connect.Response[runnerv1.AppendLogResponse], error) {
		logMu.Lock()
		shippedLogs.Write(req.Msg.Data)
		logMu.Unlock()
		return connect.NewResponse(&runnerv1.AppendLogResponse{
			Action:        runnerv1.LeaseAction_LEASE_ACTION_CONTINUE,
			AcceptedBytes: uint64(len(req.Msg.Data)),
		}), nil
	}, nil)

	createArtifact := func(
		_ context.Context,
		req *connect.Request[runnerv1.CreateArtifactUploadRequest],
	) (*connect.Response[runnerv1.CreateArtifactUploadResponse], error) {
		return connect.NewResponse(&runnerv1.CreateArtifactUploadResponse{
			ArtifactId: "art-1",
			ObjectKey:  req.Msg.Name,
			UploadUrl:  artifactSrv.URL + "/" + req.Msg.Name,
		}), nil
	}

	job := &runnerv1.JobAssignment{
		JobId:         jobID,
		Attempt:       1,
		PipelineId:    "pipe-1",
		ProjectId:     "proj-1",
		JobName:       "build",
		Trust:         runnerv1.TrustLevel_TRUST_LEVEL_TRUSTED,
		Secrets:       map[string]string{"MY_SECRET": secretVal},
		ArtifactPaths: []string{"dist/**"},
		Steps: []*runnerv1.JobStep{
			{
				Name:  "verify-isolation-and-docker-build",
				Image: "docker.io/library/docker:28-cli",
				Run: `set -eu
test ! -d /certs/ca
test -f /certs/client/cert.pem
if touch /certs/client/should-fail 2>/dev/null; then
  echo "ERROR: certs-client was writable!" >&2
  exit 1
fi
echo "raw_secret=$MY_SECRET"
echo "b64_secret=$(printf '%s' "$MY_SECRET" | base64)"
mkdir -p app dist
cat <<'DOCKERFILE' > app/Dockerfile
FROM scratch
COPY hello.txt /hello.txt
DOCKERFILE
echo "built-inside-dind" > app/hello.txt
docker build -t umbra-dind-test:1 app
docker image inspect umbra-dind-test:1 --format '{{.Id}}'
echo "artifact-payload-ok" > dist/result.txt
`,
			},
		},
	}

	res := engine.Execute(ctx, job, shipper, createArtifact)
	_ = shipper.Close(ctx)

	logMu.Lock()
	logs := shippedLogs.String()
	logMu.Unlock()
	t.Logf("job logs:\n%s", logs)

	if res.Outcome != runnerv1.JobOutcome_JOB_OUTCOME_SUCCEEDED {
		t.Fatalf("expected SUCCEEDED, got outcome=%v exit=%d reason=%q", res.Outcome, res.ExitCode, res.FailureReason)
	}
	if strings.Contains(logs, secretVal) {
		t.Fatalf("raw secret leaked into logs")
	}
	if strings.Contains(logs, base64.StdEncoding.EncodeToString([]byte(secretVal))) {
		t.Fatalf("base64 secret leaked into logs")
	}
	if strings.Count(logs, "[MASKED]") < 2 {
		t.Fatalf("expected at least 2 [MASKED] occurrences, got %d", strings.Count(logs, "[MASKED]"))
	}

	artifactMu.Lock()
	gotArtifact := string(uploaded["dist/result.txt"])
	artifactMu.Unlock()
	if strings.TrimSpace(gotArtifact) != "artifact-payload-ok" {
		t.Fatalf("unexpected uploaded artifact: %q", gotArtifact)
	}

	assertNoJobResources(t, ctx, docker, jobID)

	// Verify mid-job cancellation leaves zero containers, networks, or volumes.
	cancelJobID := "e2e-cancel-2"
	cancelCtx, cancelJob := context.WithCancel(ctx)
	cancelShipper := logshipper.New(cancelJobID, 1, nil, func(
		_ context.Context,
		req *connect.Request[runnerv1.AppendLogRequest],
	) (*connect.Response[runnerv1.AppendLogResponse], error) {
		if strings.Contains(string(req.Msg.Data), "sleeping-now") {
			cancelJob()
		}
		return connect.NewResponse(&runnerv1.AppendLogResponse{
			Action:        runnerv1.LeaseAction_LEASE_ACTION_CONTINUE,
			AcceptedBytes: uint64(len(req.Msg.Data)),
		}), nil
	}, nil)

	cancelRes := engine.Execute(cancelCtx, &runnerv1.JobAssignment{
		JobId:   cancelJobID,
		Attempt: 1,
		Steps: []*runnerv1.JobStep{
			{
				Name:  "sleep",
				Image: "docker.io/library/alpine:3.21",
				Run:   "echo sleeping-now && sleep 60",
			},
		},
	}, cancelShipper, nil)
	_ = cancelShipper.Close(ctx)

	if cancelRes.Outcome != runnerv1.JobOutcome_JOB_OUTCOME_CANCELED {
		t.Fatalf("expected CANCELED, got %+v", cancelRes)
	}
	assertNoJobResources(t, ctx, docker, cancelJobID)
}

func assertNoJobResources(t *testing.T, ctx context.Context, docker *client.Client, jobID string) {
	t.Helper()
	f := make(client.Filters).Add("label", dind.LabelJobID+"="+jobID)
	cs, err := docker.ContainerList(ctx, client.ContainerListOptions{All: true, Filters: f})
	if err != nil {
		t.Fatalf("list containers: %v", err)
	}
	if len(cs.Items) != 0 {
		t.Fatalf("expected 0 leftover containers for %s, found %d", jobID, len(cs.Items))
	}
	ns, err := docker.NetworkList(ctx, client.NetworkListOptions{Filters: f})
	if err != nil {
		t.Fatalf("list networks: %v", err)
	}
	if len(ns.Items) != 0 {
		t.Fatalf("expected 0 leftover networks for %s, found %d", jobID, len(ns.Items))
	}
	vs, err := docker.VolumeList(ctx, client.VolumeListOptions{Filters: f})
	if err != nil {
		t.Fatalf("list volumes: %v", err)
	}
	if len(vs.Items) != 0 {
		t.Fatalf("expected 0 leftover volumes for %s, found %d", jobID, len(vs.Items))
	}
}

package dind

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"

	"connectrpc.com/connect"
	"github.com/moby/moby/api/pkg/stdcopy"
	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/mount"
	"github.com/moby/moby/api/types/network"
	"github.com/moby/moby/client"

	"umbra/agent/internal/config"
	"umbra/agent/internal/logshipper"
	runnerv1 "umbra/agent/internal/proto/runnerv1"
)

const (
	LabelManaged  = "ci.managed"
	LabelJobID    = "ci.job_id"
	LabelAttempt  = "ci.attempt"
	LabelRunnerID = "ci.runner_id"
)

// CreateArtifactUploadFunc requests a presigned S3 PUT URL for one artifact.
type CreateArtifactUploadFunc func(
	context.Context,
	*connect.Request[runnerv1.CreateArtifactUploadRequest],
) (*connect.Response[runnerv1.CreateArtifactUploadResponse], error)

// Result describes the outcome of executing a claimed job.
type Result struct {
	Outcome       runnerv1.JobOutcome
	ExitCode      int32
	FailureReason string
}

// Engine provisions isolated DinD environments and runs job steps.
type Engine struct {
	Docker        *client.Client
	Config        config.Config
	IsolationTier runnerv1.IsolationTier
	RunnerID      string
	HostOS        string
	HostArch      string
	CacheClient   CacheClient
	Logger        *slog.Logger
	HTTPClient    *http.Client
}

type jobResources struct {
	jobID          string
	networkName    string
	networkID      string
	workVol        string
	certsCAVol     string
	certsClientVol string
	dockerDataVol  string
	dindHost       string
	labels         map[string]string
	containers     []string
}

// Execute runs one job end-to-end inside an isolated DinD sandbox and always tears down.
func (e *Engine) Execute(
	ctx context.Context,
	job *runnerv1.JobAssignment,
	shipper *logshipper.Shipper,
	createArtifact CreateArtifactUploadFunc,
) (res Result) {
	shortID := job.JobId
	if len(shortID) > 12 {
		shortID = shortID[:12]
	}
	resObj := &jobResources{
		jobID:          job.JobId,
		networkName:    fmt.Sprintf("job-%s-net", job.JobId),
		workVol:        fmt.Sprintf("job-%s-work", job.JobId),
		certsCAVol:     fmt.Sprintf("job-%s-certs-ca", job.JobId),
		certsClientVol: fmt.Sprintf("job-%s-certs-client", job.JobId),
		dockerDataVol:  fmt.Sprintf("job-%s-docker-data", job.JobId),
		dindHost:       fmt.Sprintf("dind-%s", shortID),
		labels: map[string]string{
			LabelManaged:  "true",
			LabelJobID:    job.JobId,
			LabelAttempt:  strconv.FormatUint(uint64(job.Attempt), 10),
			LabelRunnerID: e.RunnerID,
		},
	}

	// Always tear down on success, failure, cancel, or panic.
	defer func() {
		if r := recover(); r != nil {
			e.Logger.Error("panic during job execution", "job_id", job.JobId, "panic", r)
			res = Result{
				Outcome:       runnerv1.JobOutcome_JOB_OUTCOME_INFRASTRUCTURE_FAILURE,
				FailureReason: fmt.Sprintf("agent_panic: %v", r),
			}
		}
		cleanCtx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		e.teardown(cleanCtx, resObj)
	}()

	if err := e.provision(ctx, resObj); err != nil {
		return e.classifyInfraError(ctx, "provision_failed", err)
	}

	shipper.SetStep("setup")
	if err := e.startDinD(ctx, resObj, shipper); err != nil {
		return e.classifyInfraError(ctx, "dind_start_failed", err)
	}

	if job.RepoUrl != "" {
		shipper.SetStep("clone")
		if err := e.cloneRepository(ctx, resObj, job, shipper); err != nil {
			return e.classifyStepOrInfraError(ctx, "clone_failed", err)
		}
	}

	if len(job.InputArtifacts) > 0 {
		shipper.SetStep("artifacts-download")
		if err := e.downloadInputArtifacts(ctx, resObj, job, shipper); err != nil {
			return e.classifyInfraError(ctx, "input_artifact_download_failed", err)
		}
	}

	var resolvedCaches []resolvedCache
	if len(job.Caches) > 0 && e.CacheClient != nil {
		shipper.SetStep("cache-restore")
		resolvedCaches = e.restoreCaches(ctx, resObj, job, shipper)
	}

	if len(job.Services) > 0 {
		shipper.SetStep("services")
		if err := e.startServices(ctx, resObj, job.Services, shipper); err != nil {
			return e.classifyInfraError(ctx, "service_start_failed", err)
		}
	}

	var firstFailure *Result
	for idx, step := range job.Steps {
		if ctx.Err() != nil {
			return e.canceledResult(ctx)
		}
		if !shouldRunStep(step.Condition, firstFailure != nil) {
			continue
		}
		stepName := step.Name
		if stepName == "" {
			stepName = fmt.Sprintf("step-%d", idx+1)
		}
		shipper.SetStep(stepName)
		exitCode, err := e.runStep(ctx, resObj, job, step, idx, shipper)
		if err != nil {
			return e.classifyInfraError(ctx, fmt.Sprintf("step_%s_infra_error", stepName), err)
		}
		if exitCode != 0 && firstFailure == nil {
			firstFailure = &Result{
				Outcome:       runnerv1.JobOutcome_JOB_OUTCOME_FAILED,
				ExitCode:      exitCode,
				FailureReason: fmt.Sprintf("step %q exited with code %d", stepName, exitCode),
			}
		}
	}
	if firstFailure != nil {
		return *firstFailure
	}

	if len(resolvedCaches) > 0 && e.CacheClient != nil {
		shipper.SetStep("cache-save")
		e.saveCaches(ctx, resObj, job, resolvedCaches, shipper)
	}

	if len(job.ArtifactPaths) > 0 && createArtifact != nil {
		shipper.SetStep("artifacts")
		if err := e.uploadArtifacts(ctx, resObj, job, createArtifact, shipper); err != nil {
			return e.classifyInfraError(ctx, "artifact_upload_failed", err)
		}
	}

	return Result{
		Outcome:  runnerv1.JobOutcome_JOB_OUTCOME_SUCCEEDED,
		ExitCode: 0,
	}
}

func (e *Engine) classifyInfraError(ctx context.Context, reason string, err error) Result {
	if ctx.Err() != nil {
		return e.canceledResult(ctx)
	}
	return Result{
		Outcome:       runnerv1.JobOutcome_JOB_OUTCOME_INFRASTRUCTURE_FAILURE,
		FailureReason: fmt.Sprintf("%s: %v", reason, err),
	}
}

type stepExitError struct {
	exitCode int32
}

func (s stepExitError) Error() string {
	return fmt.Sprintf("exited with code %d", s.exitCode)
}

func (e *Engine) classifyStepOrInfraError(ctx context.Context, reason string, err error) Result {
	if ctx.Err() != nil {
		return e.canceledResult(ctx)
	}
	var exitErr stepExitError
	if errors.As(err, &exitErr) {
		return Result{
			Outcome:       runnerv1.JobOutcome_JOB_OUTCOME_FAILED,
			ExitCode:      exitErr.exitCode,
			FailureReason: fmt.Sprintf("%s: %v", reason, err),
		}
	}
	return Result{
		Outcome:       runnerv1.JobOutcome_JOB_OUTCOME_INFRASTRUCTURE_FAILURE,
		FailureReason: fmt.Sprintf("%s: %v", reason, err),
	}
}

func (e *Engine) canceledResult(ctx context.Context) Result {
	cause := context.Cause(ctx)
	if cause != nil {
		return Result{
			Outcome:       runnerv1.JobOutcome_JOB_OUTCOME_CANCELED,
			ExitCode:      130,
			FailureReason: cause.Error(),
		}
	}
	return Result{
		Outcome:       runnerv1.JobOutcome_JOB_OUTCOME_CANCELED,
		ExitCode:      130,
		FailureReason: "canceled",
	}
}

func (e *Engine) provision(ctx context.Context, r *jobResources) error {
	netRes, err := e.Docker.NetworkCreate(ctx, r.networkName, client.NetworkCreateOptions{
		Driver: "bridge",
		Labels: r.labels,
	})
	if err != nil {
		return fmt.Errorf("create network %s: %w", r.networkName, err)
	}
	r.networkID = netRes.ID

	for _, vol := range []string{r.workVol, r.certsCAVol, r.certsClientVol, r.dockerDataVol} {
		if _, err := e.Docker.VolumeCreate(ctx, client.VolumeCreateOptions{
			Name:   vol,
			Labels: r.labels,
		}); err != nil {
			return fmt.Errorf("create volume %s: %w", vol, err)
		}
	}
	return nil
}

func (e *Engine) ensureImage(ctx context.Context, ref string) error {
	if _, err := e.Docker.ImageInspect(ctx, ref); err == nil {
		return nil
	}
	pull, err := e.Docker.ImagePull(ctx, ref, client.ImagePullOptions{})
	if err != nil {
		return fmt.Errorf("pull image %q: %w", ref, err)
	}
	defer pull.Close()
	if err := pull.Wait(ctx); err != nil {
		return fmt.Errorf("wait image pull %q: %w", ref, err)
	}
	return nil
}

func (e *Engine) startDinD(ctx context.Context, r *jobResources, shipper *logshipper.Shipper) error {
	image := e.Config.DinDImage
	dockerDataTarget := "/var/lib/docker"
	hostCfg := &container.HostConfig{
		Resources: e.containerResources(),
	}

	switch e.IsolationTier {
	case runnerv1.IsolationTier_ISOLATION_TIER_DIND_VM:
		hostCfg.Privileged = true
	case runnerv1.IsolationTier_ISOLATION_TIER_DIND_SYSBOX:
		hostCfg.Privileged = false
		hostCfg.Runtime = "sysbox-runc"
	case runnerv1.IsolationTier_ISOLATION_TIER_DIND_ROOTLESS:
		// The host container daemon is verified rootless, so container UID 0 runs
		// inside an unprivileged user namespace on the host without nested newuidmap.
		hostCfg.Privileged = true
	default:
		return fmt.Errorf("unsupported isolation tier: %v", e.IsolationTier)
	}

	if err := e.ensureImage(ctx, image); err != nil {
		return err
	}

	hostCfg.Mounts = []mount.Mount{
		{Type: mount.TypeVolume, Source: r.certsCAVol, Target: "/certs/ca"},
		{Type: mount.TypeVolume, Source: r.certsClientVol, Target: "/certs/client"},
		{Type: mount.TypeVolume, Source: r.dockerDataVol, Target: dockerDataTarget},
	}

	cmd := []string{
		fmt.Sprintf("--mtu=%d", e.Config.MTU),
	}
	if e.Config.RegistryMirror != "" {
		cmd = append(cmd, fmt.Sprintf("--registry-mirror=%s", e.Config.RegistryMirror))
	}

	created, err := e.Docker.ContainerCreate(ctx, client.ContainerCreateOptions{
		Name: fmt.Sprintf("dind-%s", r.jobID),
		Config: &container.Config{
			Hostname: r.dindHost,
			Image:    image,
			Env: []string{
				"DOCKER_TLS_CERTDIR=/certs",
				"DOCKER_TLS_SAN=DNS:" + r.dindHost,
			},
			Cmd:    cmd,
			Labels: r.labels,
		},
		HostConfig: hostCfg,
		NetworkingConfig: &network.NetworkingConfig{
			EndpointsConfig: map[string]*network.EndpointSettings{
				r.networkName: {
					Aliases: []string{r.dindHost},
				},
			},
		},
	})
	if err != nil {
		return fmt.Errorf("create dind container: %w", err)
	}
	r.containers = append(r.containers, created.ID)

	if _, err := e.Docker.ContainerStart(ctx, created.ID, client.ContainerStartOptions{}); err != nil {
		return fmt.Errorf("start dind container: %w", err)
	}

	return e.waitForDinDTLS(ctx, created.ID, r, image, shipper)
}

func (e *Engine) waitForDinDTLS(
	ctx context.Context,
	dindID string,
	r *jobResources,
	dindImage string,
	shipper *logshipper.Shipper,
) error {
	deadline := time.Now().Add(45 * time.Second)
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		inspected, err := e.Docker.ContainerInspect(ctx, dindID, client.ContainerInspectOptions{})
		if err != nil {
			return fmt.Errorf("inspect dind container: %w", err)
		}
		if inspected.Container.State != nil && !inspected.Container.State.Running {
			e.dumpContainerLogs(ctx, dindID, shipper.Writer())
			return fmt.Errorf("dind container exited early (code %d)", inspected.Container.State.ExitCode)
		}
		if e.hasClientCerts(ctx, dindID) {
			// Verify the DinD TLS daemon actually answers over mTLS from a non-privileged client container.
			if ok, err := e.probeDinDHealth(ctx, r, dindImage); err == nil && ok {
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(500 * time.Millisecond):
		}
	}
	e.dumpContainerLogs(ctx, dindID, shipper.Writer())
	return errors.New("timed out waiting for DinD TLS daemon to become ready")
}

func (e *Engine) hasClientCerts(ctx context.Context, dindID string) bool {
	for _, path := range []string{"/certs/client/ca.pem", "/certs/client/cert.pem", "/certs/client/key.pem"} {
		res, err := e.Docker.CopyFromContainer(ctx, dindID, client.CopyFromContainerOptions{
			SourcePath: path,
		})
		if err != nil {
			return false
		}
		_ = res.Content.Close()
		if res.Stat.Size == 0 {
			return false
		}
	}
	return true
}

func (e *Engine) probeDinDHealth(ctx context.Context, r *jobResources, probeImage string) (bool, error) {
	created, err := e.Docker.ContainerCreate(ctx, client.ContainerCreateOptions{
		Config: &container.Config{
			Image:      probeImage,
			Entrypoint: []string{"/bin/sh", "-c"},
			Cmd:        []string{"docker info >/dev/null 2>&1"},
			Env: []string{
				fmt.Sprintf("DOCKER_HOST=tcp://%s:2376", r.dindHost),
				"DOCKER_TLS_VERIFY=1",
				"DOCKER_CERT_PATH=/certs/client",
			},
			Labels: r.labels,
		},
		HostConfig: &container.HostConfig{
			Privileged: false,
			Mounts: []mount.Mount{
				{Type: mount.TypeVolume, Source: r.certsClientVol, Target: "/certs/client", ReadOnly: true},
			},
		},
		NetworkingConfig: &network.NetworkingConfig{
			EndpointsConfig: map[string]*network.EndpointSettings{
				r.networkName: {},
			},
		},
	})
	if err != nil {
		return false, err
	}
	defer func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = e.Docker.ContainerRemove(cleanCtx, created.ID, client.ContainerRemoveOptions{Force: true})
	}()

	waitCh := e.Docker.ContainerWait(ctx, created.ID, client.ContainerWaitOptions{
		Condition: container.WaitConditionNextExit,
	})
	if _, err := e.Docker.ContainerStart(ctx, created.ID, client.ContainerStartOptions{}); err != nil {
		return false, err
	}
	select {
	case err := <-waitCh.Error:
		return false, err
	case status := <-waitCh.Result:
		return status.StatusCode == 0, nil
	case <-ctx.Done():
		return false, ctx.Err()
	}
}

func (e *Engine) cloneRepository(
	ctx context.Context,
	r *jobResources,
	job *runnerv1.JobAssignment,
	shipper *logshipper.Shipper,
) error {
	if err := e.ensureImage(ctx, e.Config.CloneImage); err != nil {
		return err
	}

	// Pass SCM token only in the ephemeral clone init container and never persist it in .git/config.
	// Detect SHA-256 repositories (64-hex commit OIDs) so `git fetch <sha>` recognizes the OID.
	script := `set -eu
if [ "${#UMBRA_COMMIT_SHA}" -eq 64 ]; then
  git init -q --object-format=sha256 /workspace
else
  git init -q /workspace
fi
cd /workspace
if [ -n "${UMBRA_SCM_TOKEN:-}" ]; then
  AUTH=$(printf 'x-access-token:%s' "$UMBRA_SCM_TOKEN" | base64 | tr -d '\n')
  git -c "http.extraHeader=Authorization: Basic $AUTH" fetch --depth=1 --no-tags "$UMBRA_REPO_URL" "$UMBRA_COMMIT_SHA"
else
  git fetch --depth=1 --no-tags "$UMBRA_REPO_URL" "$UMBRA_COMMIT_SHA"
fi
git checkout -q --detach FETCH_HEAD
`
	env := []string{
		"UMBRA_REPO_URL=" + job.RepoUrl,
		"UMBRA_COMMIT_SHA=" + job.CommitSha,
	}
	if job.ScmToken != "" {
		env = append(env, "UMBRA_SCM_TOKEN="+job.ScmToken)
	}

	created, err := e.Docker.ContainerCreate(ctx, client.ContainerCreateOptions{
		Name: fmt.Sprintf("clone-%s", r.jobID),
		Config: &container.Config{
			Image:      e.Config.CloneImage,
			Entrypoint: []string{"/bin/sh", "-ec"},
			Cmd:        []string{script},
			Env:        env,
			WorkingDir: "/workspace",
			Labels:     r.labels,
		},
		HostConfig: &container.HostConfig{
			Privileged: false,
			Resources:  e.containerResources(),
			Mounts: []mount.Mount{
				{Type: mount.TypeVolume, Source: r.workVol, Target: "/workspace"},
			},
		},
		NetworkingConfig: &network.NetworkingConfig{
			EndpointsConfig: map[string]*network.EndpointSettings{
				r.networkName: {},
			},
		},
	})
	if err != nil {
		return fmt.Errorf("create clone container: %w", err)
	}
	r.containers = append(r.containers, created.ID)

	exitCode, err := e.startAndStream(ctx, created.ID, shipper.Writer())
	if err != nil {
		return err
	}
	if exitCode != 0 {
		return stepExitError{exitCode: exitCode}
	}
	return nil
}

func (e *Engine) runStep(
	ctx context.Context,
	r *jobResources,
	job *runnerv1.JobAssignment,
	step *runnerv1.JobStep,
	idx int,
	shipper *logshipper.Shipper,
) (int32, error) {
	if err := e.ensureImage(ctx, step.Image); err != nil {
		return 0, err
	}

	env := []string{
		"CI=true",
		"UMBRA=true",
		"UMBRA_JOB_ID=" + job.JobId,
		"UMBRA_PIPELINE_ID=" + job.PipelineId,
		"UMBRA_COMMIT_SHA=" + job.CommitSha,
		"UMBRA_REF=" + job.Ref,
		fmt.Sprintf("DOCKER_HOST=tcp://%s:2376", r.dindHost),
		"DOCKER_TLS_VERIFY=1",
		"DOCKER_CERT_PATH=/certs/client",
	}

	var dockerConfigTar []byte
	if job.Cache != nil && job.Cache.RegistryUrl != "" {
		host := registryHost(job.Cache.RegistryUrl)
		writeRef := fmt.Sprintf("%s/%s", host, job.Cache.WriteRepository)
		readRefs := make([]string, 0, len(job.Cache.ReadRepositories))
		cacheFromParts := make([]string, 0, len(job.Cache.ReadRepositories))
		for _, repo := range job.Cache.ReadRepositories {
			ref := fmt.Sprintf("%s/%s", host, repo)
			readRefs = append(readRefs, ref)
			cacheFromParts = append(cacheFromParts, "type=registry,ref="+ref)
		}
		env = append(env,
			"UMBRA_CACHE_REGISTRY="+host,
			"UMBRA_CACHE_WRITE_REF="+writeRef,
			"UMBRA_CACHE_READ_REFS="+strings.Join(readRefs, ","),
			"UMBRA_CACHE_FROM="+strings.Join(cacheFromParts, ";"),
			"UMBRA_CACHE_TO=type=registry,ref="+writeRef+",mode=max",
		)
		if job.Cache.Token != "" {
			env = append(env, "DOCKER_CONFIG=/run/umbra-docker")
			dockerConfigTar = buildDockerConfigTar(host, job.Cache.Token)
		}
	}

	for k, v := range step.Env {
		if strings.HasPrefix(k, "UMBRA_") || strings.HasPrefix(k, "DOCKER_") {
			continue
		}
		env = append(env, fmt.Sprintf("%s=%s", k, v))
	}

	for k, v := range job.Secrets {
		env = append(env, fmt.Sprintf("%s=%s", k, v))
	}

	workDir := resolveStepWorkdir(step.Workdir)

	// Step containers are NEVER privileged and receive ONLY certs-client read-only.
	created, err := e.Docker.ContainerCreate(ctx, client.ContainerCreateOptions{
		Name: fmt.Sprintf("step-%s-%d", r.jobID, idx),
		Config: &container.Config{
			Image:      step.Image,
			Entrypoint: []string{"/bin/sh", "-ec"},
			Cmd:        []string{step.Run},
			Env:        env,
			WorkingDir: workDir,
			Labels:     r.labels,
		},
		HostConfig: &container.HostConfig{
			Privileged: false,
			Resources:  e.containerResources(),
			Mounts: []mount.Mount{
				{Type: mount.TypeVolume, Source: r.workVol, Target: "/workspace"},
				{Type: mount.TypeVolume, Source: r.certsClientVol, Target: "/certs/client", ReadOnly: true},
			},
		},
		NetworkingConfig: &network.NetworkingConfig{
			EndpointsConfig: map[string]*network.EndpointSettings{
				r.networkName: {},
			},
		},
	})
	if err != nil {
		return 0, fmt.Errorf("create step container: %w", err)
	}
	r.containers = append(r.containers, created.ID)

	if len(dockerConfigTar) > 0 {
		if _, err := e.Docker.CopyToContainer(ctx, created.ID, client.CopyToContainerOptions{
			DestinationPath: "/",
			Content:         bytes.NewReader(dockerConfigTar),
		}); err != nil {
			return 0, fmt.Errorf("inject build cache docker config: %w", err)
		}
	}

	return e.startAndStream(ctx, created.ID, shipper.Writer())
}

func (e *Engine) startAndStream(ctx context.Context, containerID string, logOut io.Writer) (int32, error) {
	waitCh := e.Docker.ContainerWait(ctx, containerID, client.ContainerWaitOptions{
		Condition: container.WaitConditionNextExit,
	})
	if _, err := e.Docker.ContainerStart(ctx, containerID, client.ContainerStartOptions{}); err != nil {
		return 0, fmt.Errorf("start container %s: %w", containerID, err)
	}

	logsDone := make(chan struct{})
	go func() {
		defer close(logsDone)
		logs, err := e.Docker.ContainerLogs(ctx, containerID, client.ContainerLogsOptions{
			ShowStdout: true,
			ShowStderr: true,
			Follow:     true,
		})
		if err != nil {
			return
		}
		defer logs.Close()
		_, _ = stdcopy.StdCopy(logOut, logOut, logs)
	}()

	var exitCode int32
	select {
	case err := <-waitCh.Error:
		<-logsDone
		return 0, err
	case status := <-waitCh.Result:
		exitCode = int32(status.StatusCode)
	case <-ctx.Done():
		stopCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		_, _ = e.Docker.ContainerRemove(stopCtx, containerID, client.ContainerRemoveOptions{Force: true})
		cancel()
		<-logsDone
		return 0, ctx.Err()
	}

	<-logsDone
	return exitCode, nil
}

func (e *Engine) dumpContainerLogs(ctx context.Context, containerID string, out io.Writer) {
	logs, err := e.Docker.ContainerLogs(ctx, containerID, client.ContainerLogsOptions{
		ShowStdout: true,
		ShowStderr: true,
		Tail:       "100",
	})
	if err != nil {
		return
	}
	defer logs.Close()
	_, _ = stdcopy.StdCopy(out, out, logs)
}

func (e *Engine) containerResources() container.Resources {
	pids := e.Config.JobPIDsLimit
	return container.Resources{
		NanoCPUs:  int64(e.Config.JobCPUs * 1e9),
		Memory:    e.Config.JobMemoryMB * 1024 * 1024,
		PidsLimit: &pids,
	}
}

func (e *Engine) teardown(ctx context.Context, r *jobResources) {
	for i := len(r.containers) - 1; i >= 0; i-- {
		_, _ = e.Docker.ContainerRemove(ctx, r.containers[i], client.ContainerRemoveOptions{
			Force:         true,
			RemoveVolumes: true,
		})
	}
	// Sweep by label too in case any helper container was missed.
	f := make(client.Filters).Add("label", LabelManaged+"=true").Add("label", LabelJobID+"="+r.jobID)
	if listed, err := e.Docker.ContainerList(ctx, client.ContainerListOptions{All: true, Filters: f}); err == nil {
		for _, c := range listed.Items {
			_, _ = e.Docker.ContainerRemove(ctx, c.ID, client.ContainerRemoveOptions{Force: true})
		}
	}
	if r.networkID != "" {
		_, _ = e.Docker.NetworkRemove(ctx, r.networkID, client.NetworkRemoveOptions{})
	} else {
		_, _ = e.Docker.NetworkRemove(ctx, r.networkName, client.NetworkRemoveOptions{})
	}
	for _, vol := range []string{r.workVol, r.certsCAVol, r.certsClientVol, r.dockerDataVol} {
		_, _ = e.Docker.VolumeRemove(ctx, vol, client.VolumeRemoveOptions{Force: true})
	}
}

func registryHost(raw string) string {
	if u, err := url.Parse(raw); err == nil && u.Host != "" {
		return u.Host
	}
	return strings.TrimRight(raw, "/")
}

func buildDockerConfigTar(registryHost, token string) []byte {
	auth := base64.StdEncoding.EncodeToString([]byte("umbra:" + token))
	cfg := map[string]any{
		"auths": map[string]any{
			registryHost: map[string]string{
				"auth":          auth,
				"identitytoken": token,
			},
		},
	}
	payload, _ := json.Marshal(cfg)

	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	_ = tw.WriteHeader(&tar.Header{
		Name:     "run/umbra-docker/",
		Typeflag: tar.TypeDir,
		Mode:     0o755,
	})
	_ = tw.WriteHeader(&tar.Header{
		Name:     "run/umbra-docker/config.json",
		Typeflag: tar.TypeReg,
		Mode:     0o644,
		Size:     int64(len(payload)),
	})
	_, _ = tw.Write(payload)
	_ = tw.Close()
	return buf.Bytes()
}

func resolveStepWorkdir(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "/workspace"
	}
	cleaned := path.Clean("/" + trimmed)
	if cleaned == "/" {
		return "/workspace"
	}
	return path.Join("/workspace", strings.TrimPrefix(cleaned, "/"))
}

func shouldRunStep(cond runnerv1.StepCondition, hasFailed bool) bool {
	switch cond {
	case runnerv1.StepCondition_STEP_CONDITION_ALWAYS:
		return true
	case runnerv1.StepCondition_STEP_CONDITION_ON_FAILURE:
		return hasFailed
	default:
		return !hasFailed
	}
}

func filterServiceEnv(raw map[string]string) []string {
	if len(raw) == 0 {
		return nil
	}
	keys := make([]string, 0, len(raw))
	for k := range raw {
		if strings.HasPrefix(k, "UMBRA_") || strings.HasPrefix(k, "DOCKER_") {
			continue
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, fmt.Sprintf("%s=%s", k, raw[k]))
	}
	return out
}

func buildServiceProbeScript(host string, ports []uint32) string {
	var parts []string
	for _, port := range ports {
		if port == 0 || port > 65535 {
			continue
		}
		parts = append(parts, fmt.Sprintf("nc -z -w 1 %s %d", host, port))
	}
	if len(parts) == 0 {
		return "true"
	}
	return strings.Join(parts, " && ")
}

func (e *Engine) startServices(
	ctx context.Context,
	r *jobResources,
	services []*runnerv1.JobService,
	shipper *logshipper.Shipper,
) error {
	for _, svc := range services {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		_, _ = fmt.Fprintf(shipper.Writer(), "Starting service %q (%s)...\n", svc.Name, svc.Image)
		if err := e.ensureImage(ctx, svc.Image); err != nil {
			return fmt.Errorf("service %q: %w", svc.Name, err)
		}

		cfg := &container.Config{
			Hostname: svc.Name,
			Image:    svc.Image,
			Env:      filterServiceEnv(svc.Env),
			Labels:   r.labels,
		}
		if len(svc.Command) > 0 {
			cfg.Cmd = svc.Command
		}

		// Service containers are NEVER privileged and get zero host, workspace, or cert mounts.
		created, err := e.Docker.ContainerCreate(ctx, client.ContainerCreateOptions{
			Name:   fmt.Sprintf("svc-%s-%s", r.jobID, svc.Name),
			Config: cfg,
			HostConfig: &container.HostConfig{
				Privileged: false,
				Resources:  e.containerResources(),
			},
			NetworkingConfig: &network.NetworkingConfig{
				EndpointsConfig: map[string]*network.EndpointSettings{
					r.networkName: {
						Aliases: []string{svc.Name},
					},
				},
			},
		})
		if err != nil {
			return fmt.Errorf("create service %q: %w", svc.Name, err)
		}
		r.containers = append(r.containers, created.ID)

		if _, err := e.Docker.ContainerStart(ctx, created.ID, client.ContainerStartOptions{}); err != nil {
			return fmt.Errorf("start service %q: %w", svc.Name, err)
		}

		if err := e.waitForServiceReady(ctx, created.ID, r, svc, shipper); err != nil {
			return fmt.Errorf("service %q not ready: %w", svc.Name, err)
		}
		_, _ = fmt.Fprintf(shipper.Writer(), "Service %q is ready.\n", svc.Name)
	}
	return nil
}

func (e *Engine) waitForServiceReady(
	ctx context.Context,
	containerID string,
	r *jobResources,
	svc *runnerv1.JobService,
	shipper *logshipper.Shipper,
) error {
	helperImage := e.Config.HelperImage
	if helperImage == "" {
		helperImage = config.DefaultHelperImage
	}
	if len(svc.Ports) > 0 {
		if err := e.ensureImage(ctx, helperImage); err != nil {
			return err
		}
	}

	deadline := time.Now().Add(45 * time.Second)
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		inspected, err := e.Docker.ContainerInspect(ctx, containerID, client.ContainerInspectOptions{})
		if err != nil {
			return fmt.Errorf("inspect container: %w", err)
		}
		state := inspected.Container.State
		if state != nil && !state.Running {
			e.dumpContainerLogs(ctx, containerID, shipper.Writer())
			return fmt.Errorf("exited early (code %d)", state.ExitCode)
		}

		healthReady := true
		if state != nil && state.Health != nil {
			switch state.Health.Status {
			case container.Healthy:
				healthReady = true
			case container.Unhealthy:
				e.dumpContainerLogs(ctx, containerID, shipper.Writer())
				return errors.New("container reported unhealthy")
			default:
				healthReady = false
			}
		}

		if healthReady {
			if len(svc.Ports) == 0 {
				return nil
			}
			if ok, err := e.probeServicePorts(ctx, r, helperImage, svc.Name, svc.Ports); err == nil && ok {
				return nil
			}
		}

		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(500 * time.Millisecond):
		}
	}
	e.dumpContainerLogs(ctx, containerID, shipper.Writer())
	return errors.New("timed out waiting for readiness")
}

func (e *Engine) probeServicePorts(
	ctx context.Context,
	r *jobResources,
	helperImage string,
	host string,
	ports []uint32,
) (bool, error) {
	created, err := e.Docker.ContainerCreate(ctx, client.ContainerCreateOptions{
		Config: &container.Config{
			Image:      helperImage,
			Entrypoint: []string{"/bin/sh", "-c"},
			Cmd:        []string{buildServiceProbeScript(host, ports)},
			Labels:     r.labels,
		},
		HostConfig: &container.HostConfig{
			Privileged: false,
		},
		NetworkingConfig: &network.NetworkingConfig{
			EndpointsConfig: map[string]*network.EndpointSettings{
				r.networkName: {},
			},
		},
	})
	if err != nil {
		return false, err
	}
	defer func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = e.Docker.ContainerRemove(cleanCtx, created.ID, client.ContainerRemoveOptions{Force: true})
	}()

	waitCh := e.Docker.ContainerWait(ctx, created.ID, client.ContainerWaitOptions{
		Condition: container.WaitConditionNextExit,
	})
	if _, err := e.Docker.ContainerStart(ctx, created.ID, client.ContainerStartOptions{}); err != nil {
		return false, err
	}
	select {
	case err := <-waitCh.Error:
		return false, err
	case status := <-waitCh.Result:
		return status.StatusCode == 0, nil
	case <-ctx.Done():
		return false, ctx.Err()
	}
}

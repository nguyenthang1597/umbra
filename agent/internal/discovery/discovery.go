package discovery

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"strings"
	"time"

	"github.com/moby/moby/api/types/system"
	"github.com/moby/moby/client"

	runnerv1 "umbra/agent/internal/proto/runnerv1"
)

// ErrUnsupportedIsolation is returned when the host cannot isolate DinD safely.
var ErrUnsupportedIsolation = errors.New(
	"host supports no safe DinD isolation tier (requires one-shot EC2 VM, sysbox-runc, or a rootless host daemon)",
)

// Capabilities summarizes verified host hardware, provider, and DinD isolation tier.
type Capabilities struct {
	OS            string
	Arch          string
	Provider      runnerv1.Provider
	IsolationTier runnerv1.IsolationTier
	IsOneShot     bool
	Host          *runnerv1.HostInfo
}

// Options controls host discovery and probing.
type Options struct {
	Once             bool
	IMDSURL          string
	ProviderOverride string
	HTTPClient       *http.Client
}

// InfoProvider abstracts Docker client.Info for unit testing.
type InfoProvider interface {
	Info(ctx context.Context, options client.InfoOptions) (client.SystemInfoResult, error)
}

// Discover inspects the host OS, Docker daemon /info, and EC2 IMDSv2 to determine
// verified capabilities and isolation tier.
func Discover(ctx context.Context, docker InfoProvider, opts Options) (Capabilities, error) {
	infoRes, err := docker.Info(ctx, client.InfoOptions{})
	if err != nil {
		return Capabilities{}, fmt.Errorf("inspect docker daemon /info: %w", err)
	}
	info := infoRes.Info

	var provider runnerv1.Provider
	var instanceID string
	if opts.ProviderOverride != "" {
		provider = parseProvider(opts.ProviderOverride)
	} else if id, ok := probeEC2IMDSv2(ctx, opts.IMDSURL, opts.HTTPClient); ok {
		provider = runnerv1.Provider_PROVIDER_EC2
		instanceID = id
	} else if runtime.GOOS == "darwin" {
		provider = runnerv1.Provider_PROVIDER_LOCAL
	} else {
		provider = runnerv1.Provider_PROVIDER_VPS
	}

	isOneShot := opts.Once
	tier, err := DetectIsolationTier(info, provider, isOneShot)
	if err != nil {
		return Capabilities{}, err
	}

	cpus := uint32(info.NCPU)
	if cpus == 0 {
		cpus = uint32(runtime.NumCPU())
	}
	mem := uint64(0)
	if info.MemTotal > 0 {
		mem = uint64(info.MemTotal)
	}

	return Capabilities{
		OS:            runtime.GOOS,
		Arch:          runtime.GOARCH,
		Provider:      provider,
		IsolationTier: tier,
		IsOneShot:     isOneShot,
		Host: &runnerv1.HostInfo{
			CpuCores:      cpus,
			MemoryBytes:   mem,
			DiskBytes:     availableDiskBytes("/"),
			DockerVersion: info.ServerVersion,
			Ec2InstanceId: instanceID,
		},
	}, nil
}

// DetectIsolationTier selects the strongest safe isolation tier for the host.
// On non-EC2 / persistent hosts, rootful daemons without sysbox-runc are rejected.
func DetectIsolationTier(
	info system.Info,
	provider runnerv1.Provider,
	isOneShot bool,
) (runnerv1.IsolationTier, error) {
	if provider == runnerv1.Provider_PROVIDER_EC2 && isOneShot {
		return runnerv1.IsolationTier_ISOLATION_TIER_DIND_VM, nil
	}
	if _, hasSysbox := info.Runtimes["sysbox-runc"]; hasSysbox {
		return runnerv1.IsolationTier_ISOLATION_TIER_DIND_SYSBOX, nil
	}
	if IsRootlessDaemon(info.SecurityOptions) {
		return runnerv1.IsolationTier_ISOLATION_TIER_DIND_ROOTLESS, nil
	}
	return runnerv1.IsolationTier_ISOLATION_TIER_UNSPECIFIED, ErrUnsupportedIsolation
}

// IsRootlessDaemon reports whether Docker/Podman /info SecurityOptions advertise
// that the host container daemon itself runs rootless.
func IsRootlessDaemon(securityOptions []string) bool {
	for _, opt := range securityOptions {
		trimmed := strings.TrimSpace(opt)
		if trimmed == "rootless" || trimmed == "name=rootless" || strings.HasPrefix(trimmed, "name=rootless,") {
			return true
		}
	}
	return false
}

func parseProvider(raw string) runnerv1.Provider {
	switch raw {
	case "local":
		return runnerv1.Provider_PROVIDER_LOCAL
	case "vps":
		return runnerv1.Provider_PROVIDER_VPS
	case "ec2":
		return runnerv1.Provider_PROVIDER_EC2
	default:
		return runnerv1.Provider_PROVIDER_UNSPECIFIED
	}
}

// probeEC2IMDSv2 checks for an EC2 instance ID using IMDSv2 session tokens only.
func probeEC2IMDSv2(ctx context.Context, imdsURL string, httpClient *http.Client) (string, bool) {
	if imdsURL == "" {
		return "", false
	}
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 500 * time.Millisecond}
	}
	probeCtx, cancel := context.WithTimeout(ctx, 750*time.Millisecond)
	defer cancel()

	base := strings.TrimRight(imdsURL, "/")
	tokReq, err := http.NewRequestWithContext(probeCtx, http.MethodPut, base+"/latest/api/token", nil)
	if err != nil {
		return "", false
	}
	tokReq.Header.Set("X-aws-ec2-metadata-token-ttl-seconds", "60")
	tokResp, err := httpClient.Do(tokReq)
	if err != nil {
		return "", false
	}
	defer tokResp.Body.Close()
	if tokResp.StatusCode != http.StatusOK {
		return "", false
	}
	tokBytes, err := io.ReadAll(io.LimitReader(tokResp.Body, 1024))
	if err != nil {
		return "", false
	}
	token := strings.TrimSpace(string(tokBytes))
	if token == "" {
		return "", false
	}

	idReq, err := http.NewRequestWithContext(probeCtx, http.MethodGet, base+"/latest/meta-data/instance-id", nil)
	if err != nil {
		return "", false
	}
	idReq.Header.Set("X-aws-ec2-metadata-token", token)
	idResp, err := httpClient.Do(idReq)
	if err != nil {
		return "", false
	}
	defer idResp.Body.Close()
	if idResp.StatusCode != http.StatusOK {
		return "", false
	}
	idBytes, err := io.ReadAll(io.LimitReader(idResp.Body, 256))
	if err != nil {
		return "", false
	}
	id := strings.TrimSpace(string(idBytes))
	return id, id != ""
}

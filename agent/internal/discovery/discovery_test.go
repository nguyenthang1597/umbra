package discovery

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/moby/moby/api/types/system"
	"github.com/moby/moby/client"

	runnerv1 "umbra/agent/internal/proto/runnerv1"
)

type fakeInfo struct {
	info system.Info
}

func (f fakeInfo) Info(context.Context, client.InfoOptions) (client.SystemInfoResult, error) {
	return client.SystemInfoResult{Info: f.info}, nil
}

func TestDetectIsolationTier(t *testing.T) {
	// Rootful host without sysbox must be refused.
	if _, err := DetectIsolationTier(system.Info{
		SecurityOptions: []string{"name=seccomp,profile=default"},
		Runtimes:        map[string]system.RuntimeWithStatus{"runc": {}},
	}, runnerv1.Provider_PROVIDER_VPS, false); !errors.Is(err, ErrUnsupportedIsolation) {
		t.Fatalf("expected ErrUnsupportedIsolation, got %v", err)
	}

	// Sysbox runtime is preferred on persistent hosts.
	tier, err := DetectIsolationTier(system.Info{
		Runtimes: map[string]system.RuntimeWithStatus{"sysbox-runc": {}, "runc": {}},
	}, runnerv1.Provider_PROVIDER_VPS, false)
	if err != nil || tier != runnerv1.IsolationTier_ISOLATION_TIER_DIND_SYSBOX {
		t.Fatalf("expected dind-sysbox, got tier=%v err=%v", tier, err)
	}

	// Rootless host daemon enables dind-rootless.
	tier, err = DetectIsolationTier(system.Info{
		SecurityOptions: []string{"name=seccomp,profile=default", "name=rootless"},
	}, runnerv1.Provider_PROVIDER_VPS, false)
	if err != nil || tier != runnerv1.IsolationTier_ISOLATION_TIER_DIND_ROOTLESS {
		t.Fatalf("expected dind-rootless, got tier=%v err=%v", tier, err)
	}

	// One-shot EC2 VM uses dind-vm.
	tier, err = DetectIsolationTier(system.Info{}, runnerv1.Provider_PROVIDER_EC2, true)
	if err != nil || tier != runnerv1.IsolationTier_ISOLATION_TIER_DIND_VM {
		t.Fatalf("expected dind-vm, got tier=%v err=%v", tier, err)
	}

	// Persistent EC2 without sysbox or rootless must NOT get dind-vm.
	if _, err := DetectIsolationTier(system.Info{}, runnerv1.Provider_PROVIDER_EC2, false); !errors.Is(err, ErrUnsupportedIsolation) {
		t.Fatalf("persistent EC2 without sysbox/rootless must be refused, got %v", err)
	}
}

func TestDiscoverProbesIMDSv2(t *testing.T) {
	imds := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest/api/token":
			_, _ = w.Write([]byte("tok"))
		case "/latest/meta-data/instance-id":
			if r.Header.Get("X-aws-ec2-metadata-token") != "tok" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte("i-0123456789abcdef0"))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer imds.Close()

	caps, err := Discover(context.Background(), fakeInfo{info: system.Info{
		NCPU:          4,
		MemTotal:      8 * 1024 * 1024 * 1024,
		ServerVersion: "28.5.2",
	}}, Options{
		Once:    true,
		IMDSURL: imds.URL,
	})
	if err != nil {
		t.Fatalf("Discover failed: %v", err)
	}
	if caps.Provider != runnerv1.Provider_PROVIDER_EC2 {
		t.Fatalf("expected EC2, got %v", caps.Provider)
	}
	if caps.IsolationTier != runnerv1.IsolationTier_ISOLATION_TIER_DIND_VM {
		t.Fatalf("expected dind-vm, got %v", caps.IsolationTier)
	}
	if caps.Host.Ec2InstanceId != "i-0123456789abcdef0" {
		t.Fatalf("unexpected instance id: %q", caps.Host.Ec2InstanceId)
	}
}

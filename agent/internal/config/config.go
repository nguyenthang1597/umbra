package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/BurntSushi/toml"
)

const (
	DefaultMTU              = 1450
	DefaultJobCPUs          = 2.0
	DefaultJobMemoryMB      = 2048
	DefaultJobPIDsLimit     = 512
	DefaultClaimWaitSeconds = 25
	DefaultIMDSURL          = "http://169.254.169.254"
	// Pinned to Docker 28 DinD multi-arch manifest list digest.
	DefaultDinDImage   = "docker.io/library/docker@sha256:2a232a42256f70d78e3cc5d2b5d6b3276710a0de0596c145f627ecfae90282ac"
	DefaultCloneImage  = "docker.io/alpine/git:2.47.2"
	DefaultHelperImage = "docker.io/library/alpine:3.21"
)

// Config holds all validated runtime settings for ci-agent.
type Config struct {
	GatewayURL        string   `toml:"gateway_url"`
	RegistrationToken string   `toml:"registration_token"`
	RunnerToken       string   `toml:"runner_token"`
	RunnerID          string   `toml:"runner_id"`
	StateFile         string   `toml:"state_file"`
	Name              string   `toml:"name"`
	Labels            []string `toml:"labels"`
	Once              bool     `toml:"once"`

	DockerHost     string  `toml:"docker_host"`
	DinDImage      string  `toml:"dind_image"`
	CloneImage     string  `toml:"clone_image"`
	HelperImage       string  `toml:"helper_image"`
	RegistryMirror    string  `toml:"registry_mirror"`
	MTU               int     `toml:"mtu"`
	JobCPUs           float64 `toml:"job_cpus"`
	JobMemoryMB       int64   `toml:"job_memory_mb"`
	JobPIDsLimit      int64   `toml:"job_pids_limit"`
	ClaimWaitSeconds  uint32  `toml:"claim_wait_seconds"`

	UpdateURL       string `toml:"update_url"`
	UpdatePublicKey string `toml:"update_public_key"`
	IMDSURL         string `toml:"imds_url"`
	// ProviderOverride is only for local/CI tests when simulating a provider.
	ProviderOverride string `toml:"provider_override"`
}

// SavedIdentity persists the runner's credentials across restarts on persistent hosts.
type SavedIdentity struct {
	RunnerID    string `json:"runner_id"`
	RunnerToken string `json:"runner_token"`
}

// DefaultConfig returns sensible defaults before TOML and env overrides.
func DefaultConfig() Config {
	hostname, _ := os.Hostname()
	if hostname == "" {
		hostname = "umbra-runner"
	}
	return Config{
		Name:              hostname,
		StateFile:        "runner-state.json",
		DinDImage:        DefaultDinDImage,
		CloneImage:       DefaultCloneImage,
		HelperImage:       DefaultHelperImage,
		MTU:               DefaultMTU,
		JobCPUs:           DefaultJobCPUs,
		JobMemoryMB:       DefaultJobMemoryMB,
		JobPIDsLimit:      DefaultJobPIDsLimit,
		ClaimWaitSeconds:  DefaultClaimWaitSeconds,
		IMDSURL:           DefaultIMDSURL,
	}
}

// Load reads optional config.toml, applies UMBRA_* env overrides, and validates.
func Load(path string, getenv func(string) string, onceFlag bool) (Config, error) {
	cfg := DefaultConfig()
	if path != "" {
		if _, err := toml.DecodeFile(path, &cfg); err != nil {
			return Config{}, fmt.Errorf("parse config %q: %w", path, err)
		}
	}
	if err := applyEnv(&cfg, getenv); err != nil {
		return Config{}, err
	}
	if onceFlag {
		cfg.Once = true
	}
	if cfg.RunnerToken == "" && cfg.StateFile != "" && !cfg.Once {
		if saved, err := LoadState(cfg.StateFile); err == nil {
			cfg.RunnerID = saved.RunnerID
			cfg.RunnerToken = saved.RunnerToken
		} else if !errors.Is(err, os.ErrNotExist) {
			return Config{}, fmt.Errorf("load state %q: %w", cfg.StateFile, err)
		}
	}
	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

func applyEnv(cfg *Config, getenv func(string) string) error {
	if v := getenv("UMBRA_GATEWAY_URL"); v != "" {
		cfg.GatewayURL = v
	}
	if v := getenv("UMBRA_REGISTRATION_TOKEN"); v != "" {
		cfg.RegistrationToken = v
	}
	if v := getenv("UMBRA_RUNNER_TOKEN"); v != "" {
		cfg.RunnerToken = v
	}
	if v := getenv("UMBRA_RUNNER_ID"); v != "" {
		cfg.RunnerID = v
	}
	if v := getenv("UMBRA_STATE_FILE"); v != "" {
		cfg.StateFile = v
	}
	if v := getenv("UMBRA_RUNNER_NAME"); v != "" {
		cfg.Name = v
	}
	if v := getenv("UMBRA_LABELS"); v != "" {
		cfg.Labels = splitLabels(v)
	}
	if v := getenv("UMBRA_ONCE"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			return fmt.Errorf("invalid UMBRA_ONCE %q: %w", v, err)
		}
		cfg.Once = b
	}
	if v := getenv("UMBRA_DOCKER_HOST"); v != "" {
		cfg.DockerHost = v
	} else if cfg.DockerHost == "" {
		if v := getenv("DOCKER_HOST"); v != "" {
			cfg.DockerHost = v
		}
	}
	if v := getenv("UMBRA_DIND_IMAGE"); v != "" {
		cfg.DinDImage = v
	}
	if v := getenv("UMBRA_CLONE_IMAGE"); v != "" {
		cfg.CloneImage = v
	}
	if v := getenv("UMBRA_HELPER_IMAGE"); v != "" {
		cfg.HelperImage = v
	}
	if v := getenv("UMBRA_REGISTRY_MIRROR"); v != "" {
		cfg.RegistryMirror = v
	}
	if v := getenv("UMBRA_DOCKER_MTU"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil {
			return fmt.Errorf("invalid UMBRA_DOCKER_MTU %q: %w", v, err)
		}
		cfg.MTU = n
	}
	if v := getenv("UMBRA_JOB_CPUS"); v != "" {
		f, err := strconv.ParseFloat(v, 64)
		if err != nil {
			return fmt.Errorf("invalid UMBRA_JOB_CPUS %q: %w", v, err)
		}
		cfg.JobCPUs = f
	}
	if v := getenv("UMBRA_JOB_MEMORY_MB"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil {
			return fmt.Errorf("invalid UMBRA_JOB_MEMORY_MB %q: %w", v, err)
		}
		cfg.JobMemoryMB = n
	}
	if v := getenv("UMBRA_JOB_PIDS_LIMIT"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil {
			return fmt.Errorf("invalid UMBRA_JOB_PIDS_LIMIT %q: %w", v, err)
		}
		cfg.JobPIDsLimit = n
	}
	if v := getenv("UMBRA_CLAIM_WAIT_SECONDS"); v != "" {
		n, err := strconv.ParseUint(v, 10, 32)
		if err != nil {
			return fmt.Errorf("invalid UMBRA_CLAIM_WAIT_SECONDS %q: %w", v, err)
		}
		cfg.ClaimWaitSeconds = uint32(n)
	}
	if v := getenv("UMBRA_UPDATE_URL"); v != "" {
		cfg.UpdateURL = v
	}
	if v := getenv("UMBRA_UPDATE_PUBLIC_KEY"); v != "" {
		cfg.UpdatePublicKey = v
	}
	if v := getenv("UMBRA_IMDS_URL"); v != "" {
		cfg.IMDSURL = v
	}
	if v := getenv("UMBRA_PROVIDER_OVERRIDE"); v != "" {
		cfg.ProviderOverride = v
	}
	return nil
}

func splitLabels(raw string) []string {
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

// Validate checks every required field and invariant at startup.
func (c Config) Validate() error {
	if err := validateHTTPURL("gateway_url", c.GatewayURL); err != nil {
		return err
	}
	if c.RegistrationToken == "" && c.RunnerToken == "" {
		return errors.New("either registration_token or runner_token must be configured")
	}
	if strings.TrimSpace(c.Name) == "" {
		return errors.New("name must not be empty")
	}
	if c.MTU < 576 || c.MTU > 9000 {
		return fmt.Errorf("mtu must be between 576 and 9000 (got %d)", c.MTU)
	}
	if c.JobCPUs <= 0 {
		return fmt.Errorf("job_cpus must be positive (got %v)", c.JobCPUs)
	}
	if c.JobMemoryMB < 128 {
		return fmt.Errorf("job_memory_mb must be at least 128 (got %d)", c.JobMemoryMB)
	}
	if c.JobPIDsLimit < 32 {
		return fmt.Errorf("job_pids_limit must be at least 32 (got %d)", c.JobPIDsLimit)
	}
	if c.ClaimWaitSeconds > 30 {
		return fmt.Errorf("claim_wait_seconds must be <= 30 (got %d)", c.ClaimWaitSeconds)
	}
	if c.RegistryMirror != "" {
		if err := validateHTTPURL("registry_mirror", c.RegistryMirror); err != nil {
			return err
		}
	}
	if c.UpdateURL != "" || c.UpdatePublicKey != "" {
		if err := validateHTTPURL("update_url", c.UpdateURL); err != nil {
			return err
		}
		if c.UpdatePublicKey == "" {
			return errors.New("update_public_key is required when update_url is set")
		}
	}
	if c.ProviderOverride != "" {
		switch c.ProviderOverride {
		case "local", "vps", "ec2":
		default:
			return fmt.Errorf("invalid provider_override %q", c.ProviderOverride)
		}
	}
	return nil
}

func validateHTTPURL(field, raw string) error {
	if raw == "" {
		return fmt.Errorf("%s is required", field)
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return fmt.Errorf("%s must be a valid http(s) URL", field)
	}
	return nil
}

// LoadState loads a saved runner identity from disk.
func LoadState(path string) (SavedIdentity, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return SavedIdentity{}, err
	}
	var id SavedIdentity
	if err := json.Unmarshal(data, &id); err != nil {
		return SavedIdentity{}, err
	}
	if id.RunnerID == "" || id.RunnerToken == "" {
		return SavedIdentity{}, errors.New("incomplete saved runner identity")
	}
	return id, nil
}

// SaveState writes runner credentials atomically with 0600 permissions.
func SaveState(path string, id SavedIdentity) error {
	if path == "" {
		return nil
	}
	if dir := filepath.Dir(path); dir != "." && dir != "" {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	data, err := json.MarshalIndent(id, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadFromTomlAndEnvOverrides(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.toml")
	content := `
gateway_url = "https://gateway.example.com"
registration_token = "umbra_reg_from_file"
name = "file-runner"
labels = ["gpu", "ssd"]
mtu = 1400
job_cpus = 4.0
`
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	env := map[string]string{
		"UMBRA_RUNNER_NAME": "env-runner",
		"UMBRA_LABELS":      "arm, team:core",
		"UMBRA_DOCKER_MTU":  "1450",
		"UMBRA_STATE_FILE":  filepath.Join(dir, "state.json"),
	}
	cfg, err := Load(path, func(k string) string { return env[k] }, true)
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	if cfg.Name != "env-runner" {
		t.Fatalf("expected env-runner, got %q", cfg.Name)
	}
	if !cfg.Once {
		t.Fatal("expected Once=true from flag")
	}
	if cfg.MTU != 1450 {
		t.Fatalf("expected MTU=1450, got %d", cfg.MTU)
	}
	if len(cfg.Labels) != 2 || cfg.Labels[0] != "arm" || cfg.Labels[1] != "team:core" {
		t.Fatalf("unexpected labels: %v", cfg.Labels)
	}
}

func TestValidateRejectsBadConfig(t *testing.T) {
	cfg := DefaultConfig()
	if err := cfg.Validate(); err == nil {
		t.Fatal("expected error for missing gateway_url")
	}
	cfg.GatewayURL = "https://gateway.example.com"
	if err := cfg.Validate(); err == nil {
		t.Fatal("expected error for missing tokens")
	}
	cfg.RegistrationToken = "umbra_reg_123"
	cfg.MTU = 100
	if err := cfg.Validate(); err == nil {
		t.Fatal("expected error for invalid MTU")
	}
}

func TestSaveAndLoadState(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	want := SavedIdentity{RunnerID: "r-1", RunnerToken: "umbra_run_secret"}
	if err := SaveState(path, want); err != nil {
		t.Fatal(err)
	}
	got, err := LoadState(path)
	if err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

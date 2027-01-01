package dind

import (
	"archive/tar"
	"bytes"
	"encoding/json"
	"io"
	"reflect"
	"testing"

	runnerv1 "umbra/agent/internal/proto/runnerv1"
)

func TestMatchArtifactPath(t *testing.T) {
	patterns := []string{"dist/**", "*.log"}
	for _, wantMatch := range []string{"dist/app", "dist/sub/file.js", "build.log"} {
		if !MatchArtifactPath(wantMatch, patterns) {
			t.Fatalf("expected %q to match", wantMatch)
		}
	}
	for _, wantSkip := range []string{"../escape", ".git/config", "src/main.go", ""} {
		if MatchArtifactPath(wantSkip, patterns) {
			t.Fatalf("expected %q NOT to match", wantSkip)
		}
	}
}

func TestBuildDockerConfigTar(t *testing.T) {
	raw := buildDockerConfigTar("registry.local:5000", "jwt-token-123")
	tr := tar.NewReader(bytes.NewReader(raw))
	found := false
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		if hdr.Name == "run/umbra-docker/config.json" {
			found = true
			data, _ := io.ReadAll(tr)
			var parsed struct {
				Auths map[string]struct {
					Auth          string `json:"auth"`
					IdentityToken string `json:"identitytoken"`
				} `json:"auths"`
			}
			if err := json.Unmarshal(data, &parsed); err != nil {
				t.Fatal(err)
			}
			entry, ok := parsed.Auths["registry.local:5000"]
			if !ok || entry.IdentityToken != "jwt-token-123" || entry.Auth == "" {
				t.Fatalf("unexpected docker config entry: %+v", parsed)
			}
		}
	}
	if !found {
		t.Fatal("config.json not found in tar archive")
	}
}

func TestResolveStepWorkdir(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"", "/workspace"},
		{"   ", "/workspace"},
		{".", "/workspace"},
		{"apps/api", "/workspace/apps/api"},
		{"./apps/api/", "/workspace/apps/api"},
		{"/apps/api", "/workspace/apps/api"},
		{"../../etc/passwd", "/workspace/etc/passwd"},
	}
	for _, tc := range cases {
		if got := resolveStepWorkdir(tc.in); got != tc.want {
			t.Fatalf("resolveStepWorkdir(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestShouldRunStep(t *testing.T) {
	cases := []struct {
		cond      runnerv1.StepCondition
		hasFailed bool
		want      bool
	}{
		{runnerv1.StepCondition_STEP_CONDITION_UNSPECIFIED, false, true},
		{runnerv1.StepCondition_STEP_CONDITION_UNSPECIFIED, true, false},
		{runnerv1.StepCondition_STEP_CONDITION_ON_SUCCESS, false, true},
		{runnerv1.StepCondition_STEP_CONDITION_ON_SUCCESS, true, false},
		{runnerv1.StepCondition_STEP_CONDITION_ON_FAILURE, false, false},
		{runnerv1.StepCondition_STEP_CONDITION_ON_FAILURE, true, true},
		{runnerv1.StepCondition_STEP_CONDITION_ALWAYS, false, true},
		{runnerv1.StepCondition_STEP_CONDITION_ALWAYS, true, true},
	}
	for _, tc := range cases {
		if got := shouldRunStep(tc.cond, tc.hasFailed); got != tc.want {
			t.Fatalf("shouldRunStep(%v, %v) = %v, want %v", tc.cond, tc.hasFailed, got, tc.want)
		}
	}
}

func TestFilterServiceEnv(t *testing.T) {
	got := filterServiceEnv(map[string]string{
		"POSTGRES_PASSWORD": "test",
		"POSTGRES_DB":       "app",
		"UMBRA_SECRET":      "blocked",
		"DOCKER_HOST":       "blocked",
	})
	want := []string{"POSTGRES_DB=app", "POSTGRES_PASSWORD=test"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("filterServiceEnv = %v, want %v", got, want)
	}
}

func TestBuildServiceProbeScript(t *testing.T) {
	got := buildServiceProbeScript("postgres", []uint32{5432, 0, 5433})
	want := "nc -z -w 1 postgres 5432 && nc -z -w 1 postgres 5433"
	if got != want {
		t.Fatalf("buildServiceProbeScript = %q, want %q", got, want)
	}
	if empty := buildServiceProbeScript("redis", nil); empty != "true" {
		t.Fatalf("expected true for empty ports, got %q", empty)
	}
}

func TestSafeInputArtifactPath(t *testing.T) {
	for _, valid := range []string{"dist/app.js", "./build/out.bin", "report.xml"} {
		if got, ok := SafeInputArtifactPath(valid); !ok || got == "" {
			t.Fatalf("expected %q to be valid, got %q (%v)", valid, got, ok)
		}
	}
	for _, invalid := range []string{"", ".", "..", "../etc/passwd", "/etc/passwd", ".git/config", "a/\x00b"} {
		if got, ok := SafeInputArtifactPath(invalid); ok {
			t.Fatalf("expected %q to be rejected, got %q", invalid, got)
		}
	}
}

func TestResolveCacheKey(t *testing.T) {
	meta := CacheMeta{OS: "linux", Arch: "amd64", Branch: "refs/heads/main"}
	got := ResolveCacheKey(
		"bun-${{ os }}-${{ arch }}-${{ branch }}-${{ hashFiles('bun.lock', '**/package.json') }}",
		meta,
		func(patterns []string) string {
			if !reflect.DeepEqual(patterns, []string{"bun.lock", "**/package.json"}) {
				t.Fatalf("unexpected patterns: %v", patterns)
			}
			return "deadbeef12345678"
		},
	)
	want := "bun-linux-amd64-main-deadbeef12345678"
	if got != want {
		t.Fatalf("ResolveCacheKey = %q, want %q", got, want)
	}

	empty := ResolveCacheKey("k-${{ hashFiles('missing.lock') }}", meta, func([]string) string { return "" })
	if empty != "k-empty" {
		t.Fatalf("expected k-empty, got %q", empty)
	}
}

func TestSanitizeArchiveAndSymlinks(t *testing.T) {
	if got, ok := SanitizeArchiveEntryPath("node_modules/.bin/tsc"); !ok || got != "node_modules/.bin/tsc" {
		t.Fatalf("unexpected valid path result: %q %v", got, ok)
	}
	for _, bad := range []string{"", "/", "../escape", ".git/HEAD", "a/../../escape"} {
		if _, ok := SanitizeArchiveEntryPath(bad); ok {
			t.Fatalf("expected %q to be rejected", bad)
		}
	}

	if !SanitizeSymlinkTarget("node_modules/.bin/tsc", "../typescript/bin/tsc") {
		t.Fatal("expected intra-workspace relative symlink to be allowed")
	}
	for _, badTarget := range []string{"/etc/passwd", "../../../../etc/passwd", "../../.git/config"} {
		if SanitizeSymlinkTarget("node_modules/link", badTarget) {
			t.Fatalf("expected symlink target %q to be rejected", badTarget)
		}
	}

	if !MatchCachePath("node_modules/lodash/index.js", []string{"node_modules"}) {
		t.Fatal("expected directory prefix cache path to match")
	}
	if MatchCachePath(".git/config", []string{"**"}) {
		t.Fatal("expected .git to never match cache path")
	}
}

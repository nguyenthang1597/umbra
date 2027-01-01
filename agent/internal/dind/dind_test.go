package dind

import (
	"archive/tar"
	"bytes"
	"encoding/json"
	"io"
	"testing"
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

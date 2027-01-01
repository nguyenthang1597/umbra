package dind

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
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

func TestStreamArtifactToTar(t *testing.T) {
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)

	payload := bytes.Repeat([]byte("umbra-artifact-chunk-"), 4096)
	written, err := streamArtifactToTar(tw, "dist/app.bin", bytes.NewReader(payload), int64(len(payload)))
	if err != nil {
		t.Fatalf("streamArtifactToTar failed: %v", err)
	}
	if written != int64(len(payload)) {
		t.Fatalf("written = %d, want %d", written, len(payload))
	}

	// Exceeding remaining byte budget fails with sentinel error.
	if _, err := streamArtifactToTar(tw, "dist/too-big.bin", strings.NewReader("12345"), 4); !errors.Is(err, errInputArtifactSizeExceeded) {
		t.Fatalf("expected errInputArtifactSizeExceeded, got %v", err)
	}

	// Zero-byte regular file succeeds cleanly.
	if zero, err := streamArtifactToTar(tw, "dist/empty.txt", strings.NewReader(""), 10); err != nil || zero != 0 {
		t.Fatalf("expected 0-byte stream success, got %d, %v", zero, err)
	}

	if err := tw.Close(); err != nil {
		t.Fatalf("close tar: %v", err)
	}

	got := make(map[string][]byte)
	tr := tar.NewReader(&buf)
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(tr)
		if err != nil {
			t.Fatal(err)
		}
		got[hdr.Name] = data
	}
	if !bytes.Equal(got["dist/app.bin"], payload) {
		t.Fatalf("streamed artifact payload mismatch (%d vs %d bytes)", len(got["dist/app.bin"]), len(payload))
	}
	if _, ok := got["dist/empty.txt"]; !ok || len(got["dist/empty.txt"]) != 0 {
		t.Fatalf("expected empty.txt in tar, got %q", got["dist/empty.txt"])
	}
	if _, ok := got["dist/too-big.bin"]; ok {
		t.Fatal("oversized artifact must not be written into tar")
	}
}

func TestUploadArtifactFromReader(t *testing.T) {
	var receivedBody []byte
	var receivedLen int64
	var receivedType string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		receivedLen = r.ContentLength
		receivedType = r.Header.Get("Content-Type")
		receivedBody, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	payload := bytes.Repeat([]byte("artifact-upload-bytes-"), 2048)
	err := uploadArtifactFromReader(
		context.Background(),
		srv.Client(),
		srv.URL+"/upload",
		"dist/bundle.js",
		"application/javascript",
		bytes.NewReader(payload),
		int64(len(payload)),
	)
	if err != nil {
		t.Fatalf("uploadArtifactFromReader failed: %v", err)
	}
	if receivedLen != int64(len(payload)) || receivedType != "application/javascript" || !bytes.Equal(receivedBody, payload) {
		t.Fatalf("unexpected upload request: len=%d type=%q bodyLen=%d", receivedLen, receivedType, len(receivedBody))
	}

	// Zero-byte upload succeeds without reading temp file.
	if err := uploadArtifactFromReader(context.Background(), srv.Client(), srv.URL+"/empty", "empty.txt", "text/plain", bytes.NewReader(nil), 0); err != nil {
		t.Fatalf("zero-byte upload failed: %v", err)
	}
	if receivedLen != 0 || len(receivedBody) != 0 {
		t.Fatalf("expected empty upload, got len=%d bodyLen=%d", receivedLen, len(receivedBody))
	}
}

func TestCollectJobHashFilesPatternsAndSinglePassHash(t *testing.T) {
	caches := []*runnerv1.JobCache{
		{
			Key:         "bun-${{ os }}-${{ hashFiles('bun.lock', '**/package.json') }}",
			RestoreKeys: []string{"bun-${{ os }}-${{ hashFiles('bun.lock') }}", "bun-${{ os }}-"},
		},
		{
			Key:         "go-${{ os }}-${{ hashFiles('agent/go.sum') }}",
			RestoreKeys: []string{"bun-${{ os }}-${{ hashFiles('bun.lock') }}"}, // duplicate pattern set
		},
		{
			Key: "static-key-no-hash",
		},
	}

	sets := collectJobHashFilesPatterns(caches)
	wantSets := [][]string{
		{"bun.lock", "**/package.json"},
		{"bun.lock"},
		{"agent/go.sum"},
	}
	if !reflect.DeepEqual(sets, wantSets) {
		t.Fatalf("collectJobHashFilesPatterns = %v, want %v", sets, wantSets)
	}

	// Build an in-memory workspace tar containing matching, overlapping, ignored (.git), and unrelated files.
	var tarBuf bytes.Buffer
	tw := tar.NewWriter(&tarBuf)
	files := map[string]string{
		"./bun.lock":              "lock-v1",
		"./apps/web/package.json": `{"name":"web"}`,
		"./agent/go.sum":          "gosum-v1",
		"./.git/config":           "must-be-ignored",
		"./README.md":             "unrelated",
	}
	for name, content := range files {
		if err := tw.WriteHeader(&tar.Header{
			Name:     name,
			Mode:     0o644,
			Size:     int64(len(content)),
			Typeflag: tar.TypeReg,
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}

	setsWithMissing := append(sets, []string{"does-not-exist.lock"})
	digests, err := HashWorkspaceTar(bytes.NewReader(tarBuf.Bytes()), setsWithMissing)
	if err != nil {
		t.Fatalf("HashWorkspaceTar failed: %v", err)
	}

	bunAndPkg := digests[patternSetKey([]string{"bun.lock", "**/package.json"})]
	bunOnly := digests[patternSetKey([]string{"bun.lock"})]
	goSum := digests[patternSetKey([]string{"agent/go.sum"})]
	missing := digests[patternSetKey([]string{"does-not-exist.lock"})]

	if len(bunAndPkg) != 16 || len(bunOnly) != 16 || len(goSum) != 16 {
		t.Fatalf("expected 16-char digests, got bunAndPkg=%q bunOnly=%q goSum=%q", bunAndPkg, bunOnly, goSum)
	}
	if bunAndPkg == bunOnly || bunOnly == goSum {
		t.Fatalf("expected distinct digests across distinct pattern sets: %q %q %q", bunAndPkg, bunOnly, goSum)
	}
	if missing != "empty" {
		t.Fatalf("expected 'empty' for unmatched pattern set, got %q", missing)
	}

	// Verify single-pass digest matches hashing the single pattern set alone.
	singlePassCheck, err := HashWorkspaceTar(bytes.NewReader(tarBuf.Bytes()), [][]string{{"bun.lock"}})
	if err != nil {
		t.Fatal(err)
	}
	if singlePassCheck[patternSetKey([]string{"bun.lock"})] != bunOnly {
		t.Fatalf("multi-pass vs single-pass digest mismatch: %q vs %q", singlePassCheck[patternSetKey([]string{"bun.lock"})], bunOnly)
	}
}

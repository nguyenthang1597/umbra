package updater

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestCheckAndApplyVerifiesSignatureAndHash(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	newBinary := []byte("#!/bin/sh\necho v2\n")
	sum := sha256.Sum256(newBinary)
	digest := hex.EncodeToString(sum[:])

	var srv *httptest.Server
	serveBinary := newBinary
	var manifest Manifest
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/manifest.json":
			_ = json.NewEncoder(w).Encode(manifest)
		case "/ci-agent":
			_, _ = w.Write(serveBinary)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	manifest = Manifest{
		Version: "2.0.0",
		URL:     srv.URL + "/ci-agent",
		SHA256:  digest,
	}
	manifest.Signature = base64.StdEncoding.EncodeToString(ed25519.Sign(priv, SigningMessage(manifest)))

	target := filepath.Join(t.TempDir(), "ci-agent")
	if err := os.WriteFile(target, []byte("v1"), 0o755); err != nil {
		t.Fatal(err)
	}

	u := &Updater{
		CurrentVersion: "1.0.0",
		ManifestURL:    srv.URL + "/manifest.json",
		PublicKey:      pub,
		BinaryPath:     target,
	}

	// Tampered binary hash must be rejected before replacing target.
	serveBinary = []byte("tampered")
	if _, _, err := u.CheckAndApply(context.Background()); err == nil {
		t.Fatal("expected sha256 mismatch error")
	}
	got, _ := os.ReadFile(target)
	if string(got) != "v1" {
		t.Fatalf("binary modified despite hash failure: %q", got)
	}

	// Valid binary and signature updates atomically.
	serveBinary = newBinary
	updated, version, err := u.CheckAndApply(context.Background())
	if err != nil {
		t.Fatalf("expected valid update to succeed: %v", err)
	}
	if !updated || version != "2.0.0" {
		t.Fatalf("unexpected result: updated=%v version=%q", updated, version)
	}
	got, _ = os.ReadFile(target)
	if string(got) != string(newBinary) {
		t.Fatalf("unexpected binary content: %q", got)
	}

	// Tampered signature must be rejected.
	manifest.Version = "3.0.0"
	if _, _, err := u.CheckAndApply(context.Background()); err == nil {
		t.Fatal("expected signature verification failure")
	}
}

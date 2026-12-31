package updater

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Manifest describes a signed agent release.
type Manifest struct {
	Version   string `json:"version"`
	URL       string `json:"url"`
	SHA256    string `json:"sha256"`
	Signature string `json:"signature"`
}

// SigningMessage returns the canonical bytes signed by the release Ed25519 key.
func SigningMessage(m Manifest) []byte {
	return []byte("umbra-agent-v1\n" + m.Version + "\n" + strings.ToLower(m.SHA256) + "\n" + m.URL)
}

// ParsePublicKey decodes a 32-byte Ed25519 public key from hex or base64.
func ParsePublicKey(raw string) (ed25519.PublicKey, error) {
	trimmed := strings.TrimSpace(raw)
	if b, err := hex.DecodeString(trimmed); err == nil && len(b) == ed25519.PublicKeySize {
		return ed25519.PublicKey(b), nil
	}
	if b, err := base64.StdEncoding.DecodeString(trimmed); err == nil && len(b) == ed25519.PublicKeySize {
		return ed25519.PublicKey(b), nil
	}
	return nil, errors.New("public key must be a 32-byte hex or base64 Ed25519 key")
}

// VerifyManifest verifies the Ed25519 signature over the release manifest.
func VerifyManifest(m Manifest, pub ed25519.PublicKey) error {
	if m.Version == "" || m.URL == "" || len(m.SHA256) != 64 {
		return errors.New("manifest missing required fields")
	}
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(m.Signature))
	if err != nil || len(sig) != ed25519.SignatureSize {
		return errors.New("invalid ed25519 signature encoding")
	}
	if !ed25519.Verify(pub, SigningMessage(m), sig) {
		return errors.New("ed25519 manifest signature verification failed")
	}
	return nil
}

// Updater checks, verifies, and atomically applies signed updates on persistent hosts.
type Updater struct {
	CurrentVersion string
	ManifestURL    string
	PublicKey      ed25519.PublicKey
	BinaryPath     string
	Client         *http.Client
}

// CheckAndApply downloads and replaces BinaryPath if a newer validly signed version exists.
// Returns (true, newVersion, nil) when an update was applied.
func (u *Updater) CheckAndApply(ctx context.Context) (bool, string, error) {
	client := u.Client
	if client == nil {
		client = &http.Client{Timeout: 60 * time.Second}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.ManifestURL, nil)
	if err != nil {
		return false, "", err
	}
	resp, err := client.Do(req)
	if err != nil {
		return false, "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false, "", fmt.Errorf("manifest request returned HTTP %d", resp.StatusCode)
	}

	var m Manifest
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&m); err != nil {
		return false, "", err
	}
	if err := VerifyManifest(m, u.PublicKey); err != nil {
		return false, "", err
	}
	if m.Version == u.CurrentVersion {
		return false, m.Version, nil
	}

	binReq, err := http.NewRequestWithContext(ctx, http.MethodGet, m.URL, nil)
	if err != nil {
		return false, "", err
	}
	binResp, err := client.Do(binReq)
	if err != nil {
		return false, "", err
	}
	defer binResp.Body.Close()
	if binResp.StatusCode != http.StatusOK {
		return false, "", fmt.Errorf("binary download returned HTTP %d", binResp.StatusCode)
	}

	dir := filepath.Dir(u.BinaryPath)
	tmp, err := os.CreateTemp(dir, ".ci-agent-update-*")
	if err != nil {
		return false, "", err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	hasher := sha256.New()
	if _, err := io.Copy(io.MultiWriter(tmp, hasher), binResp.Body); err != nil {
		_ = tmp.Close()
		return false, "", err
	}
	if err := tmp.Chmod(0o755); err != nil {
		_ = tmp.Close()
		return false, "", err
	}
	if err := tmp.Close(); err != nil {
		return false, "", err
	}

	gotHash := hex.EncodeToString(hasher.Sum(nil))
	if !strings.EqualFold(gotHash, m.SHA256) {
		return false, "", fmt.Errorf("binary sha256 mismatch: got %s want %s", gotHash, m.SHA256)
	}
	if err := os.Rename(tmpPath, u.BinaryPath); err != nil {
		return false, "", err
	}
	cleanup = false
	return true, m.Version, nil
}

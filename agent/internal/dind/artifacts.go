package dind

import (
	"archive/tar"
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path"
	"strings"
	"time"

	"connectrpc.com/connect"
	"github.com/bmatcuk/doublestar/v4"
	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/mount"
	"github.com/moby/moby/client"

	"umbra/agent/internal/config"
	"umbra/agent/internal/logshipper"
	runnerv1 "umbra/agent/internal/proto/runnerv1"
)

const defaultMaxInputArtifactBytes int64 = 1024 * 1024 * 1024

var errInputArtifactSizeExceeded = errors.New("input artifacts exceed size limit")

// streamArtifactToTar buffers a single downloaded artifact to a temporary file
// (keeping RAM usage constant even for multi-hundred-MB artifacts), enforces
// the remaining byte budget, and appends the entry to the destination tar.
func streamArtifactToTar(tw *tar.Writer, rel string, body io.Reader, remaining int64) (int64, error) {
	if remaining < 0 {
		remaining = 0
	}
	partFile, err := os.CreateTemp("", "umbra-in-artifact-*")
	if err != nil {
		return 0, fmt.Errorf("create temp file for input artifact %q: %w", rel, err)
	}
	defer func() {
		_ = partFile.Close()
		_ = os.Remove(partFile.Name())
	}()

	written, err := io.Copy(partFile, io.LimitReader(body, remaining+1))
	if err != nil {
		return 0, fmt.Errorf("read input artifact %q: %w", rel, err)
	}
	if written > remaining {
		return 0, errInputArtifactSizeExceeded
	}
	if _, err := partFile.Seek(0, io.SeekStart); err != nil {
		return 0, fmt.Errorf("rewind temp file for input artifact %q: %w", rel, err)
	}
	if err := tw.WriteHeader(&tar.Header{
		Name:     rel,
		Mode:     0o644,
		Size:     written,
		Typeflag: tar.TypeReg,
	}); err != nil {
		return 0, fmt.Errorf("write tar header for %q: %w", rel, err)
	}
	if written > 0 {
		if _, err := io.CopyN(tw, partFile, written); err != nil {
			return 0, fmt.Errorf("write tar body for %q: %w", rel, err)
		}
	}
	return written, nil
}

// uploadArtifactFromReader streams a single artifact out of a tar reader into
// a temporary file and uploads it with an exact Content-Length so neither agent
// memory nor the Docker CopyFromContainer stream is stalled by large files.
func uploadArtifactFromReader(
	ctx context.Context,
	httpClient *http.Client,
	uploadURL, rel, contentType string,
	src io.Reader,
	size int64,
) error {
	var body io.Reader = http.NoBody
	if size > 0 {
		partFile, err := os.CreateTemp("", "umbra-out-artifact-*")
		if err != nil {
			return fmt.Errorf("create temp file for artifact %q: %w", rel, err)
		}
		defer func() {
			_ = partFile.Close()
			_ = os.Remove(partFile.Name())
		}()

		if _, err := io.CopyN(partFile, src, size); err != nil {
			return fmt.Errorf("read artifact %q from archive: %w", rel, err)
		}
		if _, err := partFile.Seek(0, io.SeekStart); err != nil {
			return fmt.Errorf("rewind artifact %q temp file: %w", rel, err)
		}
		body = partFile
	}

	putReq, err := http.NewRequestWithContext(ctx, http.MethodPut, uploadURL, body)
	if err != nil {
		return err
	}
	putReq.ContentLength = size
	putReq.Header.Set("Content-Type", contentType)

	putResp, err := httpClient.Do(putReq)
	if err != nil {
		return fmt.Errorf("upload artifact %q: %w", rel, err)
	}
	_ = putResp.Body.Close()
	if putResp.StatusCode < 200 || putResp.StatusCode >= 300 {
		return fmt.Errorf("artifact %q upload failed with HTTP %d", rel, putResp.StatusCode)
	}
	return nil
}

// SafeInputArtifactPath ensures an incoming artifact path stays strictly inside /workspace.
func SafeInputArtifactPath(raw string) (string, bool) {
	if raw == "" || strings.HasPrefix(raw, "/") || strings.ContainsRune(raw, 0) {
		return "", false
	}
	cleaned := path.Clean(strings.TrimPrefix(raw, "./"))
	if cleaned == "." || cleaned == "" || cleaned == ".." || strings.HasPrefix(cleaned, "../") || cleaned == ".git" || strings.HasPrefix(cleaned, ".git/") {
		return "", false
	}
	return cleaned, true
}

func (e *Engine) downloadInputArtifacts(
	ctx context.Context,
	r *jobResources,
	job *runnerv1.JobAssignment,
	shipper *logshipper.Shipper,
) error {
	helperImage := e.Config.HelperImage
	if helperImage == "" {
		helperImage = config.DefaultHelperImage
	}
	if err := e.ensureImage(ctx, helperImage); err != nil {
		return err
	}

	httpClient := e.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 5 * time.Minute}
	}

	maxTotal := defaultMaxInputArtifactBytes
	if job.MaxArtifactBytes > 0 && job.MaxArtifactBytes < uint64(maxTotal) {
		maxTotal = int64(job.MaxArtifactBytes)
	}

	tmpTar, err := os.CreateTemp("", "umbra-in-artifacts-*.tar")
	if err != nil {
		return fmt.Errorf("create temp tar for input artifacts: %w", err)
	}
	defer func() {
		_ = tmpTar.Close()
		_ = os.Remove(tmpTar.Name())
	}()

	tw := tar.NewWriter(tmpTar)
	var totalBytes int64
	for _, art := range job.InputArtifacts {
		rel, ok := SafeInputArtifactPath(art.Name)
		if !ok {
			return fmt.Errorf("unsafe input artifact path %q", art.Name)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, art.DownloadUrl, nil)
		if err != nil {
			return fmt.Errorf("build download request for %q: %w", rel, err)
		}
		resp, err := httpClient.Do(req)
		if err != nil {
			return fmt.Errorf("download input artifact %q: %w", rel, err)
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			_ = resp.Body.Close()
			return fmt.Errorf("download input artifact %q returned HTTP %d", rel, resp.StatusCode)
		}

		remaining := maxTotal - totalBytes
		written, streamErr := streamArtifactToTar(tw, rel, resp.Body, remaining)
		_ = resp.Body.Close()
		if streamErr != nil {
			if errors.Is(streamErr, errInputArtifactSizeExceeded) {
				return fmt.Errorf("input artifacts exceed size limit (%d bytes)", maxTotal)
			}
			return streamErr
		}
		totalBytes += written
		_, _ = fmt.Fprintf(shipper.Writer(), "Downloaded artifact %s from job %s (%d bytes)\n", rel, art.JobName, written)
	}
	if err := tw.Close(); err != nil {
		return fmt.Errorf("close input artifacts tar: %w", err)
	}
	if _, err := tmpTar.Seek(0, io.SeekStart); err != nil {
		return fmt.Errorf("rewind input artifacts tar: %w", err)
	}

	created, err := e.Docker.ContainerCreate(ctx, client.ContainerCreateOptions{
		Name: fmt.Sprintf("in-artifacts-%s", r.jobID),
		Config: &container.Config{
			Image:  helperImage,
			Cmd:    []string{"/bin/true"},
			Labels: r.labels,
		},
		HostConfig: &container.HostConfig{
			Privileged: false,
			Mounts: []mount.Mount{
				{Type: mount.TypeVolume, Source: r.workVol, Target: "/workspace"},
			},
		},
	})
	if err != nil {
		return fmt.Errorf("create input artifact writer container: %w", err)
	}
	r.containers = append(r.containers, created.ID)

	if _, err := e.Docker.CopyToContainer(ctx, created.ID, client.CopyToContainerOptions{
		DestinationPath: "/workspace",
		Content:         tmpTar,
	}); err != nil {
		return fmt.Errorf("extract input artifacts to /workspace: %w", err)
	}
	return nil
}

// MatchArtifactPath checks if a workspace-relative path matches any configured glob.
func MatchArtifactPath(relPath string, patterns []string) bool {
	cleaned := path.Clean(strings.TrimPrefix(relPath, "/"))
	if cleaned == "." || cleaned == "" || strings.HasPrefix(cleaned, "..") || cleaned == ".git" || strings.HasPrefix(cleaned, ".git/") {
		return false
	}
	for _, pattern := range patterns {
		matched, err := doublestar.Match(pattern, cleaned)
		if err == nil && matched {
			return true
		}
	}
	return false
}

func (e *Engine) uploadArtifacts(
	ctx context.Context,
	r *jobResources,
	job *runnerv1.JobAssignment,
	createArtifact CreateArtifactUploadFunc,
	shipper *logshipper.Shipper,
) error {
	if err := e.ensureImage(ctx, e.Config.HelperImage); err != nil {
		return err
	}

	// Read workspace read-only via CopyFromContainer without executing untrusted job code.
	created, err := e.Docker.ContainerCreate(ctx, client.ContainerCreateOptions{
		Name: fmt.Sprintf("artifacts-%s", r.jobID),
		Config: &container.Config{
			Image:  e.Config.HelperImage,
			Cmd:    []string{"/bin/true"},
			Labels: r.labels,
		},
		HostConfig: &container.HostConfig{
			Privileged: false,
			Mounts: []mount.Mount{
				{Type: mount.TypeVolume, Source: r.workVol, Target: "/workspace", ReadOnly: true},
			},
		},
	})
	if err != nil {
		return fmt.Errorf("create artifact reader container: %w", err)
	}
	r.containers = append(r.containers, created.ID)

	copied, err := e.Docker.CopyFromContainer(ctx, created.ID, client.CopyFromContainerOptions{
		SourcePath: "/workspace/.",
	})
	if err != nil {
		return fmt.Errorf("copy workspace for artifacts: %w", err)
	}
	defer copied.Content.Close()

	httpClient := e.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 5 * time.Minute}
	}

	tr := tar.NewReader(copied.Content)
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fmt.Errorf("read workspace tar: %w", err)
		}
		if hdr.Typeflag != tar.TypeReg {
			continue
		}

		rel := strings.TrimPrefix(path.Clean(hdr.Name), "./")
		rel = strings.TrimPrefix(rel, "workspace/")
		if !MatchArtifactPath(rel, job.ArtifactPaths) {
			continue
		}

		contentType := mime.TypeByExtension(path.Ext(rel))
		if contentType == "" {
			contentType = "application/octet-stream"
		}

		uploadResp, err := createArtifact(ctx, connect.NewRequest(&runnerv1.CreateArtifactUploadRequest{
			JobId:       job.JobId,
			Attempt:     job.Attempt,
			Name:        rel,
			SizeBytes:   uint64(hdr.Size),
			ContentType: contentType,
		}))
		if err != nil {
			return fmt.Errorf("request artifact upload URL for %q: %w", rel, err)
		}

		if err := uploadArtifactFromReader(ctx, httpClient, uploadResp.Msg.UploadUrl, rel, contentType, tr, hdr.Size); err != nil {
			return err
		}
		_, _ = fmt.Fprintf(shipper.Writer(), "Uploaded artifact %s (%d bytes)\n", rel, hdr.Size)
	}
	return nil
}

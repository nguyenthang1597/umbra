package dind

import (
	"archive/tar"
	"bytes"
	"context"
	"fmt"
	"io"
	"mime"
	"net/http"
	"path"
	"strings"
	"time"

	"connectrpc.com/connect"
	"github.com/bmatcuk/doublestar/v4"
	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/mount"
	"github.com/moby/moby/client"

	"umbra/agent/internal/logshipper"
	runnerv1 "umbra/agent/internal/proto/runnerv1"
)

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

		data, err := io.ReadAll(io.LimitReader(tr, hdr.Size))
		if err != nil {
			return fmt.Errorf("read artifact %q from archive: %w", rel, err)
		}
		putReq, err := http.NewRequestWithContext(ctx, http.MethodPut, uploadResp.Msg.UploadUrl, bytes.NewReader(data))
		if err != nil {
			return err
		}
		putReq.ContentLength = int64(len(data))
		putReq.Header.Set("Content-Type", contentType)

		putResp, err := httpClient.Do(putReq)
		if err != nil {
			return fmt.Errorf("upload artifact %q: %w", rel, err)
		}
		_ = putResp.Body.Close()
		if putResp.StatusCode < 200 || putResp.StatusCode >= 300 {
			return fmt.Errorf("artifact %q upload failed with HTTP %d", rel, putResp.StatusCode)
		}
		_, _ = fmt.Fprintf(shipper.Writer(), "Uploaded artifact %s (%d bytes)\n", rel, len(data))
	}
	return nil
}

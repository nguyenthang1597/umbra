package dind

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"regexp"
	"sort"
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

// CacheClient exposes the workspace cache RPCs from RunnerServiceClient.
type CacheClient interface {
	ResolveCache(
		context.Context,
		*connect.Request[runnerv1.ResolveCacheRequest],
	) (*connect.Response[runnerv1.ResolveCacheResponse], error)
	CreateCacheUpload(
		context.Context,
		*connect.Request[runnerv1.CreateCacheUploadRequest],
	) (*connect.Response[runnerv1.CreateCacheUploadResponse], error)
	CommitCacheUpload(
		context.Context,
		*connect.Request[runnerv1.CommitCacheUploadRequest],
	) (*connect.Response[runnerv1.CommitCacheUploadResponse], error)
}

// CacheMeta provides template variables for cache key interpolation.
type CacheMeta struct {
	OS     string
	Arch   string
	Branch string
}

type resolvedCache struct {
	Spec       *runnerv1.JobCache
	Key        string
	ExactMatch bool
}

var (
	hashFilesExpr = regexp.MustCompile(`\$\{\{\s*hashFiles\(([^)]+)\)\s*\}\}`)
	quotedArgExpr = regexp.MustCompile(`'([^']+)'|"([^"]+)"`)
	metaVarExpr   = regexp.MustCompile(`\$\{\{\s*(os|arch|branch)\s*\}\}`)
)

func parseHashFilesPatterns(rawArgs string) []string {
	argMatches := quotedArgExpr.FindAllStringSubmatch(rawArgs, -1)
	patterns := make([]string, 0, len(argMatches))
	for _, m := range argMatches {
		if m[1] != "" {
			patterns = append(patterns, m[1])
		} else if m[2] != "" {
			patterns = append(patterns, m[2])
		}
	}
	return patterns
}

func patternSetKey(patterns []string) string {
	return strings.Join(patterns, "\x00")
}

// collectJobHashFilesPatterns extracts every unique hashFiles(...) pattern set
// referenced across a job's cache keys and restore_keys so they can all be
// evaluated in one workspace tar pass.
func collectJobHashFilesPatterns(caches []*runnerv1.JobCache) [][]string {
	seen := make(map[string]struct{})
	var sets [][]string

	scan := func(tmpl string) {
		for _, sub := range hashFilesExpr.FindAllStringSubmatch(tmpl, -1) {
			if len(sub) < 2 {
				continue
			}
			patterns := parseHashFilesPatterns(sub[1])
			if len(patterns) == 0 {
				continue
			}
			key := patternSetKey(patterns)
			if _, ok := seen[key]; ok {
				continue
			}
			seen[key] = struct{}{}
			sets = append(sets, patterns)
		}
	}

	for _, spec := range caches {
		scan(spec.Key)
		for _, rk := range spec.RestoreKeys {
			scan(rk)
		}
	}
	return sets
}

// ResolveCacheKey evaluates ${{ os }}, ${{ arch }}, ${{ branch }}, and ${{ hashFiles(...) }}.
func ResolveCacheKey(template string, meta CacheMeta, hashFn func(patterns []string) string) string {
	branch := strings.TrimPrefix(strings.TrimPrefix(meta.Branch, "refs/heads/"), "refs/tags/")
	vars := map[string]string{
		"os":     meta.OS,
		"arch":   meta.Arch,
		"branch": branch,
	}
	out := metaVarExpr.ReplaceAllStringFunc(template, func(match string) string {
		sub := metaVarExpr.FindStringSubmatch(match)
		if len(sub) < 2 {
			return ""
		}
		return vars[sub[1]]
	})
	out = hashFilesExpr.ReplaceAllStringFunc(out, func(match string) string {
		sub := hashFilesExpr.FindStringSubmatch(match)
		if len(sub) < 2 || hashFn == nil {
			return "empty"
		}
		patterns := parseHashFilesPatterns(sub[1])
		if len(patterns) == 0 {
			return "empty"
		}
		digest := hashFn(patterns)
		if digest == "" {
			return "empty"
		}
		return digest
	})
	out = strings.ReplaceAll(strings.ReplaceAll(out, "\r", ""), "\n", "")
	out = strings.TrimSpace(out)
	if len(out) > 256 {
		out = out[:256]
	}
	return out
}

// SanitizeArchiveEntryPath validates a tar entry path so extraction cannot escape /workspace or touch .git.
func SanitizeArchiveEntryPath(raw string) (string, bool) {
	if raw == "" || strings.HasPrefix(raw, "/") || strings.ContainsRune(raw, 0) {
		return "", false
	}
	cleaned := path.Clean(strings.TrimPrefix(raw, "./"))
	if cleaned == "." || cleaned == "" || cleaned == ".." || strings.HasPrefix(cleaned, "../") || cleaned == ".git" || strings.HasPrefix(cleaned, ".git/") {
		return "", false
	}
	return cleaned, true
}

// SanitizeSymlinkTarget ensures a symlink inside a cache archive resolves inside /workspace.
func SanitizeSymlinkTarget(entryPath, linkName string) bool {
	if linkName == "" || strings.HasPrefix(linkName, "/") || strings.ContainsRune(linkName, 0) {
		return false
	}
	resolved := path.Clean(path.Join(path.Dir(entryPath), linkName))
	if resolved == ".." || strings.HasPrefix(resolved, "../") || resolved == ".git" || strings.HasPrefix(resolved, ".git/") {
		return false
	}
	return true
}

// MatchCachePath checks whether a workspace-relative path matches any cache path/glob.
func MatchCachePath(relPath string, patterns []string) bool {
	cleaned, ok := SanitizeArchiveEntryPath(relPath)
	if !ok {
		return false
	}
	for _, rawPat := range patterns {
		pat := strings.TrimSuffix(path.Clean(strings.TrimPrefix(rawPat, "./")), "/")
		if pat == "" || pat == "." || strings.HasPrefix(pat, "..") {
			continue
		}
		if cleaned == pat || strings.HasPrefix(cleaned, pat+"/") {
			return true
		}
		if matched, err := doublestar.Match(pat, cleaned); err == nil && matched {
			return true
		}
	}
	return false
}

func (e *Engine) helperImage() string {
	if e.Config.HelperImage != "" {
		return e.Config.HelperImage
	}
	return config.DefaultHelperImage
}

func (e *Engine) createWorkspaceHelper(ctx context.Context, r *jobResources, suffix string, readOnly bool) (string, error) {
	img := e.helperImage()
	if err := e.ensureImage(ctx, img); err != nil {
		return "", err
	}
	created, err := e.Docker.ContainerCreate(ctx, client.ContainerCreateOptions{
		Name: fmt.Sprintf("ws-%s-%s", r.jobID, suffix),
		Config: &container.Config{
			Image:  img,
			Cmd:    []string{"/bin/true"},
			Labels: r.labels,
		},
		HostConfig: &container.HostConfig{
			Privileged: false,
			Mounts: []mount.Mount{
				{Type: mount.TypeVolume, Source: r.workVol, Target: "/workspace", ReadOnly: readOnly},
			},
		},
	})
	if err != nil {
		return "", err
	}
	r.containers = append(r.containers, created.ID)
	return created.ID, nil
}

// HashWorkspaceTar computes deterministic 16-char SHA-256 digests for all
// requested hashFiles(...) pattern sets in a single streaming pass over a
// workspace tar archive. Each matching file is hashed at most once.
func HashWorkspaceTar(tarStream io.Reader, patternSets [][]string) (map[string]string, error) {
	results := make(map[string]string, len(patternSets))
	if len(patternSets) == 0 {
		return results, nil
	}

	perSet := make([]map[string]string, len(patternSets))
	setKeys := make([]string, len(patternSets))
	for i, patterns := range patternSets {
		perSet[i] = make(map[string]string)
		setKeys[i] = patternSetKey(patterns)
	}

	tr := tar.NewReader(tarStream)
	matchedSets := make([]int, 0, len(patternSets))
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("read workspace tar for hashFiles: %w", err)
		}
		if hdr.Typeflag != tar.TypeReg {
			continue
		}
		rel := strings.TrimPrefix(strings.TrimPrefix(path.Clean(hdr.Name), "./"), "workspace/")

		matchedSets = matchedSets[:0]
		for i, patterns := range patternSets {
			if MatchCachePath(rel, patterns) {
				matchedSets = append(matchedSets, i)
			}
		}
		if len(matchedSets) == 0 {
			continue
		}

		h := sha256.New()
		if _, err := io.Copy(h, io.LimitReader(tr, hdr.Size)); err != nil {
			return nil, fmt.Errorf("hash workspace file %q: %w", rel, err)
		}
		fileDigest := hex.EncodeToString(h.Sum(nil))
		for _, idx := range matchedSets {
			perSet[idx][rel] = fileDigest
		}
	}

	for i, fileDigests := range perSet {
		if len(fileDigests) == 0 {
			results[setKeys[i]] = "empty"
			continue
		}
		keys := make([]string, 0, len(fileDigests))
		for k := range fileDigests {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		combined := sha256.New()
		for _, k := range keys {
			_, _ = combined.Write([]byte(k))
			_, _ = combined.Write([]byte{0})
			_, _ = combined.Write([]byte(fileDigests[k]))
			_, _ = combined.Write([]byte{'\n'})
		}
		results[setKeys[i]] = hex.EncodeToString(combined.Sum(nil))[:16]
	}
	return results, nil
}

func (e *Engine) hashWorkspacePatternSets(ctx context.Context, r *jobResources, patternSets [][]string) map[string]string {
	if len(patternSets) == 0 {
		return nil
	}
	helperID, err := e.createWorkspaceHelper(ctx, r, "hash", true)
	if err != nil {
		return nil
	}
	copied, err := e.Docker.CopyFromContainer(ctx, helperID, client.CopyFromContainerOptions{
		SourcePath: "/workspace/.",
	})
	if err != nil {
		return nil
	}
	defer copied.Content.Close()

	digests, err := HashWorkspaceTar(copied.Content, patternSets)
	if err != nil {
		return nil
	}
	return digests
}

func (e *Engine) restoreCaches(
	ctx context.Context,
	r *jobResources,
	job *runnerv1.JobAssignment,
	shipper *logshipper.Shipper,
) []resolvedCache {
	meta := CacheMeta{
		OS:     e.HostOS,
		Arch:   e.HostArch,
		Branch: job.Ref,
	}
	patternSets := collectJobHashFilesPatterns(job.Caches)
	digests := e.hashWorkspacePatternSets(ctx, r, patternSets)
	hashFn := func(patterns []string) string {
		if digest, ok := digests[patternSetKey(patterns)]; ok && digest != "" {
			return digest
		}
		return "empty"
	}

	httpClient := e.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 5 * time.Minute}
	}

	resolved := make([]resolvedCache, 0, len(job.Caches))
	for idx, spec := range job.Caches {
		if ctx.Err() != nil {
			break
		}
		key := ResolveCacheKey(spec.Key, meta, hashFn)
		if key == "" {
			continue
		}
		restoreKeys := make([]string, 0, len(spec.RestoreKeys))
		for _, rk := range spec.RestoreKeys {
			if resolvedRK := ResolveCacheKey(rk, meta, hashFn); resolvedRK != "" {
				restoreKeys = append(restoreKeys, resolvedRK)
			}
		}

		entry := resolvedCache{Spec: spec, Key: key}
		resp, err := e.CacheClient.ResolveCache(ctx, connect.NewRequest(&runnerv1.ResolveCacheRequest{
			JobId:       job.JobId,
			Attempt:     job.Attempt,
			Key:         key,
			RestoreKeys: restoreKeys,
		}))
		if err != nil {
			_, _ = fmt.Fprintf(shipper.Writer(), "Warning: cache lookup failed for %q: %v\n", key, err)
			resolved = append(resolved, entry)
			continue
		}
		if !resp.Msg.Hit || resp.Msg.DownloadUrl == "" {
			_, _ = fmt.Fprintf(shipper.Writer(), "Cache miss for %q\n", key)
			resolved = append(resolved, entry)
			continue
		}

		if err := e.extractCacheArchive(ctx, r, httpClient, resp.Msg.DownloadUrl, idx); err != nil {
			_, _ = fmt.Fprintf(shipper.Writer(), "Warning: failed to restore cache %q: %v\n", resp.Msg.MatchedKey, err)
			resolved = append(resolved, entry)
			continue
		}
		entry.ExactMatch = resp.Msg.ExactMatch
		_, _ = fmt.Fprintf(shipper.Writer(), "Restored cache %q (exact=%v, %d bytes)\n", resp.Msg.MatchedKey, resp.Msg.ExactMatch, resp.Msg.SizeBytes)
		resolved = append(resolved, entry)
	}
	return resolved
}

func (e *Engine) extractCacheArchive(
	ctx context.Context,
	r *jobResources,
	httpClient *http.Client,
	downloadURL string,
	idx int,
) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, downloadURL, nil)
	if err != nil {
		return err
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("cache download HTTP %d", resp.StatusCode)
	}

	gzr, err := gzip.NewReader(resp.Body)
	if err != nil {
		return fmt.Errorf("open gzip stream: %w", err)
	}
	defer gzr.Close()

	cleanTar, err := os.CreateTemp("", "umbra-cache-restore-*.tar")
	if err != nil {
		return err
	}
	defer func() {
		_ = cleanTar.Close()
		_ = os.Remove(cleanTar.Name())
	}()

	tr := tar.NewReader(gzr)
	tw := tar.NewWriter(cleanTar)
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fmt.Errorf("read cache tar: %w", err)
		}
		rel, ok := SanitizeArchiveEntryPath(hdr.Name)
		if !ok {
			continue
		}
		switch hdr.Typeflag {
		case tar.TypeDir, tar.TypeReg:
			// Safe regular file or directory.
		case tar.TypeSymlink:
			if !SanitizeSymlinkTarget(rel, hdr.Linkname) {
				continue
			}
		default:
			// Skip device nodes, FIFOs, hardlinks, etc.
			continue
		}

		outHdr := &tar.Header{
			Name:     rel,
			Mode:     hdr.Mode,
			Size:     hdr.Size,
			ModTime:  hdr.ModTime,
			Typeflag: hdr.Typeflag,
			Linkname: hdr.Linkname,
		}
		if err := tw.WriteHeader(outHdr); err != nil {
			return err
		}
		if hdr.Typeflag == tar.TypeReg && hdr.Size > 0 {
			if _, err := io.CopyN(tw, tr, hdr.Size); err != nil {
				return err
			}
		}
	}
	if err := tw.Close(); err != nil {
		return err
	}
	if _, err := cleanTar.Seek(0, io.SeekStart); err != nil {
		return err
	}

	helperID, err := e.createWorkspaceHelper(ctx, r, fmt.Sprintf("cache-in-%d", idx), false)
	if err != nil {
		return err
	}
	_, err = e.Docker.CopyToContainer(ctx, helperID, client.CopyToContainerOptions{
		DestinationPath: "/workspace",
		Content:         cleanTar,
	})
	return err
}

func (e *Engine) saveCaches(
	ctx context.Context,
	r *jobResources,
	job *runnerv1.JobAssignment,
	resolved []resolvedCache,
	shipper *logshipper.Shipper,
) {
	httpClient := e.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 5 * time.Minute}
	}

	for idx, entry := range resolved {
		if ctx.Err() != nil {
			return
		}
		if entry.ExactMatch {
			_, _ = fmt.Fprintf(shipper.Writer(), "Cache %q already up to date (exact hit); skipping upload.\n", entry.Key)
			continue
		}
		if err := e.saveSingleCache(ctx, r, job, entry, idx, httpClient, shipper); err != nil {
			_, _ = fmt.Fprintf(shipper.Writer(), "Warning: failed to save cache %q: %v\n", entry.Key, err)
		}
	}
}

func (e *Engine) saveSingleCache(
	ctx context.Context,
	r *jobResources,
	job *runnerv1.JobAssignment,
	entry resolvedCache,
	idx int,
	httpClient *http.Client,
	shipper *logshipper.Shipper,
) error {
	helperID, err := e.createWorkspaceHelper(ctx, r, fmt.Sprintf("cache-out-%d", idx), true)
	if err != nil {
		return err
	}
	copied, err := e.Docker.CopyFromContainer(ctx, helperID, client.CopyFromContainerOptions{
		SourcePath: "/workspace/.",
	})
	if err != nil {
		return fmt.Errorf("copy workspace for cache: %w", err)
	}
	defer copied.Content.Close()

	tmpFile, err := os.CreateTemp("", "umbra-cache-save-*.tar.gz")
	if err != nil {
		return err
	}
	defer func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpFile.Name())
	}()

	gzw := gzip.NewWriter(tmpFile)
	tw := tar.NewWriter(gzw)
	tr := tar.NewReader(copied.Content)
	matchedEntries := 0
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fmt.Errorf("read workspace tar: %w", err)
		}
		rel := strings.TrimPrefix(strings.TrimPrefix(path.Clean(hdr.Name), "./"), "workspace/")
		if !MatchCachePath(rel, entry.Spec.Paths) {
			continue
		}
		switch hdr.Typeflag {
		case tar.TypeDir, tar.TypeReg:
		case tar.TypeSymlink:
			if !SanitizeSymlinkTarget(rel, hdr.Linkname) {
				continue
			}
		default:
			continue
		}

		outHdr := &tar.Header{
			Name:     rel,
			Mode:     hdr.Mode,
			Size:     hdr.Size,
			ModTime:  hdr.ModTime,
			Typeflag: hdr.Typeflag,
			Linkname: hdr.Linkname,
		}
		if err := tw.WriteHeader(outHdr); err != nil {
			return err
		}
		if hdr.Typeflag == tar.TypeReg && hdr.Size > 0 {
			if _, err := io.CopyN(tw, tr, hdr.Size); err != nil {
				return err
			}
		}
		matchedEntries++
	}
	if err := tw.Close(); err != nil {
		return err
	}
	if err := gzw.Close(); err != nil {
		return err
	}
	if matchedEntries == 0 {
		_, _ = fmt.Fprintf(shipper.Writer(), "No files matched cache paths for %q; skipping save.\n", entry.Key)
		return nil
	}

	info, err := tmpFile.Stat()
	if err != nil {
		return err
	}
	sizeBytes := info.Size()

	createResp, err := e.CacheClient.CreateCacheUpload(ctx, connect.NewRequest(&runnerv1.CreateCacheUploadRequest{
		JobId:     job.JobId,
		Attempt:   job.Attempt,
		Key:       entry.Key,
		SizeBytes: uint64(sizeBytes),
	}))
	if err != nil {
		return err
	}
	if createResp.Msg.SkipAlreadyExists {
		_, _ = fmt.Fprintf(shipper.Writer(), "Cache %q already exists remotely; skipping upload.\n", entry.Key)
		return nil
	}

	if _, err := tmpFile.Seek(0, io.SeekStart); err != nil {
		return err
	}
	putReq, err := http.NewRequestWithContext(ctx, http.MethodPut, createResp.Msg.UploadUrl, tmpFile)
	if err != nil {
		return err
	}
	putReq.ContentLength = sizeBytes
	putReq.Header.Set("Content-Type", "application/gzip")
	putResp, err := httpClient.Do(putReq)
	if err != nil {
		return err
	}
	_ = putResp.Body.Close()
	if putResp.StatusCode < 200 || putResp.StatusCode >= 300 {
		return fmt.Errorf("cache upload HTTP %d", putResp.StatusCode)
	}

	if _, err := e.CacheClient.CommitCacheUpload(ctx, connect.NewRequest(&runnerv1.CommitCacheUploadRequest{
		JobId:     job.JobId,
		Attempt:   job.Attempt,
		CacheId:   createResp.Msg.CacheId,
		SizeBytes: uint64(sizeBytes),
	})); err != nil {
		return err
	}
	_, _ = fmt.Fprintf(shipper.Writer(), "Saved cache %q (%d bytes)\n", entry.Key, sizeBytes)
	return nil
}

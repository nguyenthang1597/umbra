package dind

import (
	"context"
	"log/slog"

	"github.com/moby/moby/client"
)

// JanitorReport counts orphaned resources removed on startup or while idle.
type JanitorReport struct {
	Containers int
	Networks   int
	Volumes    int
}

// CleanupOrphans removes any ci.managed=true containers, networks, and volumes
// belonging to this runner that were left behind by a previous crash.
func CleanupOrphans(ctx context.Context, docker *client.Client, runnerID string, logger *slog.Logger) (JanitorReport, error) {
	var report JanitorReport
	f := make(client.Filters).Add("label", LabelManaged+"=true")
	if runnerID != "" {
		f = f.Add("label", LabelRunnerID+"="+runnerID)
	}

	containers, err := docker.ContainerList(ctx, client.ContainerListOptions{
		All:     true,
		Filters: f,
	})
	if err != nil {
		return report, err
	}
	for _, c := range containers.Items {
		if _, err := docker.ContainerRemove(ctx, c.ID, client.ContainerRemoveOptions{
			Force:         true,
			RemoveVolumes: true,
		}); err == nil {
			report.Containers++
		}
	}

	networks, err := docker.NetworkList(ctx, client.NetworkListOptions{Filters: f})
	if err != nil {
		return report, err
	}
	for _, n := range networks.Items {
		if _, err := docker.NetworkRemove(ctx, n.ID, client.NetworkRemoveOptions{}); err == nil {
			report.Networks++
		}
	}

	volumes, err := docker.VolumeList(ctx, client.VolumeListOptions{Filters: f})
	if err != nil {
		return report, err
	}
	for _, v := range volumes.Items {
		if _, err := docker.VolumeRemove(ctx, v.Name, client.VolumeRemoveOptions{Force: true}); err == nil {
			report.Volumes++
		}
	}

	if logger != nil && (report.Containers > 0 || report.Networks > 0 || report.Volumes > 0) {
		logger.Info("orphan janitor cleaned leftover job resources",
			"containers", report.Containers,
			"networks", report.Networks,
			"volumes", report.Volumes,
		)
	}
	return report, nil
}

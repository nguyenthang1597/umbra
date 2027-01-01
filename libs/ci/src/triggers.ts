import {
  projects,
  scmInstallations,
  webhookDeliveries,
} from "@libs/database/schema";
import { and, eq, isNull, or, sql } from "drizzle-orm";

import type { Database } from "./transitions";

import {
  hasPathFilters,
  parsePipelineFile,
  shouldTriggerPipeline,
} from "./pipeline-file";
import { createPipeline } from "./pipelines";
import { fullNameOf, type Repository, type Scm } from "./scm";

export type ManualTrigger =
  | {
      ok: true;
      pipelineId: string;
      error: string | undefined;
      queued: string[];
    }
  | {
      ok: false;
      reason:
        | "project_not_found"
        | "installation_suspended"
        | "ref_not_found"
        | "no_pipeline_file";
    };

/**
 * Runs a branch or tag of the project's own repository, with its secrets. It
 * takes no commit or file from the caller: either could name untrusted code.
 */
export const triggerManually = async (
  db: Database,
  scm: Scm,
  input: {
    organizationId: string;
    projectId: string;
    userId: string;
    /** `refs/heads/…` or `refs/tags/…`; the default branch if omitted. */
    ref?: string;
  },
): Promise<ManualTrigger> => {
  const { organizationId, projectId } = input;
  const [found] = await db
    .select({
      installationId: scmInstallations.installationId,
      project: projects,
      suspendedAt: scmInstallations.suspendedAt,
    })
    .from(projects)
    .innerJoin(
      scmInstallations,
      eq(scmInstallations.id, projects.scmInstallationId),
    )
    .where(
      and(
        eq(projects.id, projectId),
        eq(projects.organizationId, organizationId),
      ),
    );
  if (!found?.project.repositoryId) {
    return { ok: false, reason: "project_not_found" };
  }
  if (found.suspendedAt !== null) {
    return { ok: false, reason: "installation_suspended" };
  }

  const repository: Repository = {
    fullName: fullNameOf(found.project.repoUrl),
    installationId: found.installationId,
    repositoryId: found.project.repositoryId,
  };
  const ref = input.ref ?? `refs/heads/${found.project.defaultBranch}`;
  const commitSha = await scm.resolveRef(repository, ref);
  if (!commitSha) {
    return { ok: false, reason: "ref_not_found" };
  }
  const source = await scm.readPipelineFile(repository, commitSha);
  if (source === null) {
    return { ok: false, reason: "no_pipeline_file" };
  }

  const { pipelineId, error, queued } = await createPipeline(db, {
    commitSha,
    organizationId,
    projectId,
    ref,
    source,
    triggerType: "manual",
    triggeredByUserId: input.userId,
    trust: "trusted",
  });
  return { error, ok: true, pipelineId, queued };
};

export interface RepositoryEvent extends Repository {
  baseBranch?: string;
  changedFiles?: string[];
  commitSha: string;
  ref: string;
  triggerType: "push" | "pull_request";
  trust: "trusted" | "untrusted";
  pullRequestNumber?: number;
}

export interface Delivery {
  deliveryId: string;
  bodyHash: string;
}

/**
 * Creates a pipeline in every project that tracks the repository. The caller
 * must have verified the delivery's signature. A delivery is recorded only
 * together with its pipelines, so one that failed can be redelivered.
 */
export const handleRepositoryEvent = async (
  db: Database,
  scm: Scm,
  { deliveryId, bodyHash }: Delivery,
  event: RepositoryEvent,
) => {
  const duplicate = {
    pipelineIds: [] as string[],
    queuedOrganizations: [] as string[],
    status: "duplicate",
  };
  const seen = await db
    .select({ id: webhookDeliveries.deliveryId })
    .from(webhookDeliveries)
    .where(
      or(
        eq(webhookDeliveries.deliveryId, deliveryId),
        eq(webhookDeliveries.bodyHash, bodyHash),
      ),
    );
  if (seen.length > 0) {
    return duplicate;
  }

  const tracked = await db
    .select({
      organizationId: projects.organizationId,
      projectId: projects.id,
    })
    .from(projects)
    .innerJoin(
      scmInstallations,
      eq(scmInstallations.id, projects.scmInstallationId),
    )
    .where(
      and(
        eq(scmInstallations.installationId, event.installationId),
        eq(projects.repositoryId, event.repositoryId),
        isNull(scmInstallations.suspendedAt),
      ),
    );
  // Read before the transaction: it goes over the network.
  const source =
    tracked.length > 0
      ? await scm.readPipelineFile(event, event.commitSha)
      : null;
  if (source === null) {
    return {
      pipelineIds: [] as string[],
      queuedOrganizations: [] as string[],
      status: "ignored",
    };
  }

  const parsed = parsePipelineFile(source);
  if (parsed.ok && parsed.on) {
    let { changedFiles } = event;
    if (
      event.triggerType === "pull_request" &&
      changedFiles === undefined &&
      event.pullRequestNumber &&
      hasPathFilters(parsed.on, "pull_request") &&
      scm.listPullRequestFiles
    ) {
      changedFiles =
        (await scm.listPullRequestFiles(event, event.pullRequestNumber)) ??
        undefined;
    }
    if (
      !shouldTriggerPipeline(parsed.on, {
        baseBranch: event.baseBranch,
        changedFiles,
        ref: event.ref,
        triggerType: event.triggerType,
      })
    ) {
      return db.transaction(async (tx) => {
        const recorded = await tx
          .insert(webhookDeliveries)
          .values({
            bodyHash,
            deliveryId,
            event: `${event.triggerType}:filtered`,
          })
          .onConflictDoNothing()
          .returning();
        if (recorded.length === 0) {
          return duplicate;
        }
        return {
          pipelineIds: [] as string[],
          queuedOrganizations: [] as string[],
          status: "filtered",
        };
      });
    }
  }

  return db.transaction(async (tx) => {
    const recorded = await tx
      .insert(webhookDeliveries)
      .values({ bodyHash, deliveryId, event: event.triggerType })
      .onConflictDoNothing()
      .returning();
    if (recorded.length === 0) {
      return duplicate;
    }

    const pipelineIds: string[] = [];
    const queuedOrganizations = new Set<string>();
    for (const project of tracked) {
      const { pipelineId, queued } = await createPipeline(tx, {
        ...project,
        commitSha: event.commitSha,
        pullRequestNumber: event.pullRequestNumber,
        ref: event.ref,
        source,
        triggerType: event.triggerType,
        trust: event.trust,
      });
      pipelineIds.push(pipelineId);
      if (queued.length > 0) {
        queuedOrganizations.add(project.organizationId);
      }
    }
    return {
      pipelineIds,
      queuedOrganizations: [...queuedOrganizations],
      status: "created",
    };
  });
};

export interface InstallationEvent {
  action: "deleted" | "suspend" | "unsuspend";
  installationId: number;
}

/**
 * Handles GitHub App installation lifecycle events (uninstall, suspend,
 * unsuspend) with replay protection. Uninstalling detaches projects while
 * keeping historical pipelines and artifacts intact.
 */
export const handleInstallationEvent = async (
  db: Database,
  { deliveryId, bodyHash }: Delivery,
  event: InstallationEvent,
) => {
  const seen = await db
    .select({ id: webhookDeliveries.deliveryId })
    .from(webhookDeliveries)
    .where(
      or(
        eq(webhookDeliveries.deliveryId, deliveryId),
        eq(webhookDeliveries.bodyHash, bodyHash),
      ),
    );
  if (seen.length > 0) {
    return { status: "duplicate" as const };
  }

  return db.transaction(async (tx) => {
    const recorded = await tx
      .insert(webhookDeliveries)
      .values({ bodyHash, deliveryId, event: `installation.${event.action}` })
      .onConflictDoNothing()
      .returning();
    if (recorded.length === 0) {
      return { status: "duplicate" as const };
    }

    const linked = await tx
      .select({
        id: scmInstallations.id,
        organizationId: scmInstallations.organizationId,
      })
      .from(scmInstallations)
      .where(eq(scmInstallations.installationId, event.installationId));
    if (linked.length === 0) {
      return { status: "ignored" as const };
    }

    if (event.action === "deleted") {
      for (const installation of linked) {
        await tx
          .update(projects)
          .set({ scmInstallationId: null, updatedAt: sql`now()` })
          .where(
            and(
              eq(projects.organizationId, installation.organizationId),
              eq(projects.scmInstallationId, installation.id),
            ),
          );
      }
      await tx
        .delete(scmInstallations)
        .where(eq(scmInstallations.installationId, event.installationId));
      return { status: "uninstalled" as const };
    }

    await tx
      .update(scmInstallations)
      .set({
        suspendedAt: event.action === "suspend" ? sql`now()` : null,
      })
      .where(eq(scmInstallations.installationId, event.installationId));
    return {
      status:
        event.action === "suspend"
          ? ("suspended" as const)
          : ("unsuspended" as const),
    };
  });
};

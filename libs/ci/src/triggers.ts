import {
  projects,
  scmInstallations,
  webhookDeliveries,
} from "@libs/database/schema";
import { and, eq, or } from "drizzle-orm";

import type { Database } from "./transitions";

import { createPipeline } from "./pipelines";
import { fullNameOf, type Repository, type Scm } from "./scm";

export type ManualTrigger =
  | { ok: true; pipelineId: string; error: string | undefined }
  | {
      ok: false;
      reason: "project_not_found" | "ref_not_found" | "no_pipeline_file";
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

  const { pipelineId, error } = await createPipeline(db, {
    commitSha,
    organizationId,
    projectId,
    ref,
    source,
    triggerType: "manual",
    triggeredByUserId: input.userId,
    trust: "trusted",
  });
  return { error, ok: true, pipelineId };
};

export interface RepositoryEvent extends Repository {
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
  const duplicate = { pipelineIds: [] as string[], status: "duplicate" };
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
      ),
    );
  // Read before the transaction: it goes over the network.
  const source =
    tracked.length > 0
      ? await scm.readPipelineFile(event, event.commitSha)
      : null;
  if (source === null) {
    return { pipelineIds: [] as string[], status: "ignored" };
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
    for (const project of tracked) {
      const { pipelineId } = await createPipeline(tx, {
        ...project,
        commitSha: event.commitSha,
        pullRequestNumber: event.pullRequestNumber,
        ref: event.ref,
        source,
        triggerType: event.triggerType,
        trust: event.trust,
      });
      pipelineIds.push(pipelineId);
    }
    return { pipelineIds, status: "created" };
  });
};

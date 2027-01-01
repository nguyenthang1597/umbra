import type { InstallationEvent, RepositoryEvent } from "@libs/ci";

import { createHmac, timingSafeEqual } from "node:crypto";
import z from "zod";

export const verifySignature = (
  rawBody: string,
  header: string | null | undefined,
  secret: string,
) => {
  const expected = Buffer.from(
    `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`,
  );
  const actual = Buffer.from(header ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const repository = z.object({ full_name: z.string(), id: z.number() });
const installation = z.object({ id: z.number() });

const PushCommitSchema = z.object({
  added: z.array(z.string()).default([]),
  modified: z.array(z.string()).default([]),
  removed: z.array(z.string()).default([]),
});

const PushSchema = z.object({
  commits: z.array(PushCommitSchema).optional(),
  deleted: z.boolean(),
  // For an annotated tag `after` is the tag object; this is the commit.
  head_commit: z.object({ id: sha }).nullable(),
  installation,
  ref: z.string().regex(/^refs\/(heads|tags)\/./),
  repository,
});

const PullRequestSchema = z.object({
  action: z.string(),
  installation,
  pull_request: z.object({
    base: z.object({ ref: z.string().min(1) }).optional(),
    head: z.object({
      // Null once the fork is deleted.
      repo: z.object({ id: z.number() }).nullable(),
      sha,
    }),
    number: z.number().int().positive(),
  }),
  repository,
});

const PULL_REQUEST_ACTIONS = new Set(["opened", "reopened", "synchronize"]);

const InstallationEventSchema = z.object({
  action: z.enum(["deleted", "suspend", "unsuspend"]),
  installation,
});

/** Parses GitHub `installation` lifecycle webhooks (uninstalled, suspended, unsuspended). */
export const toInstallationEvent = (
  eventName: string | null | undefined,
  payload: unknown,
): InstallationEvent | null => {
  if (eventName !== "installation") {
    return null;
  }
  const event = InstallationEventSchema.safeParse(payload).data;
  if (!event) {
    return null;
  }
  return {
    action: event.action,
    installationId: event.installation.id,
  };
};

const target = (value: {
  installation: { id: number };
  repository: { id: number; full_name: string };
}) => ({
  fullName: value.repository.full_name,
  installationId: value.installation.id,
  repositoryId: value.repository.id,
});

/**
 * Null for deliveries that should not run anything. Call only with a payload
 * whose signature was verified.
 */
export const toRepositoryEvent = (
  eventName: string | null | undefined,
  payload: unknown,
): RepositoryEvent | null => {
  if (eventName === "push") {
    const push = PushSchema.safeParse(payload).data;
    if (!push || push.deleted || !push.head_commit) {
      return null;
    }
    const changedFiles = push.commits
      ? [
          ...new Set(
            push.commits.flatMap((commit) => [
              ...commit.added,
              ...commit.modified,
              ...commit.removed,
            ]),
          ),
        ]
      : undefined;
    return {
      ...target(push),
      ...(changedFiles && changedFiles.length > 0 ? { changedFiles } : {}),
      commitSha: push.head_commit.id,
      ref: push.ref,
      triggerType: "push",
      // Only someone with write access can push.
      trust: "trusted",
    };
  }

  if (eventName === "pull_request") {
    const event = PullRequestSchema.safeParse(payload).data;
    if (!event || !PULL_REQUEST_ACTIONS.has(event.action)) {
      return null;
    }
    const { base, head, number } = event.pull_request;
    // A branch of the repository itself already ran on push.
    if (head.repo?.id === event.repository.id) {
      return null;
    }
    return {
      ...target(event),
      ...(base?.ref ? { baseBranch: base.ref } : {}),
      commitSha: head.sha,
      pullRequestNumber: number,
      ref: `refs/pull/${number}/head`,
      triggerType: "pull_request",
      trust: "untrusted",
    };
  }

  return null;
};

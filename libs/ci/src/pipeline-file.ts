import type {
  JobCacheSpec,
  JobServiceSpec,
  JobSpec,
  StepCondition,
} from "@libs/database/schema";

import { parse } from "yaml";
import z from "zod";

const MAX_FILE_BYTES = 256 * 1024;
// Aliases can repeat one large value many times over.
const MAX_STORED_BYTES = 1024 * 1024;
const MAX_JOBS = 100;
const RESERVED_SERVICE_NAMES = new Set(["localhost", "docker", "dind"]);

const jobName = z.string().regex(/^[A-Za-z0-9][\w-]{0,63}$/);
const globList = z.array(z.string().min(1).max(256)).min(1).max(50);

const pushTrigger = z.strictObject({
  branches: globList.optional(),
  branches_ignore: globList.optional(),
  paths: globList.optional(),
  paths_ignore: globList.optional(),
  tags: globList.optional(),
  tags_ignore: globList.optional(),
});

const pullRequestTrigger = z.strictObject({
  branches: globList.optional(),
  branches_ignore: globList.optional(),
  paths: globList.optional(),
  paths_ignore: globList.optional(),
});

const triggersSchema = z.strictObject({
  pull_request: pullRequestTrigger.optional(),
  push: pushTrigger.optional(),
});

const concurrencySchema = z.strictObject({
  cancel_in_progress: z.boolean().default(false),
  group: z.string().min(1).max(200).optional(),
});

const relativeWorkspacePath = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (path) => !path.startsWith("/") && !path.split("/").includes(".."),
    "must stay inside the workspace",
  );

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);

const envMap = z
  .record(envName, z.string().max(4096))
  .refine(
    (obj) =>
      Object.keys(obj).every(
        (key) => !key.startsWith("UMBRA_") && !key.startsWith("DOCKER_"),
      ),
    "cannot override reserved UMBRA_* or DOCKER_* variables",
  )
  .refine((obj) => Object.keys(obj).length <= 64, "at most 64 env entries");

const serviceName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);

const serviceSchema = z.strictObject({
  command: z.array(z.string().max(1024)).max(32).optional(),
  env: envMap.optional(),
  image: z.string().max(255).regex(/^\S+$/),
  ports: z.array(z.int().min(1).max(65_535)).max(16).optional(),
});

const servicesMap = z
  .record(serviceName, serviceSchema)
  .refine(
    (obj) =>
      Object.keys(obj).every(
        (key) => !RESERVED_SERVICE_NAMES.has(key) && !key.startsWith("dind-"),
      ),
    "service name cannot use reserved DNS names (localhost, docker, dind)",
  )
  .refine((obj) => Object.keys(obj).length <= 5, "at most 5 services per job");

const stepCondition = z.enum(["on_success", "on_failure", "always"]);

const cacheKeyString = z
  .string()
  .min(1)
  .max(256)
  .refine((val) => !/[\r\n]/.test(val), "cache key cannot contain newlines");

const cacheSchema = z.strictObject({
  key: cacheKeyString,
  paths: z.array(relativeWorkspacePath).min(1).max(20),
  restore_keys: z.array(cacheKeyString).max(10).optional(),
});

const step = z.strictObject({
  env: envMap.optional(),
  image: z.string().max(255).regex(/^\S+$/),
  name: z.string().min(1).max(100),
  run: z.string().min(1),
  when: stepCondition.optional(),
  workdir: relativeWorkspacePath.optional(),
});

const job = z.strictObject({
  artifacts: z
    .strictObject({ paths: z.array(relativeWorkspacePath).max(100) })
    .optional(),
  cache: z.array(cacheSchema).max(5).optional(),
  download_artifacts: z
    .union([z.boolean(), z.array(jobName).max(MAX_JOBS)])
    .optional(),
  env: envMap.optional(),
  needs: z.array(jobName).max(MAX_JOBS).default([]),
  runs_on: z
    .array(
      z
        .string()
        .max(64)
        .regex(/^[a-z0-9_.-]+(:[a-z0-9_.-]+)?$/),
    )
    .max(20)
    .default([]),
  secrets: z
    .array(z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/))
    .max(100)
    .default([]),
  services: servicesMap.optional(),
  steps: z.array(step).min(1).max(100),
  timeout_minutes: z
    .int()
    .positive()
    .max(24 * 60)
    .optional(),
  workdir: relativeWorkspacePath.optional(),
});

const pipelineFile = z.strictObject({
  concurrency: concurrencySchema.optional(),
  jobs: z.record(jobName, job),
  on: triggersSchema.optional(),
  version: z.literal(1),
});

export type PushTriggerFilter = z.infer<typeof pushTrigger>;
export type PullRequestTriggerFilter = z.infer<typeof pullRequestTrigger>;
export type PipelineTriggers = z.infer<typeof triggersSchema>;

export interface PipelineConcurrency {
  group?: string;
  cancelInProgress: boolean;
}

export interface ParsedJob {
  name: string;
  needs: string[];
  requiredTags: string[];
  timeoutSeconds: number | undefined;
  spec: JobSpec;
}

export type ParseResult =
  | {
      ok: true;
      jobs: ParsedJob[];
      on?: PipelineTriggers;
      concurrency?: PipelineConcurrency;
    }
  | { ok: false; error: string };

const escapeRegex = (char: string) =>
  /[\\^$+?.()|[\]{}]/.test(char) ? `\\${char}` : char;

/** Matches a ref or repository-relative path against a glob (`*`, `**`, `?`). */
export const matchesGlob = (pattern: string, value: string): boolean => {
  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          regex += "(?:.*/)?";
        } else {
          regex += ".*";
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += escapeRegex(ch);
    }
  }
  regex += "$";
  return new RegExp(regex).test(value);
};

const matchesAny = (patterns: string[], value: string) =>
  patterns.some((pattern) => matchesGlob(pattern, value));

const passesIncludeExclude = (
  value: string,
  include?: string[],
  exclude?: string[],
) => {
  if (include && !matchesAny(include, value)) {
    return false;
  }
  if (exclude && matchesAny(exclude, value)) {
    return false;
  }
  return true;
};

const passesPathFilters = (
  changedFiles: string[] | undefined,
  paths?: string[],
  pathsIgnore?: string[],
) => {
  if (!paths && !pathsIgnore) {
    return true;
  }
  // Fail open if the SCM payload did not provide a changed-file list.
  if (!changedFiles || changedFiles.length === 0) {
    return true;
  }
  if (paths && !changedFiles.some((file) => matchesAny(paths, file))) {
    return false;
  }
  if (
    pathsIgnore &&
    changedFiles.every((file) => matchesAny(pathsIgnore, file))
  ) {
    return false;
  }
  return true;
};

export const hasPathFilters = (
  on: PipelineTriggers | undefined,
  triggerType: "push" | "pull_request",
): boolean => {
  const filter = triggerType === "push" ? on?.push : on?.pull_request;
  return Boolean(filter?.paths?.length || filter?.paths_ignore?.length);
};

export interface TriggerEvaluationInput {
  triggerType: "manual" | "push" | "pull_request";
  ref: string;
  baseBranch?: string;
  changedFiles?: string[];
}

const matchesPushTrigger = (
  filter: PushTriggerFilter,
  event: TriggerEvaluationInput,
): boolean => {
  if (event.ref.startsWith("refs/tags/")) {
    const tag = event.ref.slice("refs/tags/".length);
    const hasBranchFilter = Boolean(filter.branches || filter.branches_ignore);
    const hasTagFilter = Boolean(filter.tags || filter.tags_ignore);
    if (hasBranchFilter && !hasTagFilter) {
      return false;
    }
    return passesIncludeExclude(tag, filter.tags, filter.tags_ignore);
  }

  if (event.ref.startsWith("refs/heads/")) {
    const branch = event.ref.slice("refs/heads/".length);
    const hasBranchFilter = Boolean(filter.branches || filter.branches_ignore);
    const hasTagFilter = Boolean(filter.tags || filter.tags_ignore);
    if (hasTagFilter && !hasBranchFilter) {
      return false;
    }
    if (!passesIncludeExclude(branch, filter.branches, filter.branches_ignore)) {
      return false;
    }
    return passesPathFilters(
      event.changedFiles,
      filter.paths,
      filter.paths_ignore,
    );
  }

  return false;
};

export const shouldTriggerPipeline = (
  on: PipelineTriggers | undefined,
  event: TriggerEvaluationInput,
): boolean => {
  if (!on || event.triggerType === "manual") {
    return true;
  }
  if (event.triggerType === "push") {
    return on.push ? matchesPushTrigger(on.push, event) : false;
  }
  const prFilter = on.pull_request;
  if (!prFilter) {
    return false;
  }
  if (
    event.baseBranch &&
    !passesIncludeExclude(
      event.baseBranch,
      prFilter.branches,
      prFilter.branches_ignore,
    )
  ) {
    return false;
  }
  return passesPathFilters(
    event.changedFiles,
    prFilter.paths,
    prFilter.paths_ignore,
  );
};

export interface ConcurrencyContext {
  ref: string;
  triggerType: "manual" | "push" | "pull_request";
  trust: "trusted" | "untrusted";
  pullRequestNumber?: number | null;
}

const stripRefPrefix = (ref: string) =>
  ref.replace(/^refs\/(heads|tags)\//, "");

/**
 * Resolves the effective concurrency group key for a pipeline. Untrusted PR
 * runs are always namespaced to their own PR number so a fork PR cannot cancel
 * trusted branch builds or other PRs.
 */
export const resolveConcurrencyGroup = (
  concurrency: PipelineConcurrency | undefined,
  context: ConcurrencyContext,
): string | undefined => {
  if (!concurrency) {
    return undefined;
  }
  const defaultGroup =
    context.triggerType === "pull_request" && context.pullRequestNumber
      ? `pr-${context.pullRequestNumber}`
      : `ref-${context.ref}`;
  const vars: Record<string, string> = {
    branch: stripRefPrefix(context.ref),
    pr: String(context.pullRequestNumber ?? ""),
    ref: context.ref,
    trigger: context.triggerType,
  };
  const raw = concurrency.group
    ? concurrency.group
        .replaceAll(
          /\$\{\{\s*(ref|branch|pr|trigger)\s*\}\}/g,
          (_match, key: string) => vars[key] ?? "",
        )
        .trim()
    : defaultGroup;
  const resolved = (raw || defaultGroup).slice(0, 200);
  if (context.trust === "untrusted") {
    return `untrusted:pr-${context.pullRequestNumber ?? "unknown"}:${resolved}`.slice(
      0,
      240,
    );
  }
  return resolved;
};

const fail = (error: string): ParseResult => ({ error, ok: false });

/** Returns the names of jobs that are on, or wait for, a dependency cycle. */
const findBlocked = (jobs: ParsedJob[]): string[] => {
  const waiting = new Map(jobs.map((item) => [item.name, item.needs]));
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const [name, needs] of waiting) {
      if (needs.every((need) => !waiting.has(need))) {
        waiting.delete(name);
        progressed = true;
      }
    }
  }
  return [...waiting.keys()];
};

export const parsePipelineFile = (source: string): ParseResult => {
  if (Buffer.byteLength(source) > MAX_FILE_BYTES) {
    return fail("Pipeline file is larger than 256 KB");
  }

  let document: unknown;
  try {
    // Rejects duplicate keys and limits alias expansion.
    document = parse(source);
  } catch (error) {
    return fail(`Invalid YAML: ${(error as Error).message}`);
  }

  const result = pipelineFile.safeParse(document);
  if (!result.success) {
    return fail(z.prettifyError(result.error));
  }

  const jobs = Object.entries(result.data.jobs).map(([name, value]) => {
    const services: JobServiceSpec[] | undefined = value.services
      ? Object.entries(value.services).map(([svcName, svc]) => {
          const entry: JobServiceSpec = { image: svc.image, name: svcName };
          if (svc.command) {
            entry.command = svc.command;
          }
          if (svc.env && Object.keys(svc.env).length > 0) {
            entry.env = svc.env;
          }
          if (svc.ports && svc.ports.length > 0) {
            entry.ports = [...new Set(svc.ports)];
          }
          return entry;
        })
      : undefined;

    const caches: JobCacheSpec[] | undefined = value.cache?.map((entry) => {
      const normalized: JobCacheSpec = {
        key: entry.key,
        paths: [...new Set(entry.paths)],
      };
      if (entry.restore_keys && entry.restore_keys.length > 0) {
        normalized.restoreKeys = [...new Set(entry.restore_keys)];
      }
      return normalized;
    });

    const downloadArtifacts = Array.isArray(value.download_artifacts)
      ? [...new Set(value.download_artifacts)]
      : value.download_artifacts;

    const spec: JobSpec = {
      artifactPaths: value.artifacts?.paths ?? [],
      secrets: [...new Set(value.secrets)],
      steps: value.steps.map((item) => {
        const mergedEnv = { ...value.env, ...item.env };
        const hasEnv = Object.keys(mergedEnv).length > 0;
        const workdir = item.workdir ?? value.workdir;
        const when: StepCondition | undefined = item.when;
        return {
          ...(hasEnv ? { env: mergedEnv } : {}),
          image: item.image,
          name: item.name,
          run: item.run,
          ...(when ? { when } : {}),
          ...(workdir ? { workdir } : {}),
        };
      }),
    };
    if (services && services.length > 0) {
      spec.services = services;
    }
    if (caches && caches.length > 0) {
      spec.caches = caches;
    }
    if (downloadArtifacts !== undefined) {
      spec.downloadArtifacts = downloadArtifacts;
    }

    return {
      name,
      needs: [...new Set(value.needs)],
      requiredTags: [...new Set(value.runs_on)],
      spec,
      timeoutSeconds: value.timeout_minutes && value.timeout_minutes * 60,
    };
  });

  if (jobs.length === 0 || jobs.length > MAX_JOBS) {
    return fail(`A pipeline needs between 1 and ${MAX_JOBS} jobs`);
  }

  let storedBytes = 0;
  for (const item of jobs) {
    storedBytes += Buffer.byteLength(JSON.stringify(item.spec));
    if (storedBytes > MAX_STORED_BYTES) {
      return fail("Pipeline expands to more than 1 MB");
    }
  }

  const names = new Set(jobs.map((item) => item.name));
  for (const item of jobs) {
    const missing = item.needs.find((need) => !names.has(need));
    if (missing) {
      return fail(`Job "${item.name}" needs unknown job "${missing}"`);
    }
    if (Array.isArray(item.spec.downloadArtifacts)) {
      const needSet = new Set(item.needs);
      const unawaited = item.spec.downloadArtifacts.find(
        (target) => !needSet.has(target),
      );
      if (unawaited) {
        return fail(
          `Job "${item.name}" download_artifacts references "${unawaited}", which is not in needs`,
        );
      }
    }
  }

  const blocked = findBlocked(jobs);
  if (blocked.length > 0) {
    return fail(`Dependency cycle involving: ${blocked.join(", ")}`);
  }

  const concurrency: PipelineConcurrency | undefined = result.data.concurrency
    ? {
        cancelInProgress: result.data.concurrency.cancel_in_progress,
        ...(result.data.concurrency.group
          ? { group: result.data.concurrency.group }
          : {}),
      }
    : undefined;

  return {
    ...(concurrency ? { concurrency } : {}),
    jobs,
    ok: true,
    ...(result.data.on ? { on: result.data.on } : {}),
  };
};

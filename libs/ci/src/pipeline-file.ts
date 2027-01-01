import type { JobSpec } from "@libs/database/schema";

import { parse } from "yaml";
import z from "zod";

const MAX_FILE_BYTES = 256 * 1024;
// Aliases can repeat one large value many times over.
const MAX_STORED_BYTES = 1024 * 1024;
const MAX_JOBS = 100;

const jobName = z.string().regex(/^[A-Za-z0-9][\w-]{0,63}$/);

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

const step = z.strictObject({
  env: envMap.optional(),
  image: z.string().max(255).regex(/^\S+$/),
  name: z.string().min(1).max(100),
  run: z.string().min(1),
  workdir: relativeWorkspacePath.optional(),
});

const job = z.strictObject({
  artifacts: z
    .strictObject({ paths: z.array(relativeWorkspacePath).max(100) })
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
  steps: z.array(step).min(1).max(100),
  timeout_minutes: z
    .int()
    .positive()
    .max(24 * 60)
    .optional(),
  workdir: relativeWorkspacePath.optional(),
});

const pipelineFile = z.strictObject({
  jobs: z.record(jobName, job),
  version: z.literal(1),
});

export interface ParsedJob {
  name: string;
  needs: string[];
  requiredTags: string[];
  timeoutSeconds: number | undefined;
  spec: JobSpec;
}

export type ParseResult =
  { ok: true; jobs: ParsedJob[] } | { ok: false; error: string };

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

  const jobs = Object.entries(result.data.jobs).map(([name, value]) => ({
    name,
    needs: [...new Set(value.needs)],
    requiredTags: [...new Set(value.runs_on)],
    spec: {
      artifactPaths: value.artifacts?.paths ?? [],
      secrets: [...new Set(value.secrets)],
      steps: value.steps.map((item) => {
        const mergedEnv = { ...value.env, ...item.env };
        const hasEnv = Object.keys(mergedEnv).length > 0;
        const workdir = item.workdir ?? value.workdir;
        return {
          ...(hasEnv ? { env: mergedEnv } : {}),
          image: item.image,
          name: item.name,
          run: item.run,
          ...(workdir ? { workdir } : {}),
        };
      }),
    },
    timeoutSeconds: value.timeout_minutes && value.timeout_minutes * 60,
  }));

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
  }

  const blocked = findBlocked(jobs);
  if (blocked.length > 0) {
    return fail(`Dependency cycle involving: ${blocked.join(", ")}`);
  }

  return { jobs, ok: true };
};

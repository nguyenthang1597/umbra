import { config } from "@config";
import { db } from "@deps/db";
import { redis } from "@deps/redis";
import { objectStore, requireObjectStore } from "@deps/storage";
import { rerunJob } from "@libs/ci";
import { schema } from "@libs/database";
import {
  logStreamKey,
  parseStreamEntry,
  publishJobWakeup,
  readArchivedLogs,
} from "@libs/storage";
import { and, asc, desc, eq } from "drizzle-orm";
import Elysia from "elysia";
import Redis from "ioredis";
import z from "zod";

import { recordAudit } from "../../libs/audit";
import { ConflictError, NotFoundError } from "../../libs/errors";
import { access } from "../../plugins/access";

const { artifacts, jobAttempts, jobs, runners } = schema;

const jobParams = z.object({ jobId: z.uuid() });
const artifactParams = z.object({ artifactId: z.uuid() });
const logStreamQuery = z.object({
  attempt: z.coerce.number().int().min(1).optional(),
});

const TERMINAL_JOB_STATUSES = new Set([
  "SUCCEEDED",
  "FAILED",
  "CANCELED",
  "TIMED_OUT",
  "SKIPPED",
]);
const DOWNLOAD_TTL_SECONDS = 300;
const XREAD_BLOCK_MS = 2000;

const encoder = new TextEncoder();

const formatSse = (id: string, event: string, data: unknown) =>
  encoder.encode(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

const findTenantJob = async (organizationId: string, jobId: string) => {
  const [job] = await db.client
    .select({
      attempt: jobs.attempt,
      id: jobs.id,
      status: jobs.status,
    })
    .from(jobs)
    .where(and(eq(jobs.id, jobId), eq(jobs.organizationId, organizationId)));
  if (!job) {
    throw new NotFoundError("Job not found");
  }
  return job;
};

const findAttempt = async (
  organizationId: string,
  jobId: string,
  attempt: number,
) => {
  const [row] = await db.client
    .select({
      finishedAt: jobAttempts.finishedAt,
      logUri: jobAttempts.logUri,
    })
    .from(jobAttempts)
    .where(
      and(
        eq(jobAttempts.organizationId, organizationId),
        eq(jobAttempts.jobId, jobId),
        eq(jobAttempts.attempt, attempt),
      ),
    );
  return row ?? null;
};

const streamArchivedLogs = async (
  controller: ReadableStreamDefaultController<Uint8Array>,
  logUri: string,
  lastEventId: string,
  status: string,
) => {
  if (objectStore) {
    const lastSeq = lastEventId.startsWith("archive:")
      ? Number(lastEventId.slice("archive:".length))
      : 0;
    const records = await readArchivedLogs(objectStore, logUri);
    for (const record of records) {
      if (!Number.isNaN(lastSeq) && record.seq <= lastSeq) {
        continue;
      }
      controller.enqueue(formatSse(`archive:${record.seq}`, "log", record));
    }
  }
  controller.enqueue(formatSse("archive:done", "done", { status }));
};

const readStreamBatch = async (
  reader: Redis,
  streamKey: string,
  cursor: string,
  blockMs?: number,
): Promise<[string, string[]][]> => {
  const result =
    blockMs === undefined
      ? await reader.xread("COUNT", 100, "STREAMS", streamKey, cursor)
      : await reader.xread(
          "COUNT",
          100,
          "BLOCK",
          blockMs,
          "STREAMS",
          streamKey,
          cursor,
        );
  const first = result?.[0];
  return first ? (first[1] as [string, string[]][]) : [];
};

const enqueueLiveEntries = (
  controller: ReadableStreamDefaultController<Uint8Array>,
  entries: [string, string[]][],
  currentCursor: string,
) => {
  let cursor = currentCursor;
  for (const [id, fields] of entries) {
    cursor = id;
    const parsed = parseStreamEntry(id, fields);
    if (parsed.done) {
      controller.enqueue(formatSse(id, "done", { status: parsed.status }));
      return { cursor, done: true };
    }
    controller.enqueue(formatSse(id, "log", parsed.record));
  }
  return { cursor, done: false };
};

const createLogStreamResponse = (input: {
  organizationId: string;
  jobId: string;
  attempt: number;
  initialStatus: string;
  initialLogUri: string | null;
  initialFinished: boolean;
  lastEventId: string;
  signal: AbortSignal;
}) => {
  const {
    attempt,
    initialFinished,
    initialLogUri,
    initialStatus,
    jobId,
    lastEventId,
    organizationId,
    signal,
  } = input;
  const streamKey = logStreamKey(jobId, attempt);
  let reader: Redis | undefined;
  let aborted = false;
  const isAborted = () => aborted;

  const stop = () => {
    aborted = true;
    reader?.disconnect();
  };
  signal.addEventListener("abort", stop, { once: true });

  const handleEmptyBatch = async (
    controller: ReadableStreamDefaultController<Uint8Array>,
    redisReader: Redis,
    currentCursor: string,
  ) => {
    const [currentJob, currentAttempt] = await Promise.all([
      findTenantJob(organizationId, jobId),
      findAttempt(organizationId, jobId, attempt),
    ]);
    const ended = Boolean(currentAttempt?.finishedAt);
    const jobTerminalWithoutAttempt =
      !currentAttempt && TERMINAL_JOB_STATUSES.has(currentJob.status);

    if (!ended && !jobTerminalWithoutAttempt) {
      controller.enqueue(encoder.encode(": keepalive\n\n"));
      return false;
    }

    if (currentCursor === "0-0" && currentAttempt?.logUri && objectStore) {
      await streamArchivedLogs(
        controller,
        currentAttempt.logUri,
        "",
        currentJob.status,
      );
      return true;
    }

    let cursor = currentCursor;
    const trailing = await readStreamBatch(redisReader, streamKey, cursor);
    for (const [id, fields] of trailing) {
      cursor = id;
      const parsed = parseStreamEntry(id, fields);
      if (!parsed.done) {
        controller.enqueue(formatSse(id, "log", parsed.record));
      }
    }
    controller.enqueue(formatSse(cursor, "done", { status: currentJob.status }));
    return true;
  };

  const readBatchSafe = async (redisReader: Redis, cursor: string) => {
    try {
      return await readStreamBatch(
        redisReader,
        streamKey,
        cursor,
        XREAD_BLOCK_MS,
      );
    } catch {
      if (isAborted()) {
        return null;
      }
      throw new Error("Redis log stream read failed");
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    cancel() {
      stop();
    },
    async start(controller) {
      try {
        const useArchiveDirectly =
          initialFinished &&
          initialLogUri !== null &&
          (lastEventId === "" || lastEventId.startsWith("archive:"));

        if (useArchiveDirectly) {
          await streamArchivedLogs(
            controller,
            initialLogUri,
            lastEventId,
            initialStatus,
          );
          controller.close();
          return;
        }

        reader = new Redis(config.redisUrl, { maxRetriesPerRequest: 1 });
        let cursor =
          lastEventId && !lastEventId.startsWith("archive:")
            ? lastEventId
            : "0-0";

        while (!isAborted()) {
          const entries = await readBatchSafe(reader, cursor);
          if (!entries || isAborted()) {
            break;
          }

          const batch = enqueueLiveEntries(controller, entries, cursor);
          ({ cursor } = batch);
          if (batch.done) {
            break;
          }

          if (entries.length === 0) {
            const finished = await handleEmptyBatch(controller, reader, cursor);
            if (finished) {
              break;
            }
          }
        }
        if (!isAborted()) {
          controller.close();
        }
      } catch (error) {
        if (!isAborted()) {
          controller.error(error);
        }
      } finally {
        signal.removeEventListener("abort", stop);
        reader?.disconnect();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "cache-control": "no-cache, no-transform",
      "content-type": "text/event-stream; charset=utf-8",
      "x-accel-buffering": "no",
    },
  });
};

const RERUN_CONFLICTS = {
  dependencies_not_succeeded:
    "Cannot rerun job until all upstream dependencies have succeeded",
  downstream_active:
    "Wait for running downstream jobs to finish before rerunning this job",
  job_active: "Job is already pending, queued, or running",
} as const;

export const jobRoutes = new Elysia({ name: "jobs" })
  .use(access)
  .post(
    "/jobs/:jobId/rerun",
    {
      orgPermission: { pipeline: ["trigger"] },
      params: jobParams,
    },
    async ({ organizationId, params, request, set, userId }) => {
      const result = await rerunJob(db.client, {
        jobId: params.jobId,
        organizationId,
      });
      if (!result.ok) {
        if (result.reason === "not_found") {
          throw new NotFoundError("Job not found");
        }
        throw new ConflictError(RERUN_CONFLICTS[result.reason]);
      }
      await publishJobWakeup(redis, organizationId);
      await recordAudit(request, {
        action: "job.rerun",
        actorUserId: userId,
        metadata: { pipelineId: result.pipelineId },
        organizationId,
        resourceId: params.jobId,
        resourceType: "job",
      });
      set.status = 202;
      return {
        jobId: params.jobId,
        pipelineId: result.pipelineId,
        resetJobIds: result.resetJobIds,
      };
    },
  )
  .get(
    "/jobs/:jobId/attempts",
    { orgPermission: { pipeline: ["read"] }, params: jobParams },
    async ({ organizationId, params }) => {
      await findTenantJob(organizationId, params.jobId);
      const rows = await db.client
        .select({
          attempt: jobAttempts.attempt,
          exitCode: jobAttempts.exitCode,
          failureReason: jobAttempts.failureReason,
          finishedAt: jobAttempts.finishedAt,
          logUri: jobAttempts.logUri,
          runnerId: jobAttempts.runnerId,
          runnerName: runners.name,
          startedAt: jobAttempts.startedAt,
        })
        .from(jobAttempts)
        .leftJoin(runners, eq(runners.id, jobAttempts.runnerId))
        .where(
          and(
            eq(jobAttempts.jobId, params.jobId),
            eq(jobAttempts.organizationId, organizationId),
          ),
        )
        .orderBy(desc(jobAttempts.attempt));
      return rows.map((row) => ({
        attempt: row.attempt,
        exitCode: row.exitCode,
        failureReason: row.failureReason,
        finishedAt: row.finishedAt,
        hasArchivedLogs: row.logUri !== null,
        runnerId: row.runnerId,
        runnerName: row.runnerName,
        startedAt: row.startedAt,
      }));
    },
  )
  .get(
    "/jobs/:jobId/logs/stream",
    {
      orgPermission: { pipeline: ["read"] },
      params: jobParams,
      query: logStreamQuery,
    },
    async ({ organizationId, params, query, request }) => {
      const job = await findTenantJob(organizationId, params.jobId);
      const attempt = query.attempt ?? (job.attempt > 0 ? job.attempt : 1);
      const attemptRow = await findAttempt(organizationId, job.id, attempt);
      const lastEventId = request.headers.get("last-event-id")?.trim() ?? "";

      return createLogStreamResponse({
        attempt,
        initialFinished: attemptRow?.finishedAt !== null && attemptRow?.finishedAt !== undefined,
        initialLogUri: attemptRow?.logUri ?? null,
        initialStatus: job.status,
        jobId: job.id,
        lastEventId,
        organizationId,
        signal: request.signal,
      });
    },
  )
  .get(
    "/jobs/:jobId/artifacts",
    { orgPermission: { pipeline: ["read"] }, params: jobParams },
    async ({ organizationId, params }) => {
      await findTenantJob(organizationId, params.jobId);
      return db.client
        .select({
          attempt: artifacts.attempt,
          createdAt: artifacts.createdAt,
          id: artifacts.id,
          name: artifacts.name,
          sizeBytes: artifacts.sizeBytes,
        })
        .from(artifacts)
        .where(
          and(
            eq(artifacts.jobId, params.jobId),
            eq(artifacts.organizationId, organizationId),
          ),
        )
        .orderBy(asc(artifacts.attempt), asc(artifacts.name));
    },
  )
  .get(
    "/artifacts/:artifactId/download",
    { orgPermission: { pipeline: ["read"] }, params: artifactParams },
    async ({ organizationId, params }) => {
      const [artifact] = await db.client
        .select({
          id: artifacts.id,
          name: artifacts.name,
          objectKey: artifacts.objectKey,
          sizeBytes: artifacts.sizeBytes,
        })
        .from(artifacts)
        .where(
          and(
            eq(artifacts.id, params.artifactId),
            eq(artifacts.organizationId, organizationId),
          ),
        );
      if (!artifact) {
        throw new NotFoundError("Artifact not found");
      }
      const store = requireObjectStore();
      const expiresAt = new Date(Date.now() + DOWNLOAD_TTL_SECONDS * 1000);
      const downloadUrl = store.presignGet(artifact.objectKey, {
        expiresInSeconds: DOWNLOAD_TTL_SECONDS,
      });
      return {
        downloadUrl,
        expiresAt,
        id: artifact.id,
        name: artifact.name,
        sizeBytes: artifact.sizeBytes,
      };
    },
  );

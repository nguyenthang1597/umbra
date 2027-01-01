import type Redis from "ioredis";

import { create } from "@bufbuild/protobuf";
import {
  Code,
  ConnectError,
  type HandlerContext,
  type ServiceImpl,
} from "@connectrpc/connect";
import {
  authenticateRunner,
  claimJob,
  commitWorkspaceCacheUpload,
  createArtifactRecord,
  createWorkspaceCacheUpload,
  type Database,
  finishJob,
  type IsolationTier as DbIsolationTier,
  isOneShotExhausted,
  type JobResult,
  type Keyring,
  LEASE_SECONDS,
  loadJobPayload,
  loadUpstreamArtifacts,
  markRunnerOffline,
  recordAttemptLogUri,
  registerRunner,
  renewLease,
  resolveWorkspaceCache,
  type RunnerProvider as DbProvider,
  type Scm,
  touchRunnerHeartbeat,
  verifyLeaseForWrite,
} from "@libs/ci";
import { type AppLogger, jobLogContext } from "@libs/logger";
import { createUmbraMetrics, type UmbraMetrics } from "@libs/metrics";
import {
  AppendLogResponseSchema,
  BuildCacheConfigSchema,
  ClaimJobResponseSchema,
  CommitCacheUploadResponseSchema,
  CreateArtifactUploadResponseSchema,
  CreateCacheUploadResponseSchema,
  HeartbeatResponseSchema,
  InputArtifactSchema,
  IsolationTier,
  JobAssignmentSchema,
  JobCacheSchema,
  JobOutcome,
  JobServiceSchema,
  JobStepSchema,
  LeaseAction,
  Provider,
  RegisterRunnerResponseSchema,
  ReportJobResultResponseSchema,
  ReportOfflineResponseSchema,
  ResolveCacheResponseSchema,
  type RunnerService,
  StepCondition,
  TrustLevel,
} from "@libs/proto";
import {
  appendLogChunk,
  archiveAttemptLogs,
  buildCacheScopes,
  markLogStreamDone,
  MAX_LOG_CHUNK_BYTES,
  mintRegistryToken,
  type ObjectStore,
  publishJobWakeup,
  publishNotificationWakeup,
  publishReportWakeup,
  type RegistryConfig,
  type WakeupHub,
} from "@libs/storage";
import z from "zod";

const HEARTBEAT_INTERVAL_SECONDS = 10;
const MAX_WAIT_SECONDS = 30;
const REPOLL_INTERVAL_MS = 5000;
const ARTIFACT_UPLOAD_TTL_SECONDS = 900;
const UUID_SCHEMA = z.uuid();

export interface GatewayDeps {
  db: Database;
  redis: Redis;
  wakeup: WakeupHub;
  store: ObjectStore;
  keyring: Keyring;
  metrics?: UmbraMetrics;
  registry?: RegistryConfig;
  scm?: Scm;
  logger: AppLogger;
}

const mapProvider = (value: Provider): DbProvider => {
  switch (value) {
    case Provider.LOCAL: {
      return "local";
    }
    case Provider.VPS: {
      return "vps";
    }
    case Provider.EC2: {
      return "ec2";
    }
    default: {
      throw new ConnectError("Provider is required", Code.InvalidArgument);
    }
  }
};

const mapIsolationTier = (value: IsolationTier): DbIsolationTier => {
  switch (value) {
    case IsolationTier.DIND_VM: {
      return "dind-vm";
    }
    case IsolationTier.DIND_SYSBOX: {
      return "dind-sysbox";
    }
    case IsolationTier.DIND_ROOTLESS: {
      return "dind-rootless";
    }
    default: {
      throw new ConnectError(
        "A supported isolation tier is required",
        Code.InvalidArgument,
      );
    }
  }
};

const mapOutcome = (value: JobOutcome): JobResult["outcome"] => {
  switch (value) {
    case JobOutcome.SUCCEEDED: {
      return "SUCCEEDED";
    }
    case JobOutcome.FAILED: {
      return "FAILED";
    }
    case JobOutcome.CANCELED: {
      return "CANCELED";
    }
    case JobOutcome.INFRASTRUCTURE_FAILURE: {
      return "INFRASTRUCTURE_FAILURE";
    }
    default: {
      throw new ConnectError("Job outcome is required", Code.InvalidArgument);
    }
  }
};

const mapLeaseSignal = (signal: "continue" | "cancel" | "abort") => {
  if (signal === "continue") {
    return LeaseAction.CONTINUE;
  }
  if (signal === "cancel") {
    return LeaseAction.CANCEL;
  }
  return LeaseAction.ABORT;
};

const mapStepCondition = (
  when?: "on_success" | "on_failure" | "always",
): StepCondition => {
  if (when === "on_failure") {
    return StepCondition.ON_FAILURE;
  }
  if (when === "always") {
    return StepCondition.ALWAYS;
  }
  return StepCondition.ON_SUCCESS;
};

const extractBearerToken = (ctx: HandlerContext) => {
  const header = ctx.requestHeader.get("authorization");
  if (!header?.startsWith("Bearer ")) {
    return "";
  }
  return header.slice("Bearer ".length).trim();
};

const isValidUuid = (value: string) => UUID_SCHEMA.safeParse(value).success;

/** Creates the unary Connect RunnerService implementation. */
export const createRunnerService = (
  deps: GatewayDeps,
): ServiceImpl<typeof RunnerService> => {
  const {
    db,
    keyring,
    logger,
    metrics = createUmbraMetrics(),
    redis,
    registry,
    scm,
    store,
    wakeup,
  } = deps;

  const requireRunner = async (ctx: HandlerContext) => {
    const token = extractBearerToken(ctx);
    const runner = await authenticateRunner(db, token);
    if (!runner) {
      throw new ConnectError(
        "Invalid or revoked runner token",
        Code.Unauthenticated,
      );
    }
    return runner;
  };

  const buildAssignment = async (
    claimed: NonNullable<Awaited<ReturnType<typeof claimJob>>>,
    runnerId: string,
  ) => {
    const { job, pipeline } = claimed;
    const [payload, upstreamArtifacts] = await Promise.all([
      loadJobPayload(db, {
        job,
        keyring,
        pipeline,
        scm,
      }),
      loadUpstreamArtifacts(db, {
        downloadArtifacts: job.spec.downloadArtifacts,
        jobId: job.id,
        organizationId: pipeline.organizationId,
        pipelineId: pipeline.id,
      }),
    ]);
    const downloadTtl = Math.min(job.timeoutSeconds + 300, 7200);
    const cache = registry
      ? (() => {
          const { readRepositories, scopes, writeRepository } =
            buildCacheScopes({
              defaultBranch: payload.defaultBranch,
              organizationId: pipeline.organizationId,
              projectId: pipeline.projectId,
              pullRequestNumber: pipeline.pullRequestNumber,
              ref: pipeline.ref,
              trust: pipeline.trust,
            });
          const token = mintRegistryToken(registry, {
            scopes,
            subject: `runner:${runnerId}`,
            ttlSeconds: downloadTtl,
          });
          return create(BuildCacheConfigSchema, {
            readRepositories,
            registryUrl: registry.registryUrl,
            token,
            writeRepository,
          });
        })()
      : undefined;
    return create(JobAssignmentSchema, {
      artifactPaths: job.spec.artifactPaths,
      attempt: job.attempt,
      cache,
      caches: (job.spec.caches ?? []).map((entry) =>
        create(JobCacheSchema, {
          key: entry.key,
          paths: entry.paths,
          restoreKeys: entry.restoreKeys ?? [],
        }),
      ),
      commitSha: pipeline.commitSha,
      inputArtifacts: upstreamArtifacts.map((artifact) =>
        create(InputArtifactSchema, {
          downloadUrl: store.presignGet(artifact.objectKey, {
            expiresInSeconds: downloadTtl,
          }),
          jobName: artifact.jobName,
          name: artifact.name,
          sizeBytes: BigInt(artifact.sizeBytes),
        }),
      ),
      jobId: job.id,
      jobName: job.name,
      maxArtifactBytes: BigInt(payload.maxArtifactBytes),
      maxLogBytes: BigInt(payload.maxLogBytes),
      pipelineId: pipeline.id,
      projectId: pipeline.projectId,
      ref: pipeline.ref,
      repoUrl: payload.repoUrl,
      scmToken: payload.scmToken,
      secrets: payload.secrets,
      services: (job.spec.services ?? []).map((svc) =>
        create(JobServiceSchema, {
          command: svc.command ?? [],
          env: svc.env ?? {},
          image: svc.image,
          name: svc.name,
          ports: svc.ports ?? [],
        }),
      ),
      steps: job.spec.steps.map((step) =>
        create(JobStepSchema, {
          condition: mapStepCondition(step.when),
          env: step.env ?? {},
          image: step.image,
          name: step.name,
          run: step.run,
          workdir: step.workdir ?? "",
        }),
      ),
      timeoutSeconds: job.timeoutSeconds,
      trust:
        pipeline.trust === "trusted"
          ? TrustLevel.TRUSTED
          : TrustLevel.UNTRUSTED,
    });
  };

  return {
    async appendLog(req, ctx) {
      const runner = await requireRunner(ctx);
      if (req.seq < 1n || req.seq > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new ConnectError(
          "Log sequence number must be a positive integer",
          Code.InvalidArgument,
        );
      }
      if (req.data.byteLength > MAX_LOG_CHUNK_BYTES) {
        throw new ConnectError(
          `Log chunk exceeds ${MAX_LOG_CHUNK_BYTES} bytes`,
          Code.InvalidArgument,
        );
      }
      if (!isValidUuid(req.jobId) || req.attempt < 1) {
        return create(AppendLogResponseSchema, {
          acceptedBytes: 0n,
          action: LeaseAction.ABORT,
          truncated: false,
        });
      }

      const lease = await verifyLeaseForWrite(db, {
        attempt: req.attempt,
        jobId: req.jobId,
        runnerId: runner.id,
      });
      if (!lease) {
        return create(AppendLogResponseSchema, {
          acceptedBytes: 0n,
          action: LeaseAction.ABORT,
          truncated: false,
        });
      }

      const outcome = await appendLogChunk(redis, store, {
        attempt: req.attempt,
        data: req.data,
        jobId: req.jobId,
        maxLogBytes: lease.maxLogBytes,
        organizationId: lease.organizationId,
        projectId: lease.projectId,
        seq: Number(req.seq),
        stepName: req.stepName,
        timestampMs: Number(req.timestampMs),
      });

      return create(AppendLogResponseSchema, {
        acceptedBytes: BigInt(outcome.acceptedBytes),
        action: lease.cancelRequestedAt
          ? LeaseAction.CANCEL
          : LeaseAction.CONTINUE,
        truncated: outcome.truncated,
      });
    },

    async claimJob(req, ctx) {
      const runner = await requireRunner(ctx);
      await touchRunnerHeartbeat(db, runner.id);

      if (runner.isOneShot && (await isOneShotExhausted(db, runner.id))) {
        throw new ConnectError(
          "One-shot runner has already claimed a job",
          Code.PermissionDenied,
        );
      }

      const waitMs = Math.min(req.waitSeconds, MAX_WAIT_SECONDS) * 1000;
      const deadline = Date.now() + waitMs;

      for (;;) {
        const claimStarted = performance.now();
        const claimed = await claimJob(db, runner.id);
        const claimSeconds = (performance.now() - claimStarted) / 1000;
        metrics.claimLatencySeconds.observe(claimSeconds, {
          claimed: claimed ? "true" : "false",
        });
        if (claimed) {
          if (claimed.job.queuedAt && claimed.job.startedAt) {
            const waitSeconds = Math.max(
              0,
              (claimed.job.startedAt.getTime() -
                claimed.job.queuedAt.getTime()) /
                1000,
            );
            metrics.queueWaitSeconds.observe(waitSeconds, {
              trust: claimed.pipeline.trust,
            });
          }
          logger.info(
            {
              ...jobLogContext(claimed.job.id, claimed.job.attempt),
              pipeline_id: claimed.pipeline.id,
              runner_id: runner.id,
            },
            "Runner claimed job",
          );
          await publishReportWakeup(redis);
          const job = await buildAssignment(claimed, runner.id);
          return create(ClaimJobResponseSchema, { job });
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0 || ctx.signal.aborted) {
          return create(ClaimJobResponseSchema, {});
        }

        const outcome = await wakeup.wait(
          runner.organizationId,
          Math.min(remaining, REPOLL_INTERVAL_MS),
          ctx.signal,
        );
        if (outcome === "aborted") {
          return create(ClaimJobResponseSchema, {});
        }

        // Stop polling immediately if the runner was revoked while waiting.
        const stillActive = await touchRunnerHeartbeat(db, runner.id);
        if (!stillActive) {
          throw new ConnectError(
            "Runner token has been revoked",
            Code.Unauthenticated,
          );
        }
      }
    },

    async createArtifactUpload(req, ctx) {
      const runner = await requireRunner(ctx);
      if (!isValidUuid(req.jobId) || req.attempt < 1) {
        throw new ConnectError(
          "Invalid job_id or attempt",
          Code.FailedPrecondition,
        );
      }
      if (req.sizeBytes > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new ConnectError(
          "Artifact size exceeds supported maximum",
          Code.InvalidArgument,
        );
      }

      const result = await createArtifactRecord(
        db,
        { attempt: req.attempt, jobId: req.jobId, runnerId: runner.id },
        { name: req.name, sizeBytes: Number(req.sizeBytes) },
      );
      if (!result.ok) {
        const codeMap = {
          conflict: Code.AlreadyExists,
          invalid_name: Code.InvalidArgument,
          invalid_size: Code.InvalidArgument,
          quota_exceeded: Code.ResourceExhausted,
          stale_lease: Code.FailedPrecondition,
        } as const;
        throw new ConnectError(result.error, codeMap[result.reason]);
      }

      await store.ensureBucket();
      const expiresAtUnix =
        Math.floor(Date.now() / 1000) + ARTIFACT_UPLOAD_TTL_SECONDS;
      const uploadUrl = store.presignPut(result.artifact.objectKey, {
        contentType: req.contentType || undefined,
        expiresInSeconds: ARTIFACT_UPLOAD_TTL_SECONDS,
      });

      return create(CreateArtifactUploadResponseSchema, {
        artifactId: result.artifact.id,
        expiresAtUnix: BigInt(expiresAtUnix),
        objectKey: result.artifact.objectKey,
        uploadUrl,
      });
    },

    async commitCacheUpload(req, ctx) {
      const runner = await requireRunner(ctx);
      if (
        !isValidUuid(req.jobId) ||
        !isValidUuid(req.cacheId) ||
        req.attempt < 1
      ) {
        return create(CommitCacheUploadResponseSchema, { committed: false });
      }
      const sizeBytes =
        req.sizeBytes > 0n && req.sizeBytes <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(req.sizeBytes)
          : undefined;
      const committed = await commitWorkspaceCacheUpload(
        db,
        { attempt: req.attempt, jobId: req.jobId, runnerId: runner.id },
        { cacheId: req.cacheId, sizeBytes },
      );
      return create(CommitCacheUploadResponseSchema, { committed });
    },

    async createCacheUpload(req, ctx) {
      const runner = await requireRunner(ctx);
      if (!isValidUuid(req.jobId) || req.attempt < 1) {
        throw new ConnectError(
          "Invalid job_id or attempt",
          Code.FailedPrecondition,
        );
      }
      if (req.sizeBytes > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new ConnectError(
          "Cache size exceeds supported maximum",
          Code.InvalidArgument,
        );
      }

      const result = await createWorkspaceCacheUpload(
        db,
        { attempt: req.attempt, jobId: req.jobId, runnerId: runner.id },
        { key: req.key, sizeBytes: Number(req.sizeBytes) },
      );
      if (!result.ok) {
        const codeMap = {
          invalid_key: Code.InvalidArgument,
          invalid_size: Code.InvalidArgument,
          quota_exceeded: Code.ResourceExhausted,
          stale_lease: Code.FailedPrecondition,
        } as const;
        throw new ConnectError(result.error, codeMap[result.reason]);
      }
      if (result.skipAlreadyExists) {
        return create(CreateCacheUploadResponseSchema, {
          cacheId: "",
          objectKey: "",
          skipAlreadyExists: true,
          uploadUrl: "",
        });
      }

      if (result.evictedObjectKeys.length > 0) {
        await Promise.all(
          result.evictedObjectKeys.map((key) =>
            store.deleteObject(key).catch((error: unknown) => {
              logger.warn(
                { err: error, object_key: key },
                "Could not delete LRU-evicted cache object from storage",
              );
            }),
          ),
        );
        logger.info(
          {
            evicted_count: result.evictedObjectKeys.length,
            job_id: req.jobId,
          },
          "Evicted LRU workspace caches to stay within organization quota",
        );
      }

      await store.ensureBucket();
      const uploadUrl = store.presignPut(result.objectKey, {
        contentType: "application/gzip",
        expiresInSeconds: ARTIFACT_UPLOAD_TTL_SECONDS,
      });
      return create(CreateCacheUploadResponseSchema, {
        cacheId: result.cacheId,
        objectKey: result.objectKey,
        skipAlreadyExists: false,
        uploadUrl,
      });
    },

    async resolveCache(req, ctx) {
      const runner = await requireRunner(ctx);
      if (!isValidUuid(req.jobId) || req.attempt < 1) {
        throw new ConnectError(
          "Invalid job_id or attempt",
          Code.FailedPrecondition,
        );
      }
      const result = await resolveWorkspaceCache(
        db,
        { attempt: req.attempt, jobId: req.jobId, runnerId: runner.id },
        { key: req.key, restoreKeys: req.restoreKeys },
      );
      if (!result.ok) {
        throw new ConnectError(
          result.error,
          result.reason === "invalid_key"
            ? Code.InvalidArgument
            : Code.FailedPrecondition,
        );
      }
      if (!result.hit) {
        return create(ResolveCacheResponseSchema, {
          downloadUrl: "",
          exactMatch: false,
          hit: false,
          matchedKey: "",
          sizeBytes: 0n,
        });
      }

      const downloadUrl = store.presignGet(result.objectKey, {
        expiresInSeconds: ARTIFACT_UPLOAD_TTL_SECONDS,
      });
      return create(ResolveCacheResponseSchema, {
        downloadUrl,
        exactMatch: result.exactMatch,
        hit: true,
        matchedKey: result.matchedKey,
        sizeBytes: BigInt(result.sizeBytes),
      });
    },

    async heartbeat(req, ctx) {
      const runner = await requireRunner(ctx);
      await touchRunnerHeartbeat(db, runner.id);

      if (!req.jobId) {
        if (runner.isOneShot && (await isOneShotExhausted(db, runner.id))) {
          return create(HeartbeatResponseSchema, {
            action: LeaseAction.ABORT,
            leaseExpiresAtUnix: 0n,
          });
        }
        return create(HeartbeatResponseSchema, {
          action: LeaseAction.CONTINUE,
          leaseExpiresAtUnix: 0n,
        });
      }

      if (!isValidUuid(req.jobId) || req.attempt < 1) {
        return create(HeartbeatResponseSchema, {
          action: LeaseAction.ABORT,
          leaseExpiresAtUnix: 0n,
        });
      }

      const signal = await renewLease(db, {
        attempt: req.attempt,
        jobId: req.jobId,
        runnerId: runner.id,
      });
      const action = mapLeaseSignal(signal);
      return create(HeartbeatResponseSchema, {
        action,
        leaseExpiresAtUnix:
          action === LeaseAction.ABORT
            ? 0n
            : BigInt(Math.floor(Date.now() / 1000) + LEASE_SECONDS),
      });
    },

    async registerRunner(req) {
      const provider = mapProvider(req.provider);
      const isolationTier = mapIsolationTier(req.isolationTier);
      const result = await registerRunner(db, {
        arch: req.arch,
        customLabels: req.customLabels,
        isOneShot: req.isOneShot,
        isolationTier,
        name: req.name,
        os: req.os,
        provider,
        registrationToken: req.registrationToken,
      });
      if (!result.ok) {
        throw new ConnectError(
          result.error,
          result.reason === "invalid_token"
            ? Code.Unauthenticated
            : Code.InvalidArgument,
        );
      }

      return create(RegisterRunnerResponseSchema, {
        heartbeatIntervalSeconds: HEARTBEAT_INTERVAL_SECONDS,
        labels: result.runner.labels,
        leaseSeconds: LEASE_SECONDS,
        runnerId: result.runner.id,
        runnerToken: result.token,
      });
    },

    async reportJobResult(req, ctx) {
      const runner = await requireRunner(ctx);
      const outcome = mapOutcome(req.outcome);
      if (!isValidUuid(req.jobId) || req.attempt < 1) {
        return create(ReportJobResultResponseSchema, { accepted: false });
      }

      const finished = await finishJob(
        db,
        { attempt: req.attempt, jobId: req.jobId, runnerId: runner.id },
        {
          exitCode: req.exitCode,
          failureReason: req.failureReason || undefined,
          outcome,
        },
      );
      if (!finished.accepted) {
        return create(ReportJobResultResponseSchema, { accepted: false });
      }

      try {
        await markLogStreamDone(redis, {
          attempt: req.attempt,
          jobId: req.jobId,
          status: outcome,
        });
      } catch (error) {
        logger.warn(
          { ...jobLogContext(req.jobId, req.attempt), err: error },
          "Could not mark live log stream complete",
        );
      }

      if (finished.organizationId && finished.projectId) {
        try {
          const logUri = await archiveAttemptLogs(store, {
            attempt: req.attempt,
            jobId: req.jobId,
            organizationId: finished.organizationId,
            projectId: finished.projectId,
          });
          await recordAttemptLogUri(db, {
            attempt: req.attempt,
            jobId: req.jobId,
            logUri,
          });
        } catch (error) {
          logger.warn(
            { ...jobLogContext(req.jobId, req.attempt), err: error },
            "Could not archive attempt logs immediately; worker will retry",
          );
        }
      }

      logger.info(
        {
          ...jobLogContext(req.jobId, req.attempt),
          exit_code: req.exitCode,
          outcome,
          runner_id: runner.id,
        },
        "Runner reported job result",
      );

      const wakeups: Promise<boolean>[] = [
        publishReportWakeup(redis),
        publishNotificationWakeup(redis),
      ];
      if (finished.queued.length > 0) {
        wakeups.push(publishJobWakeup(redis, finished.organizationId));
      }
      await Promise.all(wakeups);

      return create(ReportJobResultResponseSchema, { accepted: true });
    },

    async reportOffline(_req, ctx) {
      const runner = await requireRunner(ctx);
      const ok = await markRunnerOffline(db, runner.id);
      logger.info({ runner_id: runner.id }, "Runner reported graceful offline");
      return create(ReportOfflineResponseSchema, { ok });
    },
  };
};

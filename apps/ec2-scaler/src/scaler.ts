import type { AppLogger } from "@libs/logger";

import {
  countEligibleGlobalJobs,
  type Database,
  drainIdleRunnerForTermination,
  type Ec2RunnerState,
  invalidateRegistrationToken,
  issueRegistrationToken,
  loadEc2RunnersByNames,
  markFinishedRunnerOffline,
} from "@libs/ci";
import { randomBytes } from "node:crypto";

import type { ScalerConfig } from "./config";
import type { CapacityType, Ec2FleetClient, ManagedInstance } from "./ec2";

import { encodeUserData, renderUserData } from "./user-data";

export interface ScalerStore {
  countEligibleGlobalJobs: (runnerLabels: string[]) => Promise<number>;
  loadEc2RunnersByNames: (names: string[]) => Promise<Ec2RunnerState[]>;
  issueRegistrationToken: (lifetimeSeconds: number) => Promise<{ token: string }>;
  invalidateRegistrationToken: (token: string) => Promise<boolean>;
  drainIdleRunnerForTermination: (runnerId: string) => Promise<boolean>;
  markFinishedRunnerOffline: (runnerId: string) => Promise<void>;
}

export type TerminationReason = "boot_timeout" | "finished" | "idle_cooldown";

export interface TerminatedInstance {
  instanceId: string;
  runnerName: string | null;
  reason: TerminationReason;
}

export interface LaunchedInstance {
  instanceId: string;
  runnerName: string;
  capacityType: CapacityType;
  fallbackUsed: boolean;
}

export interface ReconcileResult {
  demand: number;
  booting: number;
  idle: number;
  busy: number;
  launched: LaunchedInstance[];
  terminated: TerminatedInstance[];
  errors: unknown[];
}

export interface ScalerDeps {
  config: ScalerConfig;
  ec2: Ec2FleetClient;
  store: ScalerStore;
  logger: AppLogger;
  now?: () => Date;
  generateRunnerName?: () => string;
}

const defaultRunnerName = () =>
  `umbra-ec2-${randomBytes(6).toString("hex")}`;

/** Creates the PostgreSQL-backed store used by the EC2 scaler. */
export const createPgScalerStore = (db: Database): ScalerStore => ({
  countEligibleGlobalJobs: (labels) => countEligibleGlobalJobs(db, labels),
  drainIdleRunnerForTermination: (runnerId) =>
    drainIdleRunnerForTermination(db, runnerId),
  invalidateRegistrationToken: (token) =>
    invalidateRegistrationToken(db, token),
  issueRegistrationToken: (lifetimeSeconds) =>
    issueRegistrationToken(db, {
      lifetimeSeconds,
      organizationId: null,
      userId: null,
    }),
  loadEc2RunnersByNames: (names) => loadEc2RunnersByNames(db, names),
  markFinishedRunnerOffline: (runnerId) =>
    markFinishedRunnerOffline(db, runnerId),
});

interface Classification {
  booting: number;
  idle: number;
  busy: number;
  toTerminate: TerminatedInstance[];
}

const classifyInstances = async (
  instances: ManagedInstance[],
  runnersByName: Map<string, Ec2RunnerState>,
  deps: Pick<ScalerDeps, "config" | "store" | "logger">,
  nowMs: number,
): Promise<Classification> => {
  const { config, logger, store } = deps;
  const bootTimeoutMs = config.bootTimeoutSeconds * 1000;
  const idleCooldownMs = config.idleCooldownSeconds * 1000;

  let booting = 0;
  let idle = 0;
  let busy = 0;
  const toTerminate: TerminatedInstance[] = [];

  for (const instance of instances) {
    const runner = instance.runnerName
      ? runnersByName.get(instance.runnerName)
      : undefined;

    if (!runner) {
      const bootAgeMs = nowMs - instance.launchTime.getTime();
      if (bootAgeMs >= bootTimeoutMs) {
        toTerminate.push({
          instanceId: instance.instanceId,
          reason: "boot_timeout",
          runnerName: instance.runnerName,
        });
      } else {
        booting += 1;
      }
      continue;
    }

    if (runner.activeAttemptCount > 0) {
      busy += 1;
      continue;
    }

    const finishedOneShot = runner.isOneShot && runner.attemptCount > 0;
    if (finishedOneShot || runner.revokedAt !== null) {
      await store.markFinishedRunnerOffline(runner.id);
      toTerminate.push({
        instanceId: instance.instanceId,
        reason: "finished",
        runnerName: instance.runnerName,
      });
      continue;
    }

    const idleSinceMs = runner.createdAt.getTime();
    if (nowMs - idleSinceMs >= idleCooldownMs) {
      const drained = await store.drainIdleRunnerForTermination(runner.id);
      if (drained) {
        toTerminate.push({
          instanceId: instance.instanceId,
          reason: "idle_cooldown",
          runnerName: instance.runnerName,
        });
      } else {
        logger.debug(
          { instanceId: instance.instanceId, runnerId: runner.id },
          "Idle runner claimed a job before scale-down; keeping instance",
        );
        busy += 1;
      }
      continue;
    }

    idle += 1;
  }

  return { booting, busy, idle, toTerminate };
};

/**
 * Runs one fleet reconciliation pass:
 * 1. Terminates finished, timed-out booting, and idle-past-cooldown instances.
 * 2. Counts eligible QUEUED jobs in PostgreSQL and launches Spot (with On-Demand
 *    fallback) up to `maxFleetSize` and `maxLaunchPerTick`.
 */
export const reconcileFleet = async (
  deps: ScalerDeps,
): Promise<ReconcileResult> => {
  const {
    config,
    ec2,
    generateRunnerName = defaultRunnerName,
    logger,
    now = () => new Date(),
    store,
  } = deps;
  const nowMs = now().getTime();
  const errors: unknown[] = [];
  const launched: LaunchedInstance[] = [];
  let terminated: TerminatedInstance[] = [];

  const instances = await ec2.listManagedInstances();
  const runnerNames = instances
    .map((inst) => inst.runnerName)
    .filter((name): name is string => Boolean(name));
  const runnerRows = await store.loadEc2RunnersByNames(runnerNames);
  const runnersByName = new Map(runnerRows.map((row) => [row.name, row]));

  const state = await classifyInstances(instances, runnersByName, deps, nowMs);

  if (state.toTerminate.length > 0) {
    try {
      await ec2.terminateInstances(
        state.toTerminate.map((item) => item.instanceId),
      );
      terminated = state.toTerminate;
      logger.info(
        { count: terminated.length, instances: terminated },
        "Terminated EC2 runner instances",
      );
    } catch (error) {
      logger.error({ err: error }, "Failed to terminate EC2 runner instances");
      errors.push(error);
      return {
        booting: state.booting,
        busy: state.busy,
        demand: 0,
        errors,
        idle: state.idle,
        launched,
        terminated,
      };
    }
  }

  const demand = await store.countEligibleGlobalJobs(config.runnerLabels);
  const activeFleet = state.booting + state.idle + state.busy;
  const availableCapacity = state.booting + state.idle;
  const unmetDemand = Math.max(0, demand - availableCapacity);
  const fleetHeadroom = Math.max(0, config.maxFleetSize - activeFleet);
  const toLaunch = Math.min(
    unmetDemand,
    fleetHeadroom,
    config.maxLaunchPerTick,
  );

  for (let i = 0; i < toLaunch; i += 1) {
    const runnerName = generateRunnerName();
    const { token } = await store.issueRegistrationToken(
      config.registrationTokenTtlSeconds,
    );
    const script = renderUserData({
      customLabels: config.customLabels,
      dindImage: config.dindImage,
      dockerMtu: config.dockerMtu,
      gatewayUrl: config.gatewayUrl,
      jobCpus: config.jobCpus,
      jobMemoryMb: config.jobMemoryMb,
      jobPidsLimit: config.jobPidsLimit,
      registrationToken: token,
      registryMirror: config.registryMirror,
      runnerName,
    });

    try {
      const result = await ec2.launchInstance({
        runnerName,
        subnetIndex: activeFleet + i,
        userDataBase64: encodeUserData(script),
      });
      launched.push({
        capacityType: result.capacityType,
        fallbackUsed: result.fallbackUsed,
        instanceId: result.instanceId,
        runnerName,
      });
      logger.info(
        {
          capacityType: result.capacityType,
          fallbackUsed: result.fallbackUsed,
          instanceId: result.instanceId,
          runnerName,
        },
        "Launched ephemeral EC2 runner",
      );
    } catch (error) {
      errors.push(error);
      logger.error({ err: error, runnerName }, "Failed to launch EC2 runner");
      try {
        await store.invalidateRegistrationToken(token);
      } catch (cleanupError) {
        logger.error(
          { err: cleanupError, runnerName },
          "Failed to invalidate unused registration token after launch failure",
        );
      }
      break;
    }
  }

  return {
    booting: state.booting + launched.length,
    busy: state.busy,
    demand,
    errors,
    idle: state.idle,
    launched,
    terminated,
  };
};

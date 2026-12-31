// oxlint-disable max-lines max-lines-per-function
import {
  DescribeInstancesCommand,
  RunInstancesCommand,
  TerminateInstancesCommand,
} from "@aws-sdk/client-ec2";
import {
  claimJob,
  countEligibleGlobalJobs,
  createPipeline,
  drainIdleRunnerForTermination,
  type Ec2RunnerState,
  finishJob,
  registerRunner,
} from "@libs/ci";
import { createDb, schema } from "@libs/database";
import { createLogger } from "@libs/logger";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sql/migrator";

import { parseScalerConfig, type ScalerConfig } from "./config";
import {
  createAwsEc2Client,
  type Ec2CommandSender,
  TAG_CAPACITY_TYPE,
  TAG_FLEET,
  TAG_MANAGED,
  TAG_RUNNER_NAME,
} from "./ec2";
import {
  createPgScalerStore,
  reconcileFleet,
  type ScalerStore,
} from "./scaler";
import {
  encodeUserData,
  renderAgentConfigToml,
  renderUserData,
} from "./user-data";

const silentLogger = createLogger({
  env: "development",
  level: "silent",
  namespace: "ec2-scaler-test",
  pretty: false,
});

const baseEnv = (): Record<string, string> => ({
  AWS_REGION: "us-east-1",
  DATABASE_URL: "postgres://postgres:postgres@localhost:5432/umbra",
  EC2_AMI_ID: "ami-0123456789abcdef0",
  EC2_ARCH: "amd64",
  EC2_BOOT_TIMEOUT_SECONDS: "300",
  EC2_CUSTOM_LABELS: "gpu,nvme",
  EC2_FLEET_NAME: "prod-global",
  EC2_GATEWAY_URL: "https://gateway.umbra.test",
  EC2_IDLE_COOLDOWN_SECONDS: "120",
  EC2_INSTANCE_PROFILE_NAME: "umbra-ci-runner-no-permissions",
  EC2_INSTANCE_TYPE: "c7i.xlarge",
  EC2_LAUNCH_TEMPLATE_ID: "lt-0123456789abcdef0",
  EC2_MAX_FLEET_SIZE: "4",
  EC2_MAX_LAUNCH_PER_TICK: "5",
  EC2_PREFER_SPOT: "true",
  EC2_REGISTRY_MIRROR: "http://10.0.1.50:5000",
  EC2_SECURITY_GROUP_IDS: "sg-111111",
  EC2_SUBNET_IDS: "subnet-aaa,subnet-bbb",
});

const baseConfig = (overrides: Partial<ScalerConfig> = {}): ScalerConfig => ({
  ...parseScalerConfig(baseEnv()),
  ...overrides,
});

const decodeUserData = (encoded: string | undefined): string =>
  Buffer.from(encoded ?? "", "base64").toString("utf8");

describe("parseScalerConfig", () => {
  test("parses valid environment and derives canonical EC2 runner labels", () => {
    const cfg = parseScalerConfig(baseEnv());
    expect(cfg.amiId).toBe("ami-0123456789abcdef0");
    expect(cfg.preferSpot).toBe(true);
    expect(cfg.subnetIds).toEqual(["subnet-aaa", "subnet-bbb"]);
    expect(cfg.securityGroupIds).toEqual(["sg-111111"]);
    expect(cfg.runnerLabels).toEqual([
      "arch:amd64",
      "gpu",
      "isolation:dind-vm",
      "nvme",
      "os:linux",
      "provider:ec2",
    ]);
  });

  test("rejects reserved custom label prefixes and malformed AMI IDs", () => {
    expect(() =>
      parseScalerConfig({ ...baseEnv(), EC2_CUSTOM_LABELS: "os:darwin" }),
    ).toThrow(/Reserved label prefix/i);

    expect(() =>
      parseScalerConfig({ ...baseEnv(), EC2_AMI_ID: "not-an-ami" }),
    ).toThrow();
  });
});

describe("User Data rendering", () => {
  test("renders hardened bash cloud-init script with escaped TOML config", () => {
    const script = renderUserData({
      customLabels: ["gpu", "nvme"],
      dindImage: "docker.io/library/docker@sha256:deadbeef",
      dockerMtu: 1450,
      gatewayUrl: "https://gateway.umbra.test",
      jobCpus: 4,
      jobMemoryMb: 8192,
      jobPidsLimit: 1024,
      registrationToken: "umbra_reg_secret_token_123",
      registryMirror: "http://10.0.1.50:5000",
      runnerName: String.raw`ec2-"quoted"\runner`,
    });

    expect(script).toStartWith("#!/usr/bin/env bash\nset -euo pipefail\numask 077\n");
    expect(script).toContain("cat > /etc/umbra/config.toml <<'UMBRA_CONFIG_EOF'");
    expect(script).toContain("chmod 0600 /etc/umbra/config.toml");
    expect(script).toContain("systemctl start umbra-docker-firewall.service");
    expect(script).toContain("systemctl start --no-block umbra-ci-agent-ephemeral.service");

    const toml = renderAgentConfigToml({
      customLabels: ["gpu", "nvme"],
      gatewayUrl: "https://gateway.umbra.test",
      registrationToken: "umbra_reg_secret_token_123",
      runnerName: String.raw`ec2-"quoted"\runner`,
    });
    expect(toml).toContain('gateway_url = "https://gateway.umbra.test"');
    expect(toml).toContain('registration_token = "umbra_reg_secret_token_123"');
    expect(toml).toContain(String.raw`name = "ec2-\"quoted\"\\runner"`);
    expect(toml).toContain("once = true");
    expect(toml).toContain('labels = ["gpu", "nvme"]');

    expect(decodeUserData(encodeUserData(script))).toBe(script);
  });
});

interface MockStoreState {
  demand: number;
  runners: Ec2RunnerState[];
  issuedTokens: string[];
  invalidatedTokens: string[];
  drainedRunnerIds: string[];
  markedOfflineIds: string[];
  refuseDrainIds?: Set<string>;
}

const createMockStore = (state: MockStoreState): ScalerStore => {
  let seq = 0;
  return {
    countEligibleGlobalJobs: () => Promise.resolve(state.demand),
    drainIdleRunnerForTermination: (runnerId) => {
      if (state.refuseDrainIds?.has(runnerId)) {
        return Promise.resolve(false);
      }
      state.drainedRunnerIds.push(runnerId);
      return Promise.resolve(true);
    },
    invalidateRegistrationToken: (token) => {
      state.invalidatedTokens.push(token);
      return Promise.resolve(true);
    },
    issueRegistrationToken: () => {
      seq += 1;
      const token = `umbra_reg_mock_${seq}`;
      state.issuedTokens.push(token);
      return Promise.resolve({ token });
    },
    loadEc2RunnersByNames: (names) => {
      const set = new Set(names);
      return Promise.resolve(state.runners.filter((r) => set.has(r.name)));
    },
    markFinishedRunnerOffline: (runnerId) => {
      state.markedOfflineIds.push(runnerId);
      return Promise.resolve();
    },
  };
};

describe("reconcileFleet (mocked @aws-sdk/client-ec2)", () => {
  test("falls back from Spot to On-Demand on InsufficientInstanceCapacity reusing the same single-use token", async () => {
    const runCalls: RunInstancesCommand[] = [];
    const sender: Ec2CommandSender = {
      send: ((command: unknown) => {
        if (command instanceof DescribeInstancesCommand) {
          return Promise.resolve({ Reservations: [] });
        }
        if (command instanceof RunInstancesCommand) {
          runCalls.push(command);
          if (runCalls.length === 1) {
            const err = new Error("Insufficient capacity");
            err.name = "InsufficientInstanceCapacity";
            return Promise.reject(err);
          }
          return Promise.resolve({ Instances: [{ InstanceId: "i-ondemand-001" }] });
        }
        return Promise.reject(new Error(`Unexpected command: ${String(command)}`));
      }) as Ec2CommandSender["send"],
    };

    const config = baseConfig();
    const ec2 = createAwsEc2Client(sender, config);
    const storeState: MockStoreState = {
      demand: 1,
      drainedRunnerIds: [],
      invalidatedTokens: [],
      issuedTokens: [],
      markedOfflineIds: [],
      runners: [],
    };

    const result = await reconcileFleet({
      config,
      ec2,
      generateRunnerName: () => "umbra-ec2-fallback",
      logger: silentLogger,
      store: createMockStore(storeState),
    });

    expect(result.errors).toEqual([]);
    expect(result.launched).toEqual([
      {
        capacityType: "on-demand",
        fallbackUsed: true,
        instanceId: "i-ondemand-001",
        runnerName: "umbra-ec2-fallback",
      },
    ]);
    expect(storeState.issuedTokens).toEqual(["umbra_reg_mock_1"]);
    expect(storeState.invalidatedTokens).toEqual([]);
    expect(runCalls).toHaveLength(2);

    const spotInput = runCalls[0]!.input;
    expect(spotInput.InstanceMarketOptions?.MarketType).toBe("spot");
    expect(spotInput.MetadataOptions).toEqual({
      HttpEndpoint: "enabled",
      HttpPutResponseHopLimit: 1,
      HttpTokens: "required",
    });
    expect(spotInput.IamInstanceProfile?.Name).toBe(
      "umbra-ci-runner-no-permissions",
    );
    expect(spotInput.TagSpecifications?.[0]?.Tags).toContainEqual({
      Key: TAG_CAPACITY_TYPE,
      Value: "spot",
    });

    const onDemandInput = runCalls[1]!.input;
    expect(onDemandInput.InstanceMarketOptions).toBeUndefined();
    expect(onDemandInput.TagSpecifications?.[0]?.Tags).toContainEqual({
      Key: TAG_CAPACITY_TYPE,
      Value: "on-demand",
    });
    // Both Spot attempt and On-Demand fallback carry the same single-use token.
    expect(onDemandInput.UserData).toBe(spotInput.UserData);
    expect(decodeUserData(onDemandInput.UserData)).toContain(
      'registration_token = "umbra_reg_mock_1"',
    );
  });

  test("does not fall back on non-capacity errors and invalidates unused registration token", async () => {
    let runCount = 0;
    const sender: Ec2CommandSender = {
      send: ((command: unknown) => {
        if (command instanceof DescribeInstancesCommand) {
          return Promise.resolve({ Reservations: [] });
        }
        if (command instanceof RunInstancesCommand) {
          runCount += 1;
          const err = new Error("Not authorized");
          err.name = "AuthFailure";
          return Promise.reject(err);
        }
        return Promise.reject(new Error(`Unexpected command: ${String(command)}`));
      }) as Ec2CommandSender["send"],
    };

    const config = baseConfig();
    const storeState: MockStoreState = {
      demand: 2,
      drainedRunnerIds: [],
      invalidatedTokens: [],
      issuedTokens: [],
      markedOfflineIds: [],
      runners: [],
    };

    const result = await reconcileFleet({
      config,
      ec2: createAwsEc2Client(sender, config),
      logger: silentLogger,
      store: createMockStore(storeState),
    });

    expect(runCount).toBe(1);
    expect(result.launched).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
    expect(storeState.issuedTokens).toEqual(["umbra_reg_mock_1"]);
    expect(storeState.invalidatedTokens).toEqual(["umbra_reg_mock_1"]);
  });

  test("issues a distinct single-use registration token per launched instance and respects fleet cap", async () => {
    const now = new Date("2026-12-31T12:00:00Z");
    const runCalls: RunInstancesCommand[] = [];
    let nextId = 0;

    const sender: Ec2CommandSender = {
      send: ((command: unknown) => {
        if (command instanceof DescribeInstancesCommand) {
          return Promise.resolve({
            Reservations: [
              {
                Instances: [
                  {
                    InstanceId: "i-busy-1",
                    LaunchTime: new Date("2026-12-31T11:50:00Z"),
                    State: { Name: "running" },
                    Tags: [
                      { Key: TAG_MANAGED, Value: "true" },
                      { Key: TAG_FLEET, Value: "prod-global" },
                      { Key: TAG_RUNNER_NAME, Value: "runner-busy-1" },
                    ],
                  },
                  {
                    InstanceId: "i-booting-1",
                    LaunchTime: new Date("2026-12-31T11:59:00Z"),
                    State: { Name: "pending" },
                    Tags: [
                      { Key: TAG_MANAGED, Value: "true" },
                      { Key: TAG_FLEET, Value: "prod-global" },
                      { Key: TAG_RUNNER_NAME, Value: "runner-booting-1" },
                    ],
                  },
                ],
              },
            ],
          });
        }
        if (command instanceof RunInstancesCommand) {
          runCalls.push(command);
          nextId += 1;
          return Promise.resolve({ Instances: [{ InstanceId: `i-new-${nextId}` }] });
        }
        return Promise.reject(new Error(`Unexpected command: ${String(command)}`));
      }) as Ec2CommandSender["send"],
    };

    // maxFleetSize = 4, active = 2 (1 busy + 1 booting), demand = 10 -> launch at most 2.
    const config = baseConfig({ maxFleetSize: 4, maxLaunchPerTick: 10 });
    const storeState: MockStoreState = {
      demand: 10,
      drainedRunnerIds: [],
      invalidatedTokens: [],
      issuedTokens: [],
      markedOfflineIds: [],
      runners: [
        {
          activeAttemptCount: 1,
          attemptCount: 1,
          createdAt: new Date("2026-12-31T11:51:00Z"),
          id: "r-busy-1",
          isOneShot: true,
          lastAttemptFinishedAt: null,
          lastHeartbeatAt: now,
          name: "runner-busy-1",
          revokedAt: null,
          status: "ONLINE",
        },
      ],
    };

    let nameSeq = 0;
    const result = await reconcileFleet({
      config,
      ec2: createAwsEc2Client(sender, config),
      generateRunnerName: () => {
        nameSeq += 1;
        return `umbra-ec2-new-${nameSeq}`;
      },
      logger: silentLogger,
      now: () => now,
      store: createMockStore(storeState),
    });

    expect(result.busy).toBe(1);
    expect(result.booting).toBe(3); // 1 existing + 2 newly launched
    expect(result.launched).toHaveLength(2);
    expect(storeState.issuedTokens).toEqual([
      "umbra_reg_mock_1",
      "umbra_reg_mock_2",
    ]);

    const ud1 = decodeUserData(runCalls[0]!.input.UserData);
    const ud2 = decodeUserData(runCalls[1]!.input.UserData);
    expect(ud1).toContain('registration_token = "umbra_reg_mock_1"');
    expect(ud1).toContain('name = "umbra-ec2-new-1"');
    expect(ud2).toContain('registration_token = "umbra_reg_mock_2"');
    expect(ud2).toContain('name = "umbra-ec2-new-2"');
    // Subnets rotate across launches.
    expect(runCalls[0]!.input.SubnetId).toBe("subnet-aaa");
    expect(runCalls[1]!.input.SubnetId).toBe("subnet-bbb");
  });

  test("scales to zero: terminates finished, idle-past-cooldown, and boot-timeout instances while sparing busy, fresh, and race-claimed runners", async () => {
    const now = new Date("2026-12-31T12:10:00Z");
    const terminatedBatches: string[][] = [];

    const sender: Ec2CommandSender = {
      send: ((command: unknown) => {
        if (command instanceof DescribeInstancesCommand) {
          // Exercise pagination across two pages.
          if (!command.input.NextToken) {
            return Promise.resolve({
              NextToken: "page-2",
              Reservations: [
                {
                  Instances: [
                    {
                      InstanceId: "i-finished",
                      LaunchTime: new Date("2026-12-31T12:00:00Z"),
                      State: { Name: "running" },
                      Tags: [
                        { Key: TAG_MANAGED, Value: "true" },
                        { Key: TAG_FLEET, Value: "prod-global" },
                        { Key: TAG_RUNNER_NAME, Value: "runner-finished" },
                      ],
                    },
                    {
                      InstanceId: "i-idle-stale",
                      LaunchTime: new Date("2026-12-31T12:00:00Z"),
                      State: { Name: "running" },
                      Tags: [
                        { Key: TAG_MANAGED, Value: "true" },
                        { Key: TAG_FLEET, Value: "prod-global" },
                        { Key: TAG_RUNNER_NAME, Value: "runner-idle-stale" },
                      ],
                    },
                    {
                      InstanceId: "i-boot-stuck",
                      LaunchTime: new Date("2026-12-31T12:00:00Z"), // 10 min > 5 min boot timeout
                      State: { Name: "running" },
                      Tags: [
                        { Key: TAG_MANAGED, Value: "true" },
                        { Key: TAG_FLEET, Value: "prod-global" },
                        { Key: TAG_RUNNER_NAME, Value: "runner-never-registered" },
                      ],
                    },
                  ],
                },
              ],
            });
          }
          return Promise.resolve({
            Reservations: [
              {
                Instances: [
                  {
                    InstanceId: "i-busy",
                    LaunchTime: new Date("2026-12-31T11:30:00Z"),
                    State: { Name: "running" },
                    Tags: [
                      { Key: TAG_MANAGED, Value: "true" },
                      { Key: TAG_FLEET, Value: "prod-global" },
                      { Key: TAG_RUNNER_NAME, Value: "runner-busy" },
                    ],
                  },
                  {
                    InstanceId: "i-idle-fresh",
                    LaunchTime: new Date("2026-12-31T12:08:30Z"),
                    State: { Name: "running" },
                    Tags: [
                      { Key: TAG_MANAGED, Value: "true" },
                      { Key: TAG_FLEET, Value: "prod-global" },
                      { Key: TAG_RUNNER_NAME, Value: "runner-idle-fresh" },
                    ],
                  },
                  {
                    InstanceId: "i-race-claimed",
                    LaunchTime: new Date("2026-12-31T12:00:00Z"),
                    State: { Name: "running" },
                    Tags: [
                      { Key: TAG_MANAGED, Value: "true" },
                      { Key: TAG_FLEET, Value: "prod-global" },
                      { Key: TAG_RUNNER_NAME, Value: "runner-race-claimed" },
                    ],
                  },
                ],
              },
            ],
          });
        }
        if (command instanceof TerminateInstancesCommand) {
          terminatedBatches.push(command.input.InstanceIds ?? []);
          return Promise.resolve({ TerminatingInstances: [] });
        }
        return Promise.reject(new Error(`Unexpected command: ${String(command)}`));
      }) as Ec2CommandSender["send"],
    };

    const config = baseConfig({
      bootTimeoutSeconds: 300,
      idleCooldownSeconds: 120,
    });
    const storeState: MockStoreState = {
      demand: 0,
      drainedRunnerIds: [],
      invalidatedTokens: [],
      issuedTokens: [],
      markedOfflineIds: [],
      refuseDrainIds: new Set(["r-race-claimed"]),
      runners: [
        {
          activeAttemptCount: 0,
          attemptCount: 1,
          createdAt: new Date("2026-12-31T12:01:00Z"),
          id: "r-finished",
          isOneShot: true,
          lastAttemptFinishedAt: new Date("2026-12-31T12:09:00Z"),
          lastHeartbeatAt: new Date("2026-12-31T12:09:00Z"),
          name: "runner-finished",
          revokedAt: null,
          status: "ONLINE",
        },
        {
          activeAttemptCount: 0,
          attemptCount: 0,
          createdAt: new Date("2026-12-31T12:05:00Z"), // 5 min > 2 min cooldown
          id: "r-idle-stale",
          isOneShot: true,
          lastAttemptFinishedAt: null,
          lastHeartbeatAt: now,
          name: "runner-idle-stale",
          revokedAt: null,
          status: "ONLINE",
        },
        {
          activeAttemptCount: 1,
          attemptCount: 1,
          createdAt: new Date("2026-12-31T11:31:00Z"),
          id: "r-busy",
          isOneShot: true,
          lastAttemptFinishedAt: null,
          lastHeartbeatAt: now,
          name: "runner-busy",
          revokedAt: null,
          status: "ONLINE",
        },
        {
          activeAttemptCount: 0,
          attemptCount: 0,
          createdAt: new Date("2026-12-31T12:09:00Z"), // 1 min < 2 min cooldown
          id: "r-idle-fresh",
          isOneShot: true,
          lastAttemptFinishedAt: null,
          lastHeartbeatAt: now,
          name: "runner-idle-fresh",
          revokedAt: null,
          status: "ONLINE",
        },
        {
          activeAttemptCount: 0,
          attemptCount: 0,
          createdAt: new Date("2026-12-31T12:05:00Z"),
          id: "r-race-claimed",
          isOneShot: true,
          lastAttemptFinishedAt: null,
          lastHeartbeatAt: now,
          name: "runner-race-claimed",
          revokedAt: null,
          status: "ONLINE",
        },
      ],
    };

    const result = await reconcileFleet({
      config,
      ec2: createAwsEc2Client(sender, config),
      logger: silentLogger,
      now: () => now,
      store: createMockStore(storeState),
    });

    expect(result.launched).toHaveLength(0);
    expect(result.errors).toEqual([]);
    expect(result.busy).toBe(2); // i-busy + i-race-claimed
    expect(result.idle).toBe(1); // i-idle-fresh
    expect(result.booting).toBe(0);
    expect(result.terminated).toEqual([
      {
        instanceId: "i-finished",
        reason: "finished",
        runnerName: "runner-finished",
      },
      {
        instanceId: "i-idle-stale",
        reason: "idle_cooldown",
        runnerName: "runner-idle-stale",
      },
      {
        instanceId: "i-boot-stuck",
        reason: "boot_timeout",
        runnerName: "runner-never-registered",
      },
    ]);
    expect(terminatedBatches).toEqual([
      ["i-finished", "i-idle-stale", "i-boot-stuck"],
    ]);
    expect(storeState.markedOfflineIds).toEqual(["r-finished"]);
    expect(storeState.drainedRunnerIds).toEqual(["r-idle-stale"]);
  });

  test("does not over-launch when booting and idle runners already satisfy demand", async () => {
    const now = new Date("2026-12-31T12:00:00Z");
    let runCalls = 0;

    const sender: Ec2CommandSender = {
      send: ((command: unknown) => {
        if (command instanceof DescribeInstancesCommand) {
          return Promise.resolve({
            Reservations: [
              {
                Instances: [
                  {
                    InstanceId: "i-boot-1",
                    LaunchTime: new Date("2026-12-31T11:59:30Z"),
                    State: { Name: "pending" },
                    Tags: [
                      { Key: TAG_MANAGED, Value: "true" },
                      { Key: TAG_FLEET, Value: "prod-global" },
                      { Key: TAG_RUNNER_NAME, Value: "runner-boot-1" },
                    ],
                  },
                  {
                    InstanceId: "i-idle-1",
                    LaunchTime: new Date("2026-12-31T11:59:00Z"),
                    State: { Name: "running" },
                    Tags: [
                      { Key: TAG_MANAGED, Value: "true" },
                      { Key: TAG_FLEET, Value: "prod-global" },
                      { Key: TAG_RUNNER_NAME, Value: "runner-idle-1" },
                    ],
                  },
                ],
              },
            ],
          });
        }
        if (command instanceof RunInstancesCommand) {
          runCalls += 1;
          return Promise.resolve({
            Instances: [{ InstanceId: "i-should-not-launch" }],
          });
        }
        return Promise.reject(new Error(`Unexpected command: ${String(command)}`));
      }) as Ec2CommandSender["send"],
    };

    const config = baseConfig();
    const storeState: MockStoreState = {
      demand: 2,
      drainedRunnerIds: [],
      invalidatedTokens: [],
      issuedTokens: [],
      markedOfflineIds: [],
      runners: [
        {
          activeAttemptCount: 0,
          attemptCount: 0,
          createdAt: new Date("2026-12-31T11:59:30Z"),
          id: "r-idle-1",
          isOneShot: true,
          lastAttemptFinishedAt: null,
          lastHeartbeatAt: now,
          name: "runner-idle-1",
          revokedAt: null,
          status: "ONLINE",
        },
      ],
    };

    const result = await reconcileFleet({
      config,
      ec2: createAwsEc2Client(sender, config),
      logger: silentLogger,
      now: () => now,
      store: createMockStore(storeState),
    });

    expect(runCalls).toBe(0);
    expect(result.launched).toHaveLength(0);
    expect(result.booting).toBe(1);
    expect(result.idle).toBe(1);
  });
});

const pgUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!pgUrl)("reconcileFleet against real PostgreSQL", () => {
  let database: ReturnType<typeof createDb>;
  const organizations: string[] = [];
  const runnerIds: string[] = [];

  beforeAll(async () => {
    database = createDb(pgUrl!, {}, { max: 10 });
    await migrate(database.client, {
      migrationsFolder: `${import.meta.dir}/../../../libs/database/migrations`,
    });
  });

  afterAll(async () => {
    if (organizations.length > 0) {
      await database.client
        .delete(schema.organization)
        .where(inArray(schema.organization.id, organizations));
    }
    if (runnerIds.length > 0) {
      await database.client
        .delete(schema.runners)
        .where(inArray(schema.runners.id, runnerIds));
    }
    await database.close();
  });

  const createOrgWithLimits = async (limits: {
    allowGlobalFleet: boolean;
    maxConcurrentJobs: number;
  }) => {
    const id = Bun.randomUUIDv7();
    organizations.push(id);
    await database.client
      .insert(schema.organization)
      .values({ createdAt: new Date(), id, name: id, slug: id });
    await database.client.insert(schema.organizationLimits).values({
      allowGlobalFleet: limits.allowGlobalFleet,
      maxConcurrentJobs: limits.maxConcurrentJobs,
      organizationId: id,
    });
    const [project] = await database.client
      .insert(schema.projects)
      .values({
        name: "repo",
        organizationId: id,
        repoUrl: "https://github.com/umbra/test",
      })
      .returning();
    return { organizationId: id, projectId: project!.id };
  };

  const enqueueJobs = (
    tenant: { organizationId: string; projectId: string },
    jobsDef: Record<string, { runs_on?: string[] }>,
    trust: "trusted" | "untrusted" = "trusted",
  ) =>
    createPipeline(database.client, {
      commitSha: "a".repeat(40),
      organizationId: tenant.organizationId,
      projectId: tenant.projectId,
      ref: "refs/heads/main",
      source: JSON.stringify({
        jobs: Object.fromEntries(
          Object.entries(jobsDef).map(([name, def]) => [
            name,
            { ...def, steps: [{ image: "alpine", name: "run", run: "true" }] },
          ]),
        ),
        version: 1,
      }),
      triggerType: trust === "untrusted" ? "pull_request" : "push",
      trust,
    });

  test("enforces allow_global_fleet, concurrency headroom, single-use tokens, and atomic idle draining", async () => {
    const db = database.client;
    const store = createPgScalerStore(db);
    const config = baseConfig({
      customLabels: [],
      maxFleetSize: 5,
    });

    // Org A: allowGlobalFleet = true, maxConcurrentJobs = 2, 3 eligible jobs (including untrusted) + 1 ineligible (darwin)
    const orgA = await createOrgWithLimits({
      allowGlobalFleet: true,
      maxConcurrentJobs: 2,
    });
    await enqueueJobs(orgA, {
      "job-1": { runs_on: ["os:linux", "arch:amd64"] },
      "job-2": { runs_on: ["os:linux"] },
      "job-darwin": { runs_on: ["os:darwin"] },
    });
    await enqueueJobs(orgA, { "job-pr": { runs_on: ["os:linux"] } }, "untrusted");

    // Org B: allowGlobalFleet = false -> must NOT create EC2 demand.
    const orgB = await createOrgWithLimits({
      allowGlobalFleet: false,
      maxConcurrentJobs: 5,
    });
    await enqueueJobs(orgB, { "job-private": { runs_on: ["os:linux"] } });

    // Eligible demand should be capped by Org A's maxConcurrentJobs = 2.
    const demand = await countEligibleGlobalJobs(db, config.runnerLabels);
    expect(demand).toBe(2);

    // Run reconcileFleet with mocked EC2: launches 2 instances with single-use tokens.
    const launchedInstances: {
      instanceId: string;
      runnerName: string;
      userData: string;
    }[] = [];
    const terminatedIds: string[] = [];

    const sender: Ec2CommandSender = {
      send: ((command: unknown) => {
        if (command instanceof DescribeInstancesCommand) {
          return Promise.resolve({
            Reservations: [
              {
                Instances: launchedInstances
                  .filter((i) => !terminatedIds.includes(i.instanceId))
                  .map((i) => ({
                    InstanceId: i.instanceId,
                    LaunchTime: new Date("2020-01-01T00:00:00Z"),
                    State: { Name: "running" },
                    Tags: [
                      { Key: TAG_MANAGED, Value: "true" },
                      { Key: TAG_FLEET, Value: config.fleetName },
                      { Key: TAG_RUNNER_NAME, Value: i.runnerName },
                    ],
                  })),
              },
            ],
          });
        }
        if (command instanceof RunInstancesCommand) {
          const id = `i-pg-${launchedInstances.length + 1}`;
          const nameTag = command.input.TagSpecifications?.[0]?.Tags?.find(
            (t) => t.Key === TAG_RUNNER_NAME,
          )?.Value;
          launchedInstances.push({
            instanceId: id,
            runnerName: nameTag ?? "",
            userData: decodeUserData(command.input.UserData),
          });
          return Promise.resolve({ Instances: [{ InstanceId: id }] });
        }
        if (command instanceof TerminateInstancesCommand) {
          terminatedIds.push(...(command.input.InstanceIds ?? []));
          return Promise.resolve({ TerminatingInstances: [] });
        }
        return Promise.reject(new Error(`Unexpected command: ${String(command)}`));
      }) as Ec2CommandSender["send"],
    };

    const ec2 = createAwsEc2Client(sender, config);
    const tick1 = await reconcileFleet({ config, ec2, logger: silentLogger, store });
    expect(tick1.launched).toHaveLength(2);

    // Extract single-use token from instance 1 User Data and redeem it once.
    const tokenMatch = launchedInstances[0]!.userData.match(
      /registration_token = "([^"]+)"/,
    );
    expect(tokenMatch?.[1]).toStartWith("umbra_reg_");
    const regToken1 = tokenMatch![1]!;

    const reg1 = await registerRunner(db, {
      arch: "amd64",
      isOneShot: true,
      isolationTier: "dind-vm",
      name: launchedInstances[0]!.runnerName,
      os: "linux",
      provider: "ec2",
      registrationToken: regToken1,
    });
    expect(reg1.ok).toBe(true);
    if (!reg1.ok) {
      throw new Error("expected registration to succeed");
    }
    runnerIds.push(reg1.runner.id);

    // Reusing the same registration token MUST fail (single-use invariant).
    const replay = await registerRunner(db, {
      arch: "amd64",
      isOneShot: true,
      isolationTier: "dind-vm",
      name: "replay-attacker",
      os: "linux",
      provider: "ec2",
      registrationToken: regToken1,
    });
    expect(replay.ok).toBe(false);

    // Runner 1 claims and finishes a job.
    const claimed = await claimJob(db, reg1.runner.id);
    expect(claimed).toBeDefined();
    await finishJob(
      db,
      {
        attempt: claimed!.job.attempt,
        jobId: claimed!.job.id,
        runnerId: reg1.runner.id,
      },
      { exitCode: 0, outcome: "SUCCEEDED" },
    );

    // Instance 2 registers, stays idle, and is drained atomically before termination.
    const tokenMatch2 = launchedInstances[1]!.userData.match(
      /registration_token = "([^"]+)"/,
    );
    const reg2 = await registerRunner(db, {
      arch: "amd64",
      isOneShot: true,
      isolationTier: "dind-vm",
      name: launchedInstances[1]!.runnerName,
      os: "linux",
      provider: "ec2",
      registrationToken: tokenMatch2![1]!,
    });
    expect(reg2.ok).toBe(true);
    if (!reg2.ok) {
      throw new Error("expected second registration to succeed");
    }
    runnerIds.push(reg2.runner.id);

    const drained = await drainIdleRunnerForTermination(db, reg2.runner.id);
    expect(drained).toBe(true);
    // Once drained/revoked, claimJob must NEVER hand it a job.
    const afterDrainClaim = await claimJob(db, reg2.runner.id);
    expect(afterDrainClaim).toBeUndefined();

    // Reconcile again: both finished runner 1 and revoked runner 2 are terminated.
    const tick2 = await reconcileFleet({
      config: { ...config, maxFleetSize: 1 },
      ec2,
      logger: silentLogger,
      store,
    });
    expect(tick2.terminated.map((t) => t.instanceId).toSorted()).toEqual([
      "i-pg-1",
      "i-pg-2",
    ]);

    // Verify runner 1 was marked OFFLINE in PostgreSQL.
    const [r1Row] = await db
      .select({ status: schema.runners.status })
      .from(schema.runners)
      .where(eq(schema.runners.id, reg1.runner.id));
    expect(r1Row?.status).toBe("OFFLINE");
  });
});

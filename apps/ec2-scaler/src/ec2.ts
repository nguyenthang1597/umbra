import {
  DescribeInstancesCommand,
  type EC2Client,
  type _InstanceType,
  RunInstancesCommand,
  type RunInstancesCommandInput,
  TerminateInstancesCommand,
} from "@aws-sdk/client-ec2";

import type { ScalerConfig } from "./config";

export const TAG_MANAGED = "umbra:managed";
export const TAG_FLEET = "umbra:fleet";
export const TAG_RUNNER_NAME = "umbra:runner-name";
export const TAG_CAPACITY_TYPE = "umbra:capacity-type";

export type CapacityType = "spot" | "on-demand";

export interface ManagedInstance {
  instanceId: string;
  runnerName: string | null;
  state: "pending" | "running";
  launchTime: Date;
  capacityType: CapacityType | null;
}

export interface LaunchInstanceInput {
  runnerName: string;
  userDataBase64: string;
  subnetIndex: number;
}

export interface LaunchInstanceResult {
  instanceId: string;
  capacityType: CapacityType;
  fallbackUsed: boolean;
}

export interface Ec2FleetClient {
  listManagedInstances: () => Promise<ManagedInstance[]>;
  launchInstance: (input: LaunchInstanceInput) => Promise<LaunchInstanceResult>;
  terminateInstances: (instanceIds: string[]) => Promise<void>;
}

/** Minimal EC2 SDK client surface used by this adapter. */
export interface Ec2CommandSender {
  send: EC2Client["send"];
}

const SPOT_FALLBACK_CODES = new Set([
  "InsufficientCapacity",
  "InsufficientInstanceCapacity",
  "MaxSpotInstanceCountExceeded",
  "SpotMaxPriceTooLow",
]);

const TERMINATE_BATCH_SIZE = 100;

/** True when AWS rejected a Spot launch due to capacity/price constraints. */
export const isSpotCapacityError = (error: unknown): boolean => {
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as {
    Code?: unknown;
    code?: unknown;
    name?: unknown;
  };
  for (const field of [candidate.Code, candidate.code, candidate.name]) {
    if (typeof field === "string" && SPOT_FALLBACK_CODES.has(field)) {
      return true;
    }
  }
  return false;
};

const getTag = (
  tags: { Key?: string; Value?: string }[] | undefined,
  key: string,
): string | null => {
  const match = tags?.find((tag) => tag.Key === key);
  return match?.Value ?? null;
};

const buildRunInstancesInput = (
  config: ScalerConfig,
  input: LaunchInstanceInput,
  capacityType: CapacityType,
): RunInstancesCommandInput => {
  const subnetId =
    config.subnetIds.length > 0
      ? config.subnetIds[input.subnetIndex % config.subnetIds.length]
      : undefined;

  const params: RunInstancesCommandInput = {
    ImageId: config.amiId,
    InstanceType: config.instanceType as _InstanceType,
    MaxCount: 1,
    // Always enforce IMDSv2 with hop limit 1 so containers cannot reach IMDS.
    MetadataOptions: {
      HttpEndpoint: "enabled",
      HttpPutResponseHopLimit: 1,
      HttpTokens: "required",
    },
    MinCount: 1,
    TagSpecifications: [
      {
        ResourceType: "instance",
        Tags: [
          { Key: "Name", Value: input.runnerName },
          { Key: TAG_MANAGED, Value: "true" },
          { Key: TAG_FLEET, Value: config.fleetName },
          { Key: TAG_RUNNER_NAME, Value: input.runnerName },
          { Key: TAG_CAPACITY_TYPE, Value: capacityType },
        ],
      },
    ],
    UserData: input.userDataBase64,
  };

  if (config.launchTemplateId) {
    params.LaunchTemplate = {
      LaunchTemplateId: config.launchTemplateId,
      Version: config.launchTemplateVersion,
    };
  }
  if (config.instanceProfileName) {
    params.IamInstanceProfile = { Name: config.instanceProfileName };
  }
  if (subnetId) {
    params.SubnetId = subnetId;
  }
  if (config.securityGroupIds.length > 0) {
    params.SecurityGroupIds = config.securityGroupIds;
  }
  if (capacityType === "spot") {
    params.InstanceMarketOptions = {
      MarketType: "spot",
      SpotOptions: {
        InstanceInterruptionBehavior: "terminate",
        SpotInstanceType: "one-time",
      },
    };
  }

  return params;
};

/** Creates the AWS EC2 fleet adapter backed by `@aws-sdk/client-ec2`. */
export const createAwsEc2Client = (
  client: Ec2CommandSender,
  config: ScalerConfig,
): Ec2FleetClient => {
  const runOnce = async (
    input: LaunchInstanceInput,
    capacityType: CapacityType,
  ): Promise<string> => {
    const response = await client.send(
      new RunInstancesCommand(buildRunInstancesInput(config, input, capacityType)),
    );
    const instanceId = response.Instances?.[0]?.InstanceId;
    if (!instanceId) {
      throw new Error("EC2 RunInstances returned no instance ID");
    }
    return instanceId;
  };

  return {
    async launchInstance(input) {
      if (config.preferSpot) {
        try {
          const instanceId = await runOnce(input, "spot");
          return { capacityType: "spot", fallbackUsed: false, instanceId };
        } catch (error) {
          if (!isSpotCapacityError(error)) {
            throw error;
          }
          const instanceId = await runOnce(input, "on-demand");
          return { capacityType: "on-demand", fallbackUsed: true, instanceId };
        }
      }
      const instanceId = await runOnce(input, "on-demand");
      return { capacityType: "on-demand", fallbackUsed: false, instanceId };
    },

    async listManagedInstances() {
      const instances: ManagedInstance[] = [];
      let nextToken: string | undefined;

      do {
        const response = await client.send(
          new DescribeInstancesCommand({
            Filters: [
              { Name: `tag:${TAG_MANAGED}`, Values: ["true"] },
              { Name: `tag:${TAG_FLEET}`, Values: [config.fleetName] },
              { Name: "instance-state-name", Values: ["pending", "running"] },
            ],
            NextToken: nextToken,
          }),
        );

        for (const reservation of response.Reservations ?? []) {
          for (const instance of reservation.Instances ?? []) {
            const state = instance.State?.Name;
            if (
              !instance.InstanceId ||
              (state !== "pending" && state !== "running")
            ) {
              continue;
            }
            const rawCapacity = getTag(instance.Tags, TAG_CAPACITY_TYPE);
            const capacityType: CapacityType | null =
              rawCapacity === "spot" || rawCapacity === "on-demand"
                ? rawCapacity
                : null;
            instances.push({
              capacityType,
              instanceId: instance.InstanceId,
              launchTime: instance.LaunchTime ?? new Date(0),
              runnerName: getTag(instance.Tags, TAG_RUNNER_NAME),
              state,
            });
          }
        }
        nextToken = response.NextToken;
      } while (nextToken);

      return instances;
    },

    async terminateInstances(instanceIds) {
      for (let i = 0; i < instanceIds.length; i += TERMINATE_BATCH_SIZE) {
        const batch = instanceIds.slice(i, i + TERMINATE_BATCH_SIZE);
        await client.send(
          new TerminateInstancesCommand({ InstanceIds: batch }),
        );
      }
    },
  };
};

import { parseKeyring } from "@libs/ci";
import { githubConfigFromEnv } from "@libs/github";
import {
  registryConfigFromEnv,
  requireStorageConfigFromEnv,
} from "@libs/storage";
import z from "zod";

const EnvSchema = z.object({
  DATABASE_URL: z.url(),
  ENCRYPTION_KEYS: z.string().transform(parseKeyring),
  ENV: z.enum(["development", "production", "staging"]).default("development"),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }).default("redis://localhost:6379"),
  RUNNER_GATEWAY_PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
});

export const loadConfig = (env: Record<string, string | undefined>) => {
  const parsed = EnvSchema.parse(env);
  return {
    databaseUrl: parsed.DATABASE_URL,
    env: parsed.ENV,
    github: githubConfigFromEnv(env),
    keyring: parsed.ENCRYPTION_KEYS,
    port: parsed.RUNNER_GATEWAY_PORT,
    redisUrl: parsed.REDIS_URL,
    registry: registryConfigFromEnv(env),
    storage: requireStorageConfigFromEnv(env),
  };
};

export type GatewayConfig = ReturnType<typeof loadConfig>;

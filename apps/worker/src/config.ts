import { githubConfigFromEnv } from "@libs/github";
import { z } from "zod";

const ConfigSchema = z.object({
  DATABASE_URL: z.url(),
  ENV: z.enum(["development", "production", "staging"]).default("development"),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }).default("redis://localhost:6379"),
});

const env = ConfigSchema.parse(process.env);

export const config = {
  databaseUrl: env.DATABASE_URL,
  env: env.ENV,
  github: githubConfigFromEnv(process.env),
  redisUrl: env.REDIS_URL,
};

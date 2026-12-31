// oxlint-disable id-length no-magic-numbers typescript/no-non-null-assertion
import { parseKeyring } from "@libs/ci";
import { githubConfigFromEnv } from "@libs/github";
import z from "zod";

const EnvSchema = z.object({
  BETTER_AUTH_URL: z.url().optional(),
  DATABASE_URL: z.url(),
  ENCRYPTION_KEYS: z.string().transform(parseKeyring),
  ENV: z.enum(["development", "production", "staging"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }).default("redis://localhost:6379"),
  SECRETS: z
    .string()
    .regex(
      /^\d+:[a-zA-Z0-9._-]+(,\d+:[a-zA-Z0-9._-]+)*$/,
      "Expected format: number:token (at least one pair)",
    )
    .transform((value) =>
      value.split(",").map((secret) => {
        const [version, token] = secret.split(":");
        return {
          value: token!.trim(),
          version: Math.trunc(Number(version!)),
        };
      }),
    ),
});

// oxlint-disable-next-line no-undef
const env = EnvSchema.parse(Bun.env);

export const config = {
  baseUrl: env.BETTER_AUTH_URL,
  databaseUrl: env.DATABASE_URL,
  env: env.ENV,
  github: githubConfigFromEnv(Bun.env),
  keyring: env.ENCRYPTION_KEYS,
  port: env.PORT,
  redisUrl: env.REDIS_URL,
  secrets: env.SECRETS,
};

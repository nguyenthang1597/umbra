// oxlint-disable id-length no-magic-numbers typescript/no-non-null-assertion
import { parseKeyring } from "@libs/ci";
import { githubConfigFromEnv } from "@libs/github";
import { storageConfigFromEnv } from "@libs/storage";
import z from "zod";

const parseOriginList = (raw: string | undefined): string[] => {
  if (!raw) {
    return [];
  }
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => new URL(entry).origin);
};

const EnvSchema = z.object({
  ALLOW_PRIVATE_WEBHOOK_URLS: z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((value) => value === "true" || value === "1"),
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
  TRUSTED_ORIGINS: z.string().optional(),
  WEB_ORIGIN: z.url().optional(),
});

// oxlint-disable-next-line no-undef
const env = EnvSchema.parse(Bun.env);

const buildTrustedOrigins = (): string[] => {
  const origins = new Set<string>();
  if (env.BETTER_AUTH_URL) {
    origins.add(new URL(env.BETTER_AUTH_URL).origin);
  }
  if (env.WEB_ORIGIN) {
    origins.add(new URL(env.WEB_ORIGIN).origin);
  }
  for (const origin of parseOriginList(env.TRUSTED_ORIGINS)) {
    origins.add(origin);
  }
  if (env.ENV === "development") {
    origins.add("http://localhost:5173");
    origins.add("http://127.0.0.1:5173");
    origins.add(`http://localhost:${env.PORT}`);
    origins.add(`http://127.0.0.1:${env.PORT}`);
  }
  return [...origins];
};

const resolveWebOrigin = (): string | undefined => {
  if (env.WEB_ORIGIN) {
    return new URL(env.WEB_ORIGIN).origin;
  }
  if (env.ENV === "development") {
    return "http://localhost:5173";
  }
  return undefined;
};

export const config = {
  allowPrivateWebhookUrls: Boolean(env.ALLOW_PRIVATE_WEBHOOK_URLS),
  baseUrl: env.BETTER_AUTH_URL,
  databaseUrl: env.DATABASE_URL,
  env: env.ENV,
  github: githubConfigFromEnv(Bun.env),
  keyring: env.ENCRYPTION_KEYS,
  port: env.PORT,
  redisUrl: env.REDIS_URL,
  secrets: env.SECRETS,
  storage: storageConfigFromEnv(Bun.env),
  trustedOrigins: buildTrustedOrigins(),
  webOrigin: resolveWebOrigin(),
};

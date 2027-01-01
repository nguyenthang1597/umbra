import { parseKeyring, parseRetentionConfig } from "@libs/ci";
import { githubConfigFromEnv } from "@libs/github";
import { registryConfigFromEnv, storageConfigFromEnv } from "@libs/storage";
import { z } from "zod";

const ConfigSchema = z.object({
  ALLOW_PRIVATE_WEBHOOK_URLS: z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((value) => value === "true" || value === "1"),
  DATABASE_URL: z.url(),
  ENCRYPTION_KEYS: z
    .string()
    .optional()
    .transform((value) => (value ? parseKeyring(value) : undefined)),
  ENV: z.enum(["development", "production", "staging"]).default("development"),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }).default("redis://localhost:6379"),
  WEB_ORIGIN: z.url().optional(),
  WORKER_METRICS_PORT: z.preprocess(
    (value) => (value === undefined || value === "" ? undefined : Number(value)),
    z.number().int().min(1).max(65_535).optional(),
  ),
});

const EmailSchema = z.object({
  EMAIL_FROM: z.string().min(1),
  RESEND_API_KEY: z.string().min(1),
  RESEND_API_URL: z.url().default("https://api.resend.com"),
});

const emailConfigFromEnv = (env: Record<string, string | undefined>) => {
  const set = Object.fromEntries(Object.entries(env).filter(([, v]) => v));
  if (!("RESEND_API_KEY" in set) && !("EMAIL_FROM" in set)) {
    return;
  }
  const parsed = EmailSchema.parse(set);
  return {
    apiKey: parsed.RESEND_API_KEY,
    apiUrl: parsed.RESEND_API_URL.replace(/\/$/, ""),
    from: parsed.EMAIL_FROM,
  };
};

export type EmailConfig = NonNullable<ReturnType<typeof emailConfigFromEnv>>;

const env = ConfigSchema.parse(process.env);

export const config = {
  allowPrivateWebhookUrls: Boolean(env.ALLOW_PRIVATE_WEBHOOK_URLS),
  databaseUrl: env.DATABASE_URL,
  email: emailConfigFromEnv(process.env),
  env: env.ENV,
  github: githubConfigFromEnv(process.env),
  keyring: env.ENCRYPTION_KEYS,
  metricsPort: env.WORKER_METRICS_PORT,
  redisUrl: env.REDIS_URL,
  registry: registryConfigFromEnv(process.env),
  retention: parseRetentionConfig(process.env),
  storage: storageConfigFromEnv(process.env),
  webOrigin: env.WEB_ORIGIN,
};

import z from "zod";

const StorageSchema = z.object({
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  S3_ENDPOINT: z.url(),
  S3_PUBLIC_ENDPOINT: z.url().optional(),
  S3_REGION: z.string().min(1).default("us-east-1"),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
});

const parseStorage = (values: Record<string, string | undefined>) => {
  const parsed = StorageSchema.parse(values);
  return {
    accessKeyId: parsed.S3_ACCESS_KEY_ID,
    bucket: parsed.S3_BUCKET,
    endpoint: parsed.S3_ENDPOINT,
    publicEndpoint: parsed.S3_PUBLIC_ENDPOINT ?? parsed.S3_ENDPOINT,
    region: parsed.S3_REGION,
    secretAccessKey: parsed.S3_SECRET_ACCESS_KEY,
  };
};

/**
 * Storage is optional for services that do not always have S3 configured, but
 * a partly configured store is an error.
 */
export const storageConfigFromEnv = (
  env: Record<string, string | undefined>,
) => {
  const set = Object.fromEntries(Object.entries(env).filter(([, v]) => v));
  if (!Object.keys(StorageSchema.shape).some((key) => key in set)) {
    return;
  }
  return parseStorage(set);
};

/** Strictly requires S3 configuration to be present and valid. */
export const requireStorageConfigFromEnv = (
  env: Record<string, string | undefined>,
) => {
  const set = Object.fromEntries(Object.entries(env).filter(([, v]) => v));
  return parseStorage(set);
};

export type StorageConfig = ReturnType<typeof parseStorage>;

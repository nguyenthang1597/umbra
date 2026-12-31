import { createHash, createHmac } from "node:crypto";

import type { StorageConfig } from "./config";

const EMPTY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const hmac = (key: string | Buffer, data: string) =>
  createHmac("sha256", key).update(data).digest();

/** Issues a SigV4-signed `PUT /<bucket>` to create the bucket if absent. */
const putBucket = (config: StorageConfig) => {
  const endpoint = new URL(config.endpoint);
  const path = `/${encodeURIComponent(config.bucket)}`;
  const url = `${endpoint.origin}${path}`;
  const now = new Date();
  const amzDate = now.toISOString().replaceAll(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const {host} = endpoint;

  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${EMPTY_SHA256}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = [
    "PUT",
    path,
    "",
    canonicalHeaders,
    signedHeaders,
    EMPTY_SHA256,
  ].join("\n");
  const scope = `${dateStamp}/${config.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");

  const kDate = hmac(`AWS4${config.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, config.region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning)
    .update(stringToSign)
    .digest("hex");

  return fetch(url, {
    headers: {
      authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      "x-amz-content-sha256": EMPTY_SHA256,
      "x-amz-date": amzDate,
    },
    method: "PUT",
  });
};

export interface ObjectStore {
  ensureBucket: () => Promise<void>;
  putObject: (
    key: string,
    body: string | Uint8Array,
    contentType?: string,
  ) => Promise<void>;
  getObjectText: (key: string) => Promise<string | null>;
  listKeys: (prefix: string) => Promise<string[]>;
  deleteObject: (key: string) => Promise<void>;
  presignPut: (
    key: string,
    options: { expiresInSeconds: number; contentType?: string },
  ) => string;
  presignGet: (key: string, options: { expiresInSeconds: number }) => string;
}

const isMissingObjectError = (error: unknown): boolean => {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = "code" in error ? String(error.code) : "";
  const message = "message" in error ? String(error.message) : "";
  return (
    code === "NoSuchKey" ||
    code === "ERR_S3_INVALID_PATH" ||
    message.includes("NoSuchKey") ||
    message.includes("404")
  );
};

/** Creates an S3-compatible object store backed by Bun's native S3Client. */
export const createObjectStore = (config: StorageConfig): ObjectStore => {
  const client = new Bun.S3Client({
    accessKeyId: config.accessKeyId,
    bucket: config.bucket,
    endpoint: config.endpoint,
    region: config.region,
    secretAccessKey: config.secretAccessKey,
  });

  const presigner =
    config.publicEndpoint === config.endpoint
      ? client
      : new Bun.S3Client({
          accessKeyId: config.accessKeyId,
          bucket: config.bucket,
          endpoint: config.publicEndpoint,
          region: config.region,
          secretAccessKey: config.secretAccessKey,
        });

  let bucketReady: Promise<void> | undefined;

  const ensureBucket = () => {
    if (!bucketReady) {
      bucketReady = (async () => {
        const response = await putBucket(config);
        // 200 = created, 409 = BucketAlreadyOwnedByYou / BucketAlreadyExists.
        if (!response.ok && response.status !== 409) {
          const text = await response.text();
          bucketReady = undefined;
          throw new Error(
            `Could not ensure S3 bucket "${config.bucket}": HTTP ${response.status} ${text}`,
          );
        }
      })();
    }
    return bucketReady;
  };

  return {
    async deleteObject(key) {
      try {
        await client.delete(key);
      } catch (error) {
        if (!isMissingObjectError(error)) {
          throw error;
        }
      }
    },

    ensureBucket,

    async getObjectText(key) {
      try {
        return await client.file(key).text();
      } catch (error) {
        if (isMissingObjectError(error)) {
          return null;
        }
        throw error;
      }
    },

    async listKeys(prefix) {
      const keys: string[] = [];
      let continuationToken: string | undefined;
      for (;;) {
        const page = await client.list({
          continuationToken,
          maxKeys: 1000,
          prefix,
        });
        for (const item of page.contents ?? []) {
          if (item.key) {
            keys.push(item.key);
          }
        }
        if (!page.isTruncated || !page.nextContinuationToken) {
          break;
        }
        continuationToken = page.nextContinuationToken;
      }
      return keys.toSorted();
    },

    presignGet(key, { expiresInSeconds }) {
      return presigner.presign(key, {
        expiresIn: expiresInSeconds,
        method: "GET",
      });
    },

    presignPut(key, { expiresInSeconds, contentType }) {
      return presigner.presign(key, {
        expiresIn: expiresInSeconds,
        method: "PUT",
        ...(contentType ? { type: contentType } : {}),
      });
    },

    async putObject(key, body, contentType) {
      await ensureBucket();
      await client.write(key, body, contentType ? { type: contentType } : {});
    },
  };
};

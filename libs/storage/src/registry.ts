import { createHash, createPublicKey, createSign } from "node:crypto";
import z from "zod";

const RegistrySchema = z.object({
  REGISTRY_TOKEN_ISSUER: z.string().min(1).default("umbra-control-plane"),
  REGISTRY_TOKEN_PRIVATE_KEY: z
    .string()
    .min(1)
    .transform((value) => value.replaceAll(String.raw`\n`, "\n")),
  REGISTRY_TOKEN_SERVICE: z.string().min(1).default("umbra-registry"),
  REGISTRY_URL: z.string().min(1),
});

export interface RegistryConfig {
  issuer: string;
  privateKey: string;
  registryUrl: string;
  service: string;
}

/** Optional BuildKit cache registry configuration. */
export const registryConfigFromEnv = (
  env: Record<string, string | undefined>,
): RegistryConfig | undefined => {
  const set = Object.fromEntries(Object.entries(env).filter(([, v]) => v));
  if (!("REGISTRY_URL" in set) && !("REGISTRY_TOKEN_PRIVATE_KEY" in set)) {
    return;
  }
  const parsed = RegistrySchema.parse(set);
  return {
    issuer: parsed.REGISTRY_TOKEN_ISSUER,
    privateKey: parsed.REGISTRY_TOKEN_PRIVATE_KEY,
    registryUrl: parsed.REGISTRY_URL.replace(/\/$/, ""),
    service: parsed.REGISTRY_TOKEN_SERVICE,
  };
};

export interface RegistryScope {
  actions: ("pull" | "push" | "delete" | "*")[];
  name: string;
  type: "repository" | "registry";
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Encodes bytes as RFC 4648 Base32 without padding (Docker libtrust kid format). */
/* oxlint-disable no-bitwise */
const base32Encode = (bytes: Uint8Array): string => {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32[(value << (5 - bits)) & 31];
  }
  return out;
};
/* oxlint-enable no-bitwise */

/** Computes the Docker Registry v2 libtrust key ID from a PEM private key. */
export const registryKeyId = (privateKeyPem: string): string => {
  const spki = createPublicKey(privateKeyPem).export({
    format: "der",
    type: "spki",
  });
  const digest = createHash("sha256").update(spki).digest().subarray(0, 30);
  const encoded = base32Encode(digest);
  return encoded.match(/.{1,4}/g)?.join(":") ?? encoded;
};

const sanitizeSegment = (value: string) => {
  const cleaned = value
    .toLowerCase()
    .replace(/^refs\/(heads|tags)\//, "")
    .replaceAll(/[^a-z0-9._-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "default";
};

/**
 * Computes tenant-prefixed BuildKit cache repositories and token scopes.
 * Untrusted jobs may read the default branch cache but write only to a cache
 * repository private to their pull request.
 */
export const buildCacheScopes = (input: {
  organizationId: string;
  projectId: string;
  defaultBranch: string;
  ref: string;
  trust: "trusted" | "untrusted";
  pullRequestNumber: number | null;
}) => {
  const prefix = `${input.organizationId.toLowerCase()}/${input.projectId.toLowerCase()}/cache`;
  const defaultRepo = `${prefix}/branch-${sanitizeSegment(input.defaultBranch)}`;

  if (input.trust === "untrusted") {
    const prRepo = `${prefix}/pr-${input.pullRequestNumber ?? "untrusted"}`;
    const scopes: RegistryScope[] = [
      { actions: ["pull", "push"], name: prRepo, type: "repository" },
      { actions: ["pull"], name: defaultRepo, type: "repository" },
    ];
    return {
      readRepositories: [prRepo, defaultRepo],
      scopes,
      writeRepository: prRepo,
    };
  }

  const branchRepo = `${prefix}/branch-${sanitizeSegment(input.ref)}`;
  const scopes: RegistryScope[] = [
    { actions: ["pull", "push"], name: branchRepo, type: "repository" },
  ];
  const readRepositories = [branchRepo];
  if (branchRepo !== defaultRepo) {
    scopes.push({ actions: ["pull"], name: defaultRepo, type: "repository" });
    readRepositories.push(defaultRepo);
  }
  return {
    readRepositories,
    scopes,
    writeRepository: branchRepo,
  };
};

const base64Url = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** Mints a short-lived Docker Registry v2 RS256 bearer JWT scoped to exact cache repos. */
export const mintRegistryToken = (
  config: RegistryConfig,
  input: {
    subject: string;
    scopes: RegistryScope[];
    ttlSeconds: number;
  },
) => {
  const now = Math.floor(Date.now() / 1000);
  const header = {
    alg: "RS256",
    kid: registryKeyId(config.privateKey),
    typ: "JWT",
  };
  const payload = {
    access: input.scopes,
    aud: config.service,
    exp: now + input.ttlSeconds,
    iat: now,
    iss: config.issuer,
    jti: Bun.randomUUIDv7(),
    nbf: now - 30,
    sub: input.subject,
  };
  const signingInput = `${base64Url(header)}.${base64Url(payload)}`;
  const signature = createSign("RSA-SHA256")
    .update(signingInput)
    .sign(config.privateKey, "base64url");
  return `${signingInput}.${signature}`;
};

const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.oci.image.index.v1+json",
].join(", ");

const registryBaseUrl = (registryUrl: string): string =>
  /^https?:\/\//.test(registryUrl) ? registryUrl : `https://${registryUrl}`;

const extractManifestCreated = async (
  baseUrl: string,
  repo: string,
  manifest: Record<string, unknown>,
  authHeader: string,
): Promise<Date | null> => {
  const annotations = manifest.annotations as Record<string, unknown> | undefined;
  const annotated = annotations?.["org.opencontainers.image.created"];
  if (typeof annotated === "string") {
    const parsed = new Date(annotated);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  const configObj = manifest.config as { digest?: unknown } | undefined;
  if (typeof configObj?.digest !== "string") {
    return null;
  }
  const blobRes = await fetch(
    `${baseUrl}/v2/${repo}/blobs/${encodeURIComponent(configObj.digest)}`,
    { headers: { authorization: authHeader } },
  );
  if (!blobRes.ok) {
    return null;
  }
  const blob = (await blobRes.json()) as { created?: unknown };
  if (typeof blob.created !== "string") {
    return null;
  }
  const parsed = new Date(blob.created);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

/**
 * Deletes BuildKit cache manifests older than `cutoff` from the configured
 * Docker Registry v2 instance. Only touches tenant-prefixed `.../cache/...`
 * repositories.
 */
export const pruneExpiredRegistryCaches = async (
  config: RegistryConfig,
  cutoff: Date,
): Promise<{ deleted: number; errors: unknown[] }> => {
  const baseUrl = registryBaseUrl(config.registryUrl).replace(/\/$/, "");
  const catalogToken = mintRegistryToken(config, {
    scopes: [{ actions: ["*"], name: "catalog", type: "registry" }],
    subject: "umbra-retention",
    ttlSeconds: 300,
  });
  const catalogRes = await fetch(`${baseUrl}/v2/_catalog`, {
    headers: { authorization: `Bearer ${catalogToken}` },
  });
  if (!catalogRes.ok) {
    throw new Error(
      `Registry catalog request failed with status ${catalogRes.status}`,
    );
  }
  const { repositories = [] } = (await catalogRes.json()) as {
    repositories?: string[];
  };
  const cacheRepos = repositories.filter((repo) => repo.includes("/cache/"));
  let deleted = 0;
  const errors: unknown[] = [];

  for (const repo of cacheRepos) {
    try {
      const repoToken = mintRegistryToken(config, {
        scopes: [
          { actions: ["pull", "delete"], name: repo, type: "repository" },
        ],
        subject: "umbra-retention",
        ttlSeconds: 300,
      });
      const authHeader = `Bearer ${repoToken}`;
      const tagsRes = await fetch(`${baseUrl}/v2/${repo}/tags/list`, {
        headers: { authorization: authHeader },
      });
      if (!tagsRes.ok) {
        continue;
      }
      const { tags } = (await tagsRes.json()) as { tags?: string[] | null };
      for (const tag of tags ?? []) {
        const manifestRes = await fetch(
          `${baseUrl}/v2/${repo}/manifests/${encodeURIComponent(tag)}`,
          {
            headers: {
              accept: MANIFEST_ACCEPT,
              authorization: authHeader,
            },
          },
        );
        if (!manifestRes.ok) {
          continue;
        }
        const digest = manifestRes.headers.get("docker-content-digest");
        const manifest = (await manifestRes.json()) as Record<string, unknown>;
        const created = await extractManifestCreated(
          baseUrl,
          repo,
          manifest,
          authHeader,
        );
        if (digest && created && created.getTime() < cutoff.getTime()) {
          const delRes = await fetch(
            `${baseUrl}/v2/${repo}/manifests/${encodeURIComponent(digest)}`,
            {
              headers: { authorization: authHeader },
              method: "DELETE",
            },
          );
          if (delRes.ok || delRes.status === 404) {
            deleted += 1;
          }
        }
      }
    } catch (error) {
      errors.push(error);
    }
  }

  return { deleted, errors };
};

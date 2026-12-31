import { describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";

import {
  buildCacheScopes,
  mintRegistryToken,
  pruneExpiredRegistryCaches,
  registryKeyId,
} from "./registry";

describe("BuildKit cache scopes and tokens", () => {
  test("isolates untrusted PRs to pull-only default branch and PR-private push scope", () => {
    const untrusted = buildCacheScopes({
      defaultBranch: "main",
      organizationId: "org-1",
      projectId: "proj-1",
      pullRequestNumber: 42,
      ref: "refs/pull/42/head",
      trust: "untrusted",
    });

    expect(untrusted.writeRepository).toBe("org-1/proj-1/cache/pr-42");
    expect(untrusted.readRepositories).toEqual([
      "org-1/proj-1/cache/pr-42",
      "org-1/proj-1/cache/branch-main",
    ]);
    expect(untrusted.scopes).toEqual([
      {
        actions: ["pull", "push"],
        name: "org-1/proj-1/cache/pr-42",
        type: "repository",
      },
      {
        actions: ["pull"],
        name: "org-1/proj-1/cache/branch-main",
        type: "repository",
      },
    ]);
  });

  test("mints a verifiable RS256 registry JWT with libtrust kid", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { format: "pem", type: "pkcs8" },
      publicKeyEncoding: { format: "pem", type: "spki" },
    });
    const { scopes } = buildCacheScopes({
      defaultBranch: "main",
      organizationId: "org-1",
      projectId: "proj-1",
      pullRequestNumber: null,
      ref: "refs/heads/feat/x",
      trust: "trusted",
    });

    const token = mintRegistryToken(
      {
        issuer: "umbra-control-plane",
        privateKey,
        registryUrl: "http://127.0.0.1:5000",
        service: "umbra-registry",
      },
      { scopes, subject: "runner:r1", ttlSeconds: 600 },
    );

    const [headerB64, payloadB64, sig] = token.split(".");
    expect(
      createVerify("RSA-SHA256")
        .update(`${headerB64}.${payloadB64}`)
        .verify(publicKey, sig!, "base64url"),
    ).toBe(true);

    const header = JSON.parse(Buffer.from(headerB64!, "base64url").toString());
    const payload = JSON.parse(
      Buffer.from(payloadB64!, "base64url").toString(),
    );
    expect(header.kid).toBe(registryKeyId(privateKey));
    expect(payload.access).toEqual(scopes);
    expect(payload.aud).toBe("umbra-registry");
  });

  test("prunes expired cache manifests via Registry v2 API while sparing fresh and non-cache repos", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { format: "pem", type: "pkcs8" },
      publicKeyEncoding: { format: "pem", type: "spki" },
    });

    const deletedManifests: string[] = [];
    const server = Bun.serve({
      fetch(req) {
        const { pathname } = new URL(req.url);
        if (!req.headers.get("authorization")?.startsWith("Bearer ")) {
          return new Response("unauthorized", { status: 401 });
        }
        if (pathname === "/v2/_catalog") {
          return Response.json({
            repositories: [
              "org-1/proj-1/cache/branch-main",
              "org-1/proj-1/app-image",
            ],
          });
        }
        if (pathname === "/v2/org-1/proj-1/cache/branch-main/tags/list") {
          return Response.json({ tags: ["old-tag", "fresh-tag"] });
        }
        if (
          req.method === "GET" &&
          pathname === "/v2/org-1/proj-1/cache/branch-main/manifests/old-tag"
        ) {
          return Response.json(
            {
              annotations: {
                "org.opencontainers.image.created": "2020-01-01T00:00:00Z",
              },
            },
            { headers: { "docker-content-digest": "sha256:old111" } },
          );
        }
        if (
          req.method === "GET" &&
          pathname === "/v2/org-1/proj-1/cache/branch-main/manifests/fresh-tag"
        ) {
          return Response.json(
            {
              annotations: {
                "org.opencontainers.image.created": "2030-01-01T00:00:00Z",
              },
            },
            { headers: { "docker-content-digest": "sha256:fresh222" } },
          );
        }
        if (req.method === "DELETE") {
          deletedManifests.push(pathname);
          return new Response(null, { status: 202 });
        }
        return new Response("not found", { status: 404 });
      },
      port: 0,
    });

    try {
      const result = await pruneExpiredRegistryCaches(
        {
          issuer: "umbra-control-plane",
          privateKey,
          registryUrl: `http://127.0.0.1:${server.port}`,
          service: "umbra-registry",
        },
        new Date("2026-01-01T00:00:00Z"),
      );
      expect(result).toEqual({ deleted: 1, errors: [] });
      expect(deletedManifests).toEqual([
        "/v2/org-1/proj-1/cache/branch-main/manifests/sha256%3Aold111",
      ]);
    } finally {
      await server.stop();
    }
  });
});

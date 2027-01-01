import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import { githubConfigFromEnv } from "./config";
import {
  toInstallationEvent,
  toRepositoryEvent,
  verifySignature,
} from "./webhook";

const sha = "a".repeat(40);
const base = {
  installation: { id: 1 },
  repository: { full_name: "acme/app", id: 2 },
};
const push = {
  ...base,
  deleted: false,
  head_commit: { id: sha },
  ref: "refs/tags/v1",
};
const pullRequest = (repo: { id: number } | null, action = "opened") => ({
  ...base,
  action,
  pull_request: { head: { repo, sha }, number: 3 },
});

test("verifySignature accepts only the matching HMAC", () => {
  const signature = `sha256=${createHmac("sha256", "key").update("body").digest("hex")}`;

  expect(verifySignature("body", signature, "key")).toBe(true);
  expect(verifySignature("body ", signature, "key")).toBe(false);
  expect(verifySignature("body", signature, "other")).toBe(false);
  expect(verifySignature("body", "sha256=00", "key")).toBe(false);
  expect(verifySignature("body", null, "key")).toBe(false);
});

describe("toRepositoryEvent", () => {
  test("trusts a push and runs the commit, not the tag object", () => {
    expect(
      toRepositoryEvent("push", { ...push, after: "b".repeat(40) }),
    ).toMatchObject({ commitSha: sha, ref: "refs/tags/v1", trust: "trusted" });
  });

  test("accepts 64-character SHA-256 commit OIDs", () => {
    const sha256 = "c".repeat(64);
    expect(
      toRepositoryEvent("push", {
        ...push,
        head_commit: { id: sha256 },
        ref: "refs/heads/main",
      }),
    ).toMatchObject({
      commitSha: sha256,
      ref: "refs/heads/main",
      trust: "trusted",
    });
  });

  test.each([
    ["a deleted ref", { ...push, deleted: true, head_commit: null }],
    ["a ref outside branches and tags", { ...push, ref: "refs/notes/x" }],
    ["a malformed payload", {}],
  ])("ignores %s", (_name, payload) => {
    expect(toRepositoryEvent("push", payload)).toBeNull();
  });

  test("extracts deduplicated changedFiles from push commits", () => {
    expect(
      toRepositoryEvent("push", {
        ...push,
        commits: [
          { added: ["apps/a.ts"], modified: ["README.md"], removed: [] },
          { added: [], modified: ["apps/a.ts"], removed: ["docs/old.md"] },
        ],
        ref: "refs/heads/main",
      }),
    ).toMatchObject({
      changedFiles: ["apps/a.ts", "README.md", "docs/old.md"],
      ref: "refs/heads/main",
      trust: "trusted",
    });
  });

  test("extracts baseBranch from pull_request payload", () => {
    expect(
      toRepositoryEvent("pull_request", {
        ...base,
        action: "synchronize",
        pull_request: {
          base: { ref: "main" },
          head: { repo: { id: 9 }, sha },
          number: 7,
        },
      }),
    ).toMatchObject({
      baseBranch: "main",
      pullRequestNumber: 7,
      trust: "untrusted",
    });
  });

  test.each([
    ["a fork", { id: 9 }],
    ["a deleted fork", null],
  ])("does not trust a pull request from %s", (_name, repo) => {
    expect(toRepositoryEvent("pull_request", pullRequest(repo))).toMatchObject({
      pullRequestNumber: 3,
      ref: "refs/pull/3/head",
      trust: "untrusted",
    });
  });

  test("leaves same-repository and closed pull requests alone", () => {
    expect(
      toRepositoryEvent("pull_request", pullRequest({ id: 2 })),
    ).toBeNull();
    expect(
      toRepositoryEvent("pull_request", pullRequest({ id: 9 }, "closed")),
    ).toBeNull();
  });
});

describe("githubConfigFromEnv", () => {
  test("is absent when no app variable is set", () => {
    expect(
      githubConfigFromEnv({ GITHUB_APP_ID: "", GITHUB_URL: "https://x.test" }),
    ).toBeUndefined();
  });

  test("rejects a partly configured app", () => {
    expect(() => githubConfigFromEnv({ GITHUB_APP_ID: "1" })).toThrow();
  });
});

describe("toInstallationEvent", () => {
  test.each(["deleted", "suspend", "unsuspend"] as const)(
    "parses installation %s",
    (action) => {
      expect(
        toInstallationEvent("installation", {
          action,
          installation: { id: 42 },
        }),
      ).toEqual({ action, installationId: 42 });
    },
  );

  test("ignores unrelated installation actions and events", () => {
    expect(
      toInstallationEvent("installation", {
        action: "created",
        installation: { id: 42 },
      }),
    ).toBeNull();
    expect(
      toInstallationEvent("push", {
        action: "deleted",
        installation: { id: 42 },
      }),
    ).toBeNull();
  });
});

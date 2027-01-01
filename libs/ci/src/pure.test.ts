import { describe, expect, test } from "bun:test";

import { buildWorkspaceCacheScopes } from "./caches";
import { findTransitiveDependents, planAdvance, type JobStatus } from "./dag";
import {
  hasPathFilters,
  matchesGlob,
  parsePipelineFile,
  resolveConcurrencyGroup,
  shouldTriggerPipeline,
} from "./pipeline-file";
import { deriveRunnerLabels, validateArtifactName } from "./runners";
import { decryptSecret, encryptSecret, type Keyring } from "./secrets";

const pipeline = (jobs: Record<string, unknown>) =>
  JSON.stringify({ jobs, version: 1 });
const steps = [{ image: "alpine", name: "s", run: "true" }];

const errorOf = (source: string) => {
  const result = parsePipelineFile(source);
  return result.ok ? undefined : result.error;
};

describe("parsePipelineFile", () => {
  test("maps the file onto jobs", () => {
    const result = parsePipelineFile(`
version: 1
jobs:
  build:
    runs_on: [os:linux]
    timeout_minutes: 30
    steps: [{ name: compile, image: docker:cli, run: docker build . }]
    artifacts: { paths: ["dist/**"] }
  test:
    needs: [build]
    secrets: [NPM_TOKEN]
    steps: [{ name: unit, image: oven/bun:1, run: bun test }]
`);

    expect(result).toMatchObject({
      jobs: [
        {
          name: "build",
          needs: [],
          requiredTags: ["os:linux"],
          spec: { artifactPaths: ["dist/**"], secrets: [] },
          timeoutSeconds: 1800,
        },
        { name: "test", needs: ["build"], spec: { secrets: ["NPM_TOKEN"] } },
      ],
      ok: true,
    });
  });

  test("merges job and step env variables and workdir while blocking reserved prefixes", () => {
    const valid = parsePipelineFile(`
version: 1
jobs:
  app:
    workdir: apps/web
    env:
      NODE_ENV: test
      SHARED: from-job
    steps:
      - name: unit
        image: oven/bun:1
        env:
          SHARED: from-step
          EXTRA: "1"
        run: bun test
      - name: root-check
        image: alpine:3.20
        workdir: scripts
        run: ls
`);
    expect(valid).toMatchObject({
      jobs: [
        {
          name: "app",
          spec: {
            steps: [
              {
                env: { EXTRA: "1", NODE_ENV: "test", SHARED: "from-step" },
                name: "unit",
                workdir: "apps/web",
              },
              {
                env: { NODE_ENV: "test", SHARED: "from-job" },
                name: "root-check",
                workdir: "scripts",
              },
            ],
          },
        },
      ],
      ok: true,
    });

    expect(
      errorOf(
        pipeline({
          a: {
            env: { UMBRA_TOKEN: "nope" },
            steps,
          },
        }),
      ),
    ).toContain("reserved");
    expect(
      errorOf(
        pipeline({
          a: {
            steps: [{ image: "alpine", name: "s", run: "true", workdir: "../etc" }],
          },
        }),
      ),
    ).toContain("workspace");
  });

  test("parses on triggers, concurrency, step when conditions, and job services", () => {
    const result = parsePipelineFile(`
version: 1
on:
  push:
    branches: ["main", "release/*"]
    paths_ignore: ["docs/**", "*.md"]
  pull_request:
    branches: ["main"]
concurrency:
  group: "ci-\${{ branch }}"
  cancel_in_progress: true
jobs:
  integration:
    services:
      postgres:
        image: postgres:18-alpine
        env:
          POSTGRES_PASSWORD: test
        ports: [5432, 5432]
      redis:
        image: redis:8-alpine
        command: ["redis-server", "--save", ""]
        ports: [6379]
    steps:
      - name: test
        image: oven/bun:1.3
        run: bun test
      - name: cleanup
        image: alpine:3.21
        when: on_failure
        run: echo failed
`);

    expect(result).toMatchObject({
      concurrency: { cancelInProgress: true, group: `ci-\${{ branch }}` },
      jobs: [
        {
          name: "integration",
          spec: {
            services: [
              {
                env: { POSTGRES_PASSWORD: "test" },
                image: "postgres:18-alpine",
                name: "postgres",
                ports: [5432],
              },
              {
                command: ["redis-server", "--save", ""],
                image: "redis:8-alpine",
                name: "redis",
                ports: [6379],
              },
            ],
            steps: [
              { name: "test" },
              { name: "cleanup", when: "on_failure" },
            ],
          },
        },
      ],
      ok: true,
      on: {
        pull_request: { branches: ["main"] },
        push: {
          branches: ["main", "release/*"],
          paths_ignore: ["docs/**", "*.md"],
        },
      },
    });

    expect(
      errorOf(
        pipeline({
          a: {
            services: {
              dind: { image: "docker:dind" },
            },
            steps,
          },
        }),
      ),
    ).toContain("reserved DNS");

    expect(
      errorOf(
        pipeline({
          a: {
            services: {
              s1: { image: "alpine" },
              s2: { image: "alpine" },
              s3: { image: "alpine" },
              s4: { image: "alpine" },
              s5: { image: "alpine" },
              s6: { image: "alpine" },
            },
            steps,
          },
        }),
      ),
    ).toContain("at most 5 services");
  });

  test("evaluates trigger globs, path filters, and manual bypass", () => {
    expect(matchesGlob("apps/**/src/*.ts", "apps/web/src/app.ts")).toBe(true);
    expect(matchesGlob("apps/*/src/*.ts", "apps/web/deep/src/app.ts")).toBe(false);
    expect(matchesGlob("release/*", "release/v1.2")).toBe(true);

    const on = {
      pull_request: {
        branches: ["main"],
        paths: ["apps/**"],
      },
      push: {
        branches: ["main", "release/*"],
        branches_ignore: ["release/wip-*"],
        paths_ignore: ["docs/**", "*.md"],
      },
    };
    expect(hasPathFilters(on, "push")).toBe(true);
    expect(hasPathFilters(on, "pull_request")).toBe(true);
    expect(hasPathFilters({ push: { branches: ["main"] } }, "push")).toBe(false);

    // Manual always runs regardless of `on:` filters
    expect(
      shouldTriggerPipeline(on, {
        ref: "refs/heads/feature/x",
        triggerType: "manual",
      }),
    ).toBe(true);

    // Push branch match + docs-only skipped vs mixed files runs
    expect(
      shouldTriggerPipeline(on, {
        changedFiles: ["docs/guide.md", "README.md"],
        ref: "refs/heads/main",
        triggerType: "push",
      }),
    ).toBe(false);
    expect(
      shouldTriggerPipeline(on, {
        changedFiles: ["docs/guide.md", "apps/server/src/index.ts"],
        ref: "refs/heads/main",
        triggerType: "push",
      }),
    ).toBe(true);
    expect(
      shouldTriggerPipeline(on, {
        changedFiles: ["apps/server/src/index.ts"],
        ref: "refs/heads/release/wip-1",
        triggerType: "push",
      }),
    ).toBe(false);
    // Tag push ignored when only branches filter is configured
    expect(
      shouldTriggerPipeline(on, {
        ref: "refs/tags/v1.0.0",
        triggerType: "push",
      }),
    ).toBe(false);

    // PR base branch + path filter
    expect(
      shouldTriggerPipeline(on, {
        baseBranch: "main",
        changedFiles: ["apps/web/src/App.tsx"],
        ref: "refs/pull/42/head",
        triggerType: "pull_request",
      }),
    ).toBe(true);
    expect(
      shouldTriggerPipeline(on, {
        baseBranch: "develop",
        changedFiles: ["apps/web/src/App.tsx"],
        ref: "refs/pull/42/head",
        triggerType: "pull_request",
      }),
    ).toBe(false);
  });

  test("resolves concurrency groups and isolates untrusted PRs", () => {
    expect(
      resolveConcurrencyGroup(
        { cancelInProgress: true, group: `ci-\${{ branch }}` },
        {
          ref: "refs/heads/main",
          triggerType: "push",
          trust: "trusted",
        },
      ),
    ).toBe("ci-main");

    // Untrusted PR cannot collide with trusted "ci-main" even if it hardcodes group: "ci-main"
    expect(
      resolveConcurrencyGroup(
        { cancelInProgress: true, group: "ci-main" },
        {
          pullRequestNumber: 42,
          ref: "refs/pull/42/head",
          triggerType: "pull_request",
          trust: "untrusted",
        },
      ),
    ).toBe("untrusted:pr-42:ci-main");

    // Default group without explicit template
    expect(
      resolveConcurrencyGroup(
        { cancelInProgress: true },
        {
          ref: "refs/heads/feature/x",
          triggerType: "push",
          trust: "trusted",
        },
      ),
    ).toBe("ref-refs/heads/feature/x");
  });

  test("parses job caches and download_artifacts while enforcing needs references", () => {
    const parsed = parsePipelineFile(`
version: 1
jobs:
  build:
    cache:
      - key: bun-\${{ hashFiles('bun.lock') }}
        restore_keys: ["bun-"]
        paths: ["node_modules", ".bun"]
    steps: [{ name: s, image: oven/bun:1, run: bun install }]
    artifacts: { paths: ["dist/**"] }
  deploy:
    needs: [build]
    download_artifacts: [build]
    steps: [{ name: d, image: alpine, run: ls dist }]
`);
    expect(parsed).toMatchObject({
      jobs: [
        {
          name: "build",
          spec: {
            caches: [
              {
                key: `bun-\${{ hashFiles('bun.lock') }}`,
                paths: ["node_modules", ".bun"],
                restoreKeys: ["bun-"],
              },
            ],
          },
        },
        {
          name: "deploy",
          spec: {
            downloadArtifacts: ["build"],
          },
        },
      ],
      ok: true,
    });

    expect(
      errorOf(
        pipeline({
          a: { steps },
          b: { download_artifacts: ["a"], steps },
        }),
      ),
    ).toContain("not in needs");

    expect(
      errorOf(
        pipeline({
          a: {
            cache: [{ key: "k", paths: ["../outside"] }],
            steps,
          },
        }),
      ),
    ).toContain("workspace");
  });

  test("isolates untrusted PR workspace cache scopes from default branch writes", () => {
    expect(
      buildWorkspaceCacheScopes({
        defaultBranch: "main",
        pullRequestNumber: null,
        ref: "refs/heads/feature/x",
        trust: "trusted",
      }),
    ).toEqual({
      readScopes: ["branch:refs/heads/feature/x", "branch:refs/heads/main"],
      writeScope: "branch:refs/heads/feature/x",
    });

    expect(
      buildWorkspaceCacheScopes({
        defaultBranch: "main",
        pullRequestNumber: 42,
        ref: "refs/pull/42/head",
        trust: "untrusted",
      }),
    ).toEqual({
      readScopes: ["pr:42", "branch:refs/heads/main"],
      writeScope: "pr:42",
    });
  });

  test.each([
    ["broken YAML", "jobs: [", "Invalid YAML"],
    [
      "duplicate job names",
      "version: 1\njobs:\n  a: {}\n  a: {}\n",
      "Invalid YAML",
    ],
    ["unknown keys", pipeline({ a: { if: "x", steps } }), "Unrecognized key"],
    ["no jobs", pipeline({}), "between 1 and 100"],
    ["an unknown need", pipeline({ a: { needs: ["b"], steps } }), "unknown"],
    [
      "a cycle",
      pipeline({
        a: { needs: ["b"], steps },
        b: { needs: ["a"], steps },
      }),
      "cycle",
    ],
    ["a self dependency", pipeline({ a: { needs: ["a"], steps } }), "cycle"],
    [
      "an artifact outside the workspace",
      pipeline({ a: { artifacts: { paths: ["../x"] }, steps } }),
      "workspace",
    ],
    ["a huge file", "#".repeat(300_000), "256 KB"],
  ])("rejects %s", (_name, source, message) => {
    expect(errorOf(source)).toContain(message);
  });

  test("rejects a small file that aliases into a large pipeline", () => {
    const source = `
version: 1
jobs:
  a:
    steps:
      - &s { name: s, image: alpine, run: "${"x".repeat(100_000)}" }
${"      - *s\n".repeat(20)}`;

    expect(errorOf(source)).toContain("1 MB");
  });
});

describe("planAdvance", () => {
  const diamond = [
    { dependsOnJobId: "build", jobId: "a" },
    { dependsOnJobId: "build", jobId: "b" },
    { dependsOnJobId: "a", jobId: "deploy" },
    { dependsOnJobId: "b", jobId: "deploy" },
  ];
  const plan = (...statuses: JobStatus[]) =>
    planAdvance(
      ["build", "a", "b", "deploy"].map((id, index) => ({
        id,
        status: statuses[index]!,
      })),
      diamond,
    );

  test("queues only the roots at first", () => {
    expect(plan("PENDING", "PENDING", "PENDING", "PENDING")).toEqual({
      pipelineStatus: "PENDING",
      queue: ["build"],
      skip: [],
    });
  });

  test("finds all transitive downstream dependents", () => {
    expect(findTransitiveDependents("build", diamond).toSorted()).toEqual([
      "a",
      "b",
      "deploy",
    ]);
    expect(findTransitiveDependents("a", diamond)).toEqual(["deploy"]);
    expect(findTransitiveDependents("deploy", diamond)).toEqual([]);
  });

  test("waits for every parent", () => {
    expect(plan("SUCCEEDED", "SUCCEEDED", "RUNNING", "PENDING").queue).toEqual(
      [],
    );
  });

  test("skips all descendants of a failure", () => {
    expect(plan("FAILED", "PENDING", "PENDING", "PENDING")).toEqual({
      pipelineStatus: "FAILED",
      queue: [],
      skip: ["a", "b", "deploy"],
    });
  });

  test("stays running while a sibling of a failed job runs", () => {
    expect(plan("SUCCEEDED", "FAILED", "RUNNING", "PENDING")).toMatchObject({
      pipelineStatus: "RUNNING",
      skip: ["deploy"],
    });
  });
});

const testKeyring = (currentVersion: number): Keyring => ({
  currentVersion,
  keys: new Map([
    [1, Buffer.alloc(32, 1)],
    [2, Buffer.alloc(32, 2)],
  ]),
});

describe("secrets", () => {
  const scope = { key: "TOKEN", organizationId: "org", projectId: "project" };

  test("round-trips, including after the key is rotated", () => {
    const secret = encryptSecret("hunter2 ☂", scope, testKeyring(1));

    expect(secret.kekVersion).toBe(1);
    expect(JSON.stringify(secret)).not.toContain("hunter2");
    expect(decryptSecret(secret, scope, testKeyring(2))).toBe("hunter2 ☂");
  });

  test("uses a fresh data key and IV each time", () => {
    const first = encryptSecret("same", scope, testKeyring(1));
    const second = encryptSecret("same", scope, testKeyring(1));

    expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(first.wrappedDek).not.toBe(second.wrappedDek);
  });

  test.each(["organizationId", "projectId", "key"] as const)(
    "does not decrypt under another %s",
    (field) => {
      const secret = encryptSecret("value", scope, testKeyring(1));
      expect(() =>
        decryptSecret(secret, { ...scope, [field]: "other" }, testKeyring(1)),
      ).toThrow();
    },
  );

  test("rejects a truncated authentication tag", () => {
    const secret = encryptSecret("value", scope, testKeyring(1));
    const authTag = Buffer.from(secret.authTag, "base64")
      .subarray(0, 4)
      .toString("base64");

    expect(() =>
      decryptSecret({ ...secret, authTag }, scope, testKeyring(1)),
    ).toThrow();
  });
});

describe("deriveRunnerLabels", () => {
  test("derives canonical labels and merges custom labels", () => {
    const result = deriveRunnerLabels({
      arch: "amd64",
      customLabels: ["gpu", "team:core", "gpu"],
      isOneShot: false,
      isolationTier: "dind-sysbox",
      os: "linux",
      provider: "vps",
    });

    expect(result).toEqual({
      labels: [
        "arch:amd64",
        "gpu",
        "isolation:dind-sysbox",
        "os:linux",
        "provider:vps",
        "team:core",
      ],
      ok: true,
    });
  });

  test("rejects dind-vm unless one-shot on ec2", () => {
    const persistent = deriveRunnerLabels({
      arch: "amd64",
      isOneShot: false,
      isolationTier: "dind-vm",
      os: "linux",
      provider: "ec2",
    });
    const nonEc2 = deriveRunnerLabels({
      arch: "amd64",
      isOneShot: true,
      isolationTier: "dind-vm",
      os: "linux",
      provider: "vps",
    });

    expect(persistent.ok).toBe(false);
    expect(nonEc2.ok).toBe(false);
  });

  test.each([
    "os:linux",
    "arch:arm64",
    "provider:ec2",
    "isolation:dind-vm",
  ])("rejects reserved custom label prefix %s", (label) => {
    const result = deriveRunnerLabels({
      arch: "amd64",
      customLabels: [label],
      isOneShot: false,
      isolationTier: "dind-sysbox",
      os: "linux",
      provider: "vps",
    });

    expect(result.ok).toBe(false);
  });
});

describe("validateArtifactName", () => {
  test("accepts clean relative paths", () => {
    expect(validateArtifactName("dist/app.tar.gz")).toBeNull();
    expect(validateArtifactName("report.json")).toBeNull();
  });

  test.each([
    "",
    "/etc/passwd",
    "../secret.txt",
    "a/../b.txt",
    "./a.txt",
    String.raw`dist\app.txt`,
    "bad\u0000name",
  ])("rejects unsafe artifact name %j", (name) => {
    expect(validateArtifactName(name)).not.toBeNull();
  });
});

import { describe, expect, test } from "bun:test";

import { planAdvance, type JobStatus } from "./dag";
import { parsePipelineFile } from "./pipeline-file";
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

describe("secrets", () => {
  const scope = { key: "TOKEN", organizationId: "org", projectId: "project" };
  const keyring = (currentVersion: number): Keyring => ({
    currentVersion,
    keys: new Map([
      [1, Buffer.alloc(32, 1)],
      [2, Buffer.alloc(32, 2)],
    ]),
  });

  test("round-trips, including after the key is rotated", () => {
    const secret = encryptSecret("hunter2 ☂", scope, keyring(1));

    expect(secret.kekVersion).toBe(1);
    expect(JSON.stringify(secret)).not.toContain("hunter2");
    expect(decryptSecret(secret, scope, keyring(2))).toBe("hunter2 ☂");
  });

  test("uses a fresh data key and IV each time", () => {
    const first = encryptSecret("same", scope, keyring(1));
    const second = encryptSecret("same", scope, keyring(1));

    expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(first.wrappedDek).not.toBe(second.wrappedDek);
  });

  test.each(["organizationId", "projectId", "key"] as const)(
    "does not decrypt under another %s",
    (field) => {
      const secret = encryptSecret("value", scope, keyring(1));
      expect(() =>
        decryptSecret(secret, { ...scope, [field]: "other" }, keyring(1)),
      ).toThrow();
    },
  );

  test("rejects a truncated authentication tag", () => {
    const secret = encryptSecret("value", scope, keyring(1));
    const authTag = Buffer.from(secret.authTag, "base64")
      .subarray(0, 4)
      .toString("base64");

    expect(() =>
      decryptSecret({ ...secret, authTag }, scope, keyring(1)),
    ).toThrow();
  });
});

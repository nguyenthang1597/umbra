import type { PipelineStatus } from "./dag";

export const PIPELINE_PATH = ".umbra/pipeline.yml";

/** A repository as reached through one app installation. */
export interface Repository {
  installationId: number;
  repositoryId: number;
  /** `owner/name`. */
  fullName: string;
}

export interface CheckRun {
  commitSha: string;
  detailsUrl?: string;
  externalId: string;
  status: PipelineStatus;
  summary: string;
}

export interface Scm {
  /** The commit a branch or tag points at, or null if there is none. */
  resolveRef: (repository: Repository, ref: string) => Promise<string | null>;
  /** The pipeline file at a commit, or null if the commit has none. */
  readPipelineFile: (
    repository: Repository,
    commitSha: string,
  ) => Promise<string | null>;
  createCheckRun: (repository: Repository, run: CheckRun) => Promise<number>;
  updateCheckRun: (
    repository: Repository,
    checkRunId: number,
    run: CheckRun,
  ) => Promise<void>;
  /** Short-lived read-only token scoped to one repository for cloning. */
  createCloneToken?: (repository: Repository) => Promise<string>;
  /** Changed file paths for a pull request, or null if unavailable/truncated. */
  listPullRequestFiles?: (
    repository: Repository,
    pullRequestNumber: number,
  ) => Promise<string[] | null>;
}

export const fullNameOf = (repoUrl: string) =>
  new URL(repoUrl).pathname.slice(1).replace(/\.git$/, "");

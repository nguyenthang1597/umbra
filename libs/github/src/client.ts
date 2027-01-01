import {
  type CheckRun,
  PIPELINE_PATH,
  type Repository,
  type Scm,
} from "@libs/ci";
import { createSign } from "node:crypto";
import z from "zod";

import type { GitHubConfig } from "./config";

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_SUMMARY = 60_000;

export class GitHubError extends Error {
  public readonly upstreamStatus: number;

  public constructor(status: number, method: string, path: string) {
    super(`GitHub answered ${status} to ${method} ${path}`);
    this.name = "GitHubError";
    // Not `status`: the server would answer its own client with it.
    this.upstreamStatus = status;
  }
}

const RepositorySchema = z.object({
  clone_url: z.string(),
  default_branch: z.string(),
  full_name: z.string(),
  id: z.number(),
});

const AccountSchema = z.object({ id: z.number(), login: z.string() });

const CHECK_STATES = {
  CANCELED: { conclusion: "cancelled", status: "completed" },
  FAILED: { conclusion: "failure", status: "completed" },
  PENDING: { status: "queued" },
  RUNNING: { status: "in_progress" },
  SUCCEEDED: { conclusion: "success", status: "completed" },
} as const;

const checkBody = ({
  commitSha,
  detailsUrl,
  externalId,
  status,
  summary,
}: CheckRun) => ({
  ...CHECK_STATES[status],
  ...(detailsUrl ? { details_url: detailsUrl } : {}),
  external_id: externalId,
  head_sha: commitSha,
  name: "umbra",
  output: { summary: summary.slice(0, MAX_SUMMARY), title: status },
});

/** `.` and `..` segments would be collapsed into a different API path. */
const safePath = (path: string) => {
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return;
  }
  return segments.map((segment) => encodeURIComponent(segment)).join("/");
};

const base64Url = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

export const createGitHub = (config: GitHubConfig) => {
  const appToken = () => {
    const now = Math.floor(Date.now() / 1000);
    const data = `${base64Url({ alg: "RS256", typ: "JWT" })}.${base64Url({
      exp: now + 540,
      // Backdated to tolerate clock drift.
      iat: now - 60,
      iss: config.appId,
    })}`;
    const signature = createSign("RSA-SHA256")
      .update(data)
      .sign(config.privateKey, "base64url");
    return `${data}.${signature}`;
  };

  interface Options {
    token: string;
    method?: string;
    body?: object;
    accept?: string;
    /** Statuses that mean "no such thing" and resolve to null. */
    missing?: number[];
  }

  const request = async (
    path: string,
    {
      token,
      method = "GET",
      body,
      accept = "application/vnd.github+json",
      missing = [],
    }: Options,
  ) => {
    const response = await fetch(`${config.apiUrl}${path}`, {
      body: body && JSON.stringify(body),
      headers: {
        accept,
        authorization: `Bearer ${token}`,
        "user-agent": "umbra",
        "x-github-api-version": "2022-11-28",
      },
      method,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (missing.includes(response.status)) {
      return null;
    }
    if (!response.ok) {
      throw new GitHubError(response.status, method, path);
    }
    return response;
  };

  /** A token for one repository, with only the permissions named. */
  const installationToken = async (
    installationId: number,
    restriction: {
      permissions: Record<string, "read" | "write">;
      repository_ids?: number[];
      repositories?: string[];
    },
  ) => {
    const path = `/app/installations/${installationId}/access_tokens`;
    const response = await request(path, {
      body: restriction,
      method: "POST",
      token: appToken(),
    });
    return z.object({ token: z.string() }).parse(await response!.json()).token;
  };

  const repositoryToken = (
    { installationId, repositoryId }: Repository,
    permissions: Record<string, "read" | "write">,
  ) =>
    installationToken(installationId, {
      permissions,
      repository_ids: [repositoryId],
    });

  const scm: Scm = {
    async createCheckRun(repository, run) {
      const token = await repositoryToken(repository, { checks: "write" });
      const response = await request(
        `/repos/${safePath(repository.fullName)}/check-runs`,
        { body: checkBody(run), method: "POST", token },
      );
      return z.object({ id: z.number() }).parse(await response!.json()).id;
    },

    createCloneToken(repository) {
      return repositoryToken(repository, { contents: "read" });
    },

    async listPullRequestFiles(repository, pullRequestNumber) {
      const token = await repositoryToken(repository, { pull_requests: "read" });
      const files: string[] = [];
      for (let page = 1; page <= 3; page += 1) {
        const response = await request(
          `/repos/${safePath(repository.fullName)}/pulls/${pullRequestNumber}/files?per_page=100&page=${page}`,
          { missing: [404], token },
        );
        if (!response) {
          return null;
        }
        const batch = z
          .array(z.object({ filename: z.string() }))
          .parse(await response.json());
        for (const item of batch) {
          files.push(item.filename);
        }
        if (batch.length < 100) {
          return files;
        }
      }
      // Over 300 changed files: return null so path filters fail open.
      return null;
    },

    async readPipelineFile(repository, commitSha) {
      const token = await repositoryToken(repository, { contents: "read" });
      const response = await request(
        `/repos/${safePath(repository.fullName)}/contents/${PIPELINE_PATH}?ref=${encodeURIComponent(commitSha)}`,
        { accept: "application/vnd.github.raw+json", missing: [404], token },
      );
      return response && (await response.text());
    },

    async resolveRef(repository, ref) {
      // Only the repository's own branches and tags: never `refs/pull/…`.
      const name = /^refs\/((heads|tags)\/.+)$/.exec(ref)?.[1];
      const encoded = name && safePath(name);
      if (!encoded) {
        return null;
      }
      const token = await repositoryToken(repository, { contents: "read" });
      const base = `/repos/${safePath(repository.fullName)}`;

      // After a rename, someone else may have taken the old name.
      const current = await request(base, { missing: [404], token });
      if (
        !current ||
        RepositorySchema.parse(await current.json()).id !==
          repository.repositoryId
      ) {
        return null;
      }
      const response = await request(`${base}/commits/${encoded}`, {
        accept: "application/vnd.github.sha",
        missing: [404, 422],
        token,
      });
      return response && (await response.text()).trim();
    },

    async updateCheckRun(repository, checkRunId, run) {
      const token = await repositoryToken(repository, { checks: "write" });
      await request(
        `/repos/${safePath(repository.fullName)}/check-runs/${checkRunId}`,
        { body: checkBody(run), method: "PATCH", token },
      );
    },
  };

  /** Null unless this installation of the app covers the repository. */
  const findRepository = async (installationId: number, fullName: string) => {
    const path = safePath(fullName);
    if (!path) {
      return null;
    }
    // An installation token can read any public repository, so ask which
    // Installation the repository belongs to.
    const installed = await request(`/repos/${path}/installation`, {
      missing: [404],
      token: appToken(),
    });
    if (
      !installed ||
      z.object({ id: z.number() }).parse(await installed.json()).id !==
        installationId
    ) {
      return null;
    }
    const token = await installationToken(installationId, {
      permissions: { metadata: "read" },
      repositories: [fullName.split("/")[1]!],
    });
    const response = await request(`/repos/${path}`, { token });
    const found = RepositorySchema.parse(await response!.json());
    return {
      cloneUrl: found.clone_url,
      defaultBranch: found.default_branch,
      fullName: found.full_name,
      id: found.id,
    };
  };

  const exchangeCode = async (code: string) => {
    const response = await fetch(`${config.webUrl}/login/oauth/access_token`, {
      body: JSON.stringify({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
      }),
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new GitHubError(response.status, "POST", "access_token");
    }
    // A bad code is a 200 without a token.
    return z
      .object({ access_token: z.string().optional() })
      .parse(await response.json()).access_token;
  };

  const isOrgAdmin = async (token: string, login: string) => {
    const response = await request(
      `/user/memberships/orgs/${encodeURIComponent(login)}`,
      { missing: [403, 404], token },
    );
    if (!response) {
      return false;
    }
    const membership = z
      .object({ role: z.string(), state: z.string() })
      .parse(await response.json());
    return membership.state === "active" && membership.role === "admin";
  };

  /**
   * Null unless the user who authorized `code` administers the account the app
   * is installed on. Being able to see the installation is not enough: any
   * read-only collaborator of one repository can.
   */
  const verifyInstallationAdmin = async (
    installationId: number,
    code: string,
  ) => {
    const token = await exchangeCode(code);
    if (!token) {
      return null;
    }
    const installation = await request(`/app/installations/${installationId}`, {
      missing: [404],
      token: appToken(),
    });
    if (!installation) {
      return null;
    }
    const { account } = z
      .object({
        account: AccountSchema.extend({
          type: z.enum(["User", "Organization"]),
        }),
      })
      .parse(await installation.json());

    if (account.type === "User") {
      const response = await request("/user", { token });
      const user = AccountSchema.parse(await response!.json());
      return user.id === account.id ? { accountLogin: account.login } : null;
    }
    return (await isOrgAdmin(token, account.login))
      ? { accountLogin: account.login }
      : null;
  };

  /**
   * Lists existing installations of this GitHub App that the user who
   * authorized `code` administers. Returns null if the OAuth code is invalid.
   */
  const listAdminInstallations = async (code: string) => {
    const token = await exchangeCode(code);
    if (!token) {
      return null;
    }
    const [userRes, installsRes] = await Promise.all([
      request("/user", { token }),
      request("/user/installations?per_page=100", { token }),
    ]);
    const user = AccountSchema.parse(await userRes!.json());
    const { installations } = z
      .object({
        installations: z.array(
          z.object({
            account: AccountSchema.extend({
              type: z.enum(["User", "Organization"]),
            }),
            id: z.number(),
            suspended_at: z.string().nullable().optional(),
          }),
        ),
      })
      .parse(await installsRes!.json());

    const verified: {
      accountLogin: string;
      installationId: number;
      suspendedAt: Date | null;
    }[] = [];
    for (const item of installations) {
      const allowed =
        item.account.type === "User"
          ? user.id === item.account.id
          : await isOrgAdmin(token, item.account.login);
      if (allowed) {
        verified.push({
          accountLogin: item.account.login,
          installationId: item.id,
          suspendedAt: item.suspended_at ? new Date(item.suspended_at) : null,
        });
      }
    }
    return verified;
  };

  /** Lists repositories accessible to a GitHub App installation (first 100). */
  const listInstallationRepositories = async (installationId: number) => {
    const token = await installationToken(installationId, {
      permissions: { metadata: "read" },
    });
    const response = await request("/installation/repositories?per_page=100", {
      token,
    });
    const { repositories } = z
      .object({
        repositories: z.array(
          z.object({
            archived: z.boolean().optional(),
            default_branch: z.string(),
            full_name: z.string(),
            id: z.number(),
            name: z.string(),
            private: z.boolean(),
          }),
        ),
      })
      .parse(await response!.json());
    return repositories
      .map((repo) => ({
        archived: Boolean(repo.archived),
        defaultBranch: repo.default_branch,
        fullName: repo.full_name,
        id: repo.id,
        isPrivate: repo.private,
        name: repo.name,
      }))
      .toSorted((a, b) => a.fullName.localeCompare(b.fullName));
  };

  const authorizeUrl = (state: string) =>
    `${config.webUrl}/login/oauth/authorize?client_id=${encodeURIComponent(config.clientId)}&state=${encodeURIComponent(state)}`;

  const installUrl = (state: string) =>
    `${config.webUrl}/apps/${config.slug}/installations/new?state=${encodeURIComponent(state)}`;

  return {
    ...scm,
    authorizeUrl,
    findRepository,
    installUrl,
    listAdminInstallations,
    listInstallationRepositories,
    verifyInstallationAdmin,
  };
};

export type GitHub = ReturnType<typeof createGitHub>;

export interface GitHubAppManifestInput {
  appName: string;
  callbackUrl: string;
  homeUrl: string;
  redirectUrl: string;
  webhookUrl: string;
}

export interface GitHubAppManifest {
  callback_urls: string[];
  default_events: string[];
  default_permissions: {
    checks: "write";
    contents: "read";
    members: "read";
    metadata: "read";
    pull_requests: "read";
  };
  hook_attributes: {
    active: boolean;
    url: string;
  };
  name: string;
  public: boolean;
  redirect_url: string;
  request_oauth_on_install: boolean;
  url: string;
}

export const buildGitHubAppManifest = (
  input: GitHubAppManifestInput,
): GitHubAppManifest => ({
  callback_urls: [input.callbackUrl],
  default_events: ["push", "pull_request"],
  default_permissions: {
    checks: "write",
    contents: "read",
    members: "read",
    metadata: "read",
    pull_requests: "read",
  },
  hook_attributes: {
    active: true,
    url: input.webhookUrl,
  },
  name: input.appName,
  public: false,
  redirect_url: input.redirectUrl,
  request_oauth_on_install: true,
  url: input.homeUrl,
});

export const formatPemForEnv = (pem: string): string =>
  pem.trim().replaceAll("\r\n", "\n").replaceAll("\n", String.raw`\n`);

export const escapeEnvValue = (value: string): string => {
  const singleLine = value
    .replaceAll("\r\n", "\n")
    .replaceAll("\n", String.raw`\n`);
  if (/[\s#"']/.test(singleLine)) {
    const escaped = singleLine.replaceAll('"', String.raw`\"`);
    return `"${escaped}"`;
  }
  return singleLine;
};

/**
 * Updates existing keys in-place and appends missing keys at the end while
 * preserving comments, blank lines, and unrelated entries.
 */
export const upsertEnvFile = (
  content: string,
  updates: Record<string, string>,
): string => {
  const remaining = new Map(Object.entries(updates));
  const lines = content === "" ? [] : content.split(/\r?\n/);

  const updatedLines = lines.map((line) => {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (!match) {
      return line;
    }
    const [, key] = match;
    if (!key || !remaining.has(key)) {
      return line;
    }
    const value = remaining.get(key) ?? "";
    remaining.delete(key);
    return `${key}=${escapeEnvValue(value)}`;
  });

  if (remaining.size > 0) {
    if (updatedLines.length > 0 && updatedLines.at(-1) !== "") {
      updatedLines.push("");
    }
    for (const [key, value] of remaining) {
      updatedLines.push(`${key}=${escapeEnvValue(value)}`);
    }
  }

  const normalized = updatedLines.join("\n").replace(/\n+$/, "");
  return `${normalized}\n`;
};

export interface ForwardedWebhook {
  body: string;
  deliveryId: string;
  eventName: string;
  headers: Record<string, string>;
}

const FORWARDED_HEADER_KEYS = new Set([
  "content-type",
  "user-agent",
  "x-github-delivery",
  "x-github-event",
  "x-github-hook-id",
  "x-github-hook-installation-target-id",
  "x-github-hook-installation-target-type",
  "x-hub-signature",
  "x-hub-signature-256",
]);

export const parseSmeeDataEvent = (
  rawJson: string,
): ForwardedWebhook | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (!("body" in record)) {
    return null;
  }

  const headers: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(record)) {
    const key = rawKey.toLowerCase();
    if (FORWARDED_HEADER_KEYS.has(key) && typeof value === "string" && value) {
      headers[key] = value;
    }
  }
  if (!headers["content-type"]) {
    headers["content-type"] = "application/json";
  }

  const body =
    typeof record.body === "string" ? record.body : JSON.stringify(record.body);

  return {
    body,
    deliveryId: headers["x-github-delivery"] ?? "unknown",
    eventName: headers["x-github-event"] ?? "unknown",
    headers,
  };
};

// oxlint-disable no-console
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  buildGitHubAppManifest,
  formatPemForEnv,
  upsertEnvFile,
} from "./lib/github-setup";

interface ConversionResponse {
  client_id: string;
  client_secret: string;
  html_url: string;
  id: number;
  name: string;
  pem: string;
  slug: string;
  webhook_secret: string;
}

const requireString = (
  record: Record<string, unknown>,
  key: string,
  minLength = 1,
): string => {
  const value = record[key];
  if (typeof value !== "string" || value.length < minLength) {
    throw new Error(`Invalid GitHub manifest response: missing ${key}`);
  }
  return value;
};

const parseConversionResponse = (raw: unknown): ConversionResponse => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid GitHub manifest response: expected JSON object");
  }
  const record = raw as Record<string, unknown>;
  const { id } = record;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) {
    throw new Error("Invalid GitHub manifest response: missing id");
  }
  return {
    client_id: requireString(record, "client_id"),
    client_secret: requireString(record, "client_secret"),
    html_url: requireString(record, "html_url"),
    id,
    name: requireString(record, "name"),
    pem: requireString(record, "pem"),
    slug: requireString(record, "slug"),
    webhook_secret: requireString(record, "webhook_secret", 16),
  };
};

const parseDotEnv = (content: string): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(
      line,
    );
    if (!match) {
      continue;
    }
    const [, key, rawValue] = match;
    let value = (rawValue ?? "").trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) {
      result[key] = value;
    }
  }
  return result;
};

const createSmeeChannel = async (): Promise<string> => {
  const response = await fetch("https://smee.io/new", {
    headers: { "user-agent": "umbra-local-setup" },
    redirect: "manual",
  });
  const location = response.headers.get("location");
  if (!location?.startsWith("https://smee.io/")) {
    throw new Error(
      `Could not allocate smee.io channel (status ${response.status})`,
    );
  }
  return location;
};

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const renderSetupPage = (params: {
  appName: string;
  callbackUrl: string;
  homeUrl: string;
  redirectUrl: string;
  state: string;
  webhookUrl: string;
}): string => {
  const initialManifest = buildGitHubAppManifest({
    appName: params.appName,
    callbackUrl: params.callbackUrl,
    homeUrl: params.homeUrl,
    redirectUrl: params.redirectUrl,
    webhookUrl: params.webhookUrl,
  });

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Umbra CI — Local GitHub App Setup</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: #09090b; color: #f4f4f5; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
    .card { width: 100%; max-width: 600px; background: #18181b; border: 1px solid #27272a; border-radius: 12px; padding: 28px; box-shadow: 0 20px 60px rgba(0,0,0,0.45); }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0 0 18px; color: #a1a1aa; font-size: 14px; line-height: 1.5; }
    label { display: block; font-size: 12px; font-weight: 600; color: #d4d4d8; margin: 14px 0 6px; }
    input[type="text"], input[type="url"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #3f3f46; background: #09090b; color: #fafafa; font-size: 14px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .hint { font-size: 12px; color: #71717a; margin-top: 4px; }
    .box { margin-top: 18px; padding: 14px; border-radius: 8px; background: #09090b; border: 1px solid #27272a; font-size: 13px; color: #d4d4d8; }
    .box ul { margin: 8px 0 0; padding-left: 18px; color: #a1a1aa; }
    .box li { margin: 4px 0; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #e4e4e7; }
    button { margin-top: 20px; width: 100%; padding: 12px 16px; border: 0; border-radius: 8px; background: #2563eb; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
    button:hover { background: #1d4ed8; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Create Local Umbra GitHub App</h1>
    <p>This registers a private GitHub App using GitHub's App Manifest flow and writes all six <code>GITHUB_*</code> credentials plus the <code>smee.io</code> webhook proxy URL directly into your local <code>.env</code>.</p>

    <form id="manifest-form" method="post" action="https://github.com/settings/apps/new?state=${encodeURIComponent(params.state)}">
      <input type="hidden" id="manifest-input" name="manifest" value="${escapeHtml(JSON.stringify(initialManifest))}" />

      <label for="app-name">GitHub App name (globally unique on GitHub)</label>
      <input id="app-name" type="text" value="${escapeHtml(params.appName)}" required />

      <label for="org-name">GitHub Organization (optional)</label>
      <input id="org-name" type="text" placeholder="Leave blank for your personal account" />
      <div class="hint">If set, creates the app under <code>github.com/organizations/&lt;org&gt;/settings/apps/new</code>.</div>

      <label for="webhook-url">Webhook URL (smee.io proxy)</label>
      <input id="webhook-url" type="url" value="${escapeHtml(params.webhookUrl)}" required />

      <div class="box">
        <strong>Manifest settings:</strong>
        <ul>
          <li>Callback URL: <code>${escapeHtml(params.callbackUrl)}</code></li>
          <li>OAuth during installation: <code>enabled</code></li>
          <li>Permissions: <code>contents:read</code>, <code>checks:write</code>, <code>pull_requests:read</code>, <code>members:read</code></li>
          <li>Events: <code>push</code>, <code>pull_request</code>, <code>installation</code> (automatic)</li>
        </ul>
      </div>

      <button type="submit">Create GitHub App on GitHub</button>
    </form>
  </main>

  <script>
    const baseManifest = ${JSON.stringify(initialManifest)};
    const state = ${JSON.stringify(params.state)};
    const form = document.getElementById('manifest-form');
    const manifestInput = document.getElementById('manifest-input');
    const appNameInput = document.getElementById('app-name');
    const orgInput = document.getElementById('org-name');
    const webhookInput = document.getElementById('webhook-url');

    form.addEventListener('submit', () => {
      const updated = {
        ...baseManifest,
        name: appNameInput.value.trim(),
        hook_attributes: { active: true, url: webhookInput.value.trim() },
      };
      manifestInput.value = JSON.stringify(updated);
      const org = orgInput.value.trim();
      const baseAction = org
        ? 'https://github.com/organizations/' + encodeURIComponent(org) + '/settings/apps/new'
        : 'https://github.com/settings/apps/new';
      form.action = baseAction + '?state=' + encodeURIComponent(state);
    });
  </script>
</body>
</html>`;
};

const renderSuccessPage = (params: {
  appId: number;
  htmlUrl: string;
  slug: string;
  webhookUrl: string;
}): string => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Umbra CI — GitHub App Ready</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: #09090b; color: #f4f4f5; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
    .card { width: 100%; max-width: 560px; background: #18181b; border: 1px solid #27272a; border-radius: 12px; padding: 28px; }
    h1 { margin: 0 0 10px; font-size: 20px; color: #4ade80; }
    p, li { color: #d4d4d8; font-size: 14px; line-height: 1.6; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #09090b; padding: 2px 6px; border-radius: 4px; }
    a { color: #60a5fa; }
  </style>
</head>
<body>
  <main class="card">
    <h1>GitHub App created and saved to .env</h1>
    <p>App <strong>${escapeHtml(params.slug)}</strong> (ID <code>${params.appId}</code>) is configured.</p>
    <ul>
      <li>Manage app on GitHub: <a href="${escapeHtml(params.htmlUrl)}" target="_blank" rel="noreferrer">${escapeHtml(params.htmlUrl)}</a></li>
      <li>Webhook proxy: <code>${escapeHtml(params.webhookUrl)}</code></li>
      <li>Start webhook forwarding: <code>bun run github:webhooks</code></li>
      <li>Restart Umbra server: <code>bun run dev</code></li>
    </ul>
    <p>You can close this tab now.</p>
  </main>
</body>
</html>`;

const statesMatch = (expected: string, actual: string): boolean => {
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
};

const main = async (): Promise<void> => {
  const repoRoot = path.resolve(import.meta.dir, "..");
  const envPath = path.resolve(repoRoot, ".env");
  const existingEnvContent = existsSync(envPath)
    ? readFileSync(envPath, "utf8")
    : "";
  const envValues = parseDotEnv(existingEnvContent);

  const port = Number(process.env.GITHUB_SETUP_PORT ?? "3456");
  const serverBaseUrl = (
    process.env.BETTER_AUTH_URL ??
    envValues.BETTER_AUTH_URL ??
    "http://localhost:3000"
  ).replace(/\/+$/, "");
  const webOrigin = (
    process.env.WEB_ORIGIN ??
    envValues.WEB_ORIGIN ??
    "http://localhost:5173"
  ).replace(/\/+$/, "");

  let webhookUrl =
    process.env.GITHUB_WEBHOOK_PROXY_URL ??
    envValues.GITHUB_WEBHOOK_PROXY_URL ??
    "";
  if (webhookUrl) {
    console.log(`Reusing existing webhook proxy URL: ${webhookUrl}`);
  } else {
    console.log("Creating a fresh smee.io webhook proxy channel...");
    webhookUrl = await createSmeeChannel();
    console.log(`Allocated smee.io channel: ${webhookUrl}`);
  }

  const state = randomBytes(16).toString("hex");
  const suffix = randomBytes(3).toString("hex");
  const appName = `umbra-ci-local-${suffix}`;
  const redirectUrl = `http://localhost:${port}/callback`;
  const callbackUrl = `${serverBaseUrl}/v1/github/callback`;

  const server = Bun.serve({
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/") {
        return new Response(
          renderSetupPage({
            appName,
            callbackUrl,
            homeUrl: webOrigin,
            redirectUrl,
            state,
            webhookUrl,
          }),
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }

      if (url.pathname === "/callback") {
        const code = url.searchParams.get("code") ?? "";
        const returnedState = url.searchParams.get("state") ?? "";
        if (!code || !statesMatch(state, returnedState)) {
          return new Response("Invalid or missing OAuth state/code.", {
            status: 400,
          });
        }

        const conversionResponse = await fetch(
          `https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`,
          {
            headers: {
              accept: "application/vnd.github+json",
              "user-agent": "umbra-local-setup",
              "x-github-api-version": "2022-11-28",
            },
            method: "POST",
          },
        );
        if (!conversionResponse.ok) {
          const detail = await conversionResponse.text();
          return new Response(
            `GitHub manifest conversion failed (${conversionResponse.status}): ${detail}`,
            { status: 502 },
          );
        }

        const created = parseConversionResponse(
          await conversionResponse.json(),
        );
        const currentEnv = existsSync(envPath)
          ? readFileSync(envPath, "utf8")
          : "";
        const nextEnv = upsertEnvFile(currentEnv, {
          GITHUB_APP_ID: String(created.id),
          GITHUB_APP_PRIVATE_KEY: formatPemForEnv(created.pem),
          GITHUB_APP_SLUG: created.slug,
          GITHUB_CLIENT_ID: created.client_id,
          GITHUB_CLIENT_SECRET: created.client_secret,
          GITHUB_WEBHOOK_PROXY_URL: webhookUrl,
          GITHUB_WEBHOOK_SECRET: created.webhook_secret,
        });
        writeFileSync(envPath, nextEnv, { mode: 0o600 });

        console.log("");
        console.log("GitHub App created and written to .env:");
        console.log(`  App ID:        ${created.id}`);
        console.log(`  App Slug:      ${created.slug}`);
        console.log(`  GitHub URL:    ${created.html_url}`);
        console.log(`  Webhook Proxy: ${webhookUrl}`);
        console.log("");
        console.log("Next steps:");
        console.log("  1. Start webhook forwarding: bun run github:webhooks");
        console.log("  2. Restart Umbra server so it loads the new .env");
        console.log(
          `  3. Open ${webOrigin} and click "Link GitHub App" to install it`,
        );

        setTimeout(() => {
          server.stop(true).catch(() => null);
          process.exit(0);
        }, 500);

        return new Response(
          renderSuccessPage({
            appId: created.id,
            htmlUrl: created.html_url,
            slug: created.slug,
            webhookUrl,
          }),
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }

      return new Response("Not found", { status: 404 });
    },
    hostname: "127.0.0.1",
    port,
  });

  console.log("");
  console.log(`Open http://localhost:${port} in your browser to create the GitHub App.`);
  console.log("Waiting for GitHub callback...");
};

await main();

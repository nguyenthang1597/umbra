import z from "zod";

const AppSchema = z.object({
  GITHUB_APP_ID: z.string(),
  // Env files often hold the PEM on one line, with literal "\n".
  GITHUB_APP_PRIVATE_KEY: z
    .string()
    .transform((value) => value.replaceAll(String.raw`\n`, "\n")),
  GITHUB_APP_SLUG: z.string(),
  GITHUB_CLIENT_ID: z.string(),
  GITHUB_CLIENT_SECRET: z.string(),
  GITHUB_WEBHOOK_SECRET: z.string().min(16),
});

const UrlSchema = z.object({
  GITHUB_API_URL: z.url().default("https://api.github.com"),
  GITHUB_URL: z.url().default("https://github.com"),
});

/**
 * GitHub is optional, but a partly configured app is an error. Returns
 * undefined when none of the app variables are set.
 */
export const githubConfigFromEnv = (
  env: Record<string, string | undefined>,
) => {
  const set = Object.fromEntries(Object.entries(env).filter(([, v]) => v));
  if (!Object.keys(AppSchema.shape).some((key) => key in set)) {
    return;
  }
  const app = AppSchema.parse(set);
  const urls = UrlSchema.parse(set);
  return {
    apiUrl: urls.GITHUB_API_URL,
    appId: app.GITHUB_APP_ID,
    clientId: app.GITHUB_CLIENT_ID,
    clientSecret: app.GITHUB_CLIENT_SECRET,
    privateKey: app.GITHUB_APP_PRIVATE_KEY,
    slug: app.GITHUB_APP_SLUG,
    webUrl: urls.GITHUB_URL,
    webhookSecret: app.GITHUB_WEBHOOK_SECRET,
  };
};

export type GitHubConfig = NonNullable<ReturnType<typeof githubConfigFromEnv>>;

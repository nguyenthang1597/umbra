import type { EMAIL_VERIFICATION_JOB } from "@libs/events/jobs";
import type { AppLogger } from "@libs/logger";
import type z from "zod";

import type { EmailConfig } from "../config";

const REQUEST_TIMEOUT_MS = 10_000;

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export const createSendVerificationEmailJobProcessor = (
  logger: AppLogger,
  options: { email?: EmailConfig; env: "development" | "production" | "staging" },
) => {
  const jobLogger = logger.child({ module: "send-verification-email" });

  return async ({
    email,
    name,
    url,
  }: z.output<typeof EMAIL_VERIFICATION_JOB.data>) => {
    const recipientDomain = email.split("@")[1] ?? "unknown";
    if (!options.email) {
      if (options.env === "production") {
        throw new Error(
          "Email delivery is not configured (set RESEND_API_KEY and EMAIL_FROM)",
        );
      }
      jobLogger.warn(
        { recipientDomain },
        "Skipping verification email in non-production: RESEND_API_KEY not set",
      );
      return;
    }

    const safeName = escapeHtml(name || "there");
    const safeUrl = escapeHtml(url);
    const response = await fetch(`${options.email.apiUrl}/emails`, {
      body: JSON.stringify({
        from: options.email.from,
        html: `<p>Hi ${safeName},</p><p>Verify your Umbra email by opening <a href="${safeUrl}">this link</a>.</p>`,
        subject: "Verify your Umbra email",
        text: `Hi ${name || "there"},\n\nVerify your Umbra email: ${url}\n`,
        to: [email],
      }),
      headers: {
        authorization: `Bearer ${options.email.apiKey}`,
        "content-type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(
        `Email provider answered ${response.status} sending verification email`,
      );
    }

    jobLogger.info({ recipientDomain }, "Sent verification email");
  };
};

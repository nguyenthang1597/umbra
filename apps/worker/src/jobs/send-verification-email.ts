import type { EMAIL_VERIFICATION_JOB } from "@libs/events/jobs";
import type { AppLogger } from "@libs/logger";
import type z from "zod";

export const createSendVerificationEmailJobProcessor = (logger: AppLogger) => {
  const jobLogger = logger.child({ module: "send-verification-email" });
  return async ({
    name,
    token,
  }: z.output<typeof EMAIL_VERIFICATION_JOB.data>) => {
    jobLogger.info({ name, token }, "Processing send verification email job");
  };
};

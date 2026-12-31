import { config } from "@config";
import { EMAIL_VERIFICATION_JOB } from "@libs/events/jobs";
import { createJobQueue } from "@libs/queue";

import { logger } from "./logger";

export const emailVerificationQueue = createJobQueue(EMAIL_VERIFICATION_JOB, {
  onError: (error, context) => logger.error({ error }, context),
  redisUrl: config.redisUrl,
});

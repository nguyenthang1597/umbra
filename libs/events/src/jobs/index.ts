import type { JobContract } from "@libs/queue";

import z from "zod";

export const EMAIL_VERIFICATION_JOB = {
  data: z.object({
    name: z.string(),
    token: z.string(),
  }),
  queue: "email.email-verification",
} as const satisfies JobContract;

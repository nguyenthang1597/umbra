import type { JobContract } from "@libs/queue";

import z from "zod";

export const EMAIL_VERIFICATION_JOB = {
  data: z.object({
    email: z.email(),
    name: z.string(),
    url: z.url(),
  }),
  queue: "email.email-verification",
} as const satisfies JobContract;

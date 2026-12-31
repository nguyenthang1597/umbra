import { runnerRegistrationTokens } from "@libs/database/schema";
import { sql } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";

import type { Database } from "./transitions";

const LIFETIME_SECONDS = 60 * 60;

export const hashToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

/** The token is returned once; only its hash is stored. */
export const issueRegistrationToken = async (
  db: Database,
  {
    organizationId,
    userId,
  }: {
    /** Null issues a token for the global fleet. */
    organizationId: string | null;
    userId: string;
  },
) => {
  const token = `umbra_reg_${randomBytes(32).toString("base64url")}`;
  const [row] = await db
    .insert(runnerRegistrationTokens)
    .values({
      createdByUserId: userId,
      expiresAt: sql`now() + make_interval(secs => ${LIFETIME_SECONDS})`,
      organizationId,
      scope: organizationId ? "organization" : "global",
      tokenHash: hashToken(token),
    })
    .returning({ expiresAt: runnerRegistrationTokens.expiresAt });
  return { expiresAt: row!.expiresAt, token };
};

import { runnerRegistrationTokens } from "@libs/database/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";

import type { Database } from "./transitions";

const LIFETIME_SECONDS = 60 * 60;

export const hashToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

/** The token is returned once; only its hash is stored. */
export const issueRegistrationToken = async (
  db: Database,
  {
    lifetimeSeconds = LIFETIME_SECONDS,
    organizationId,
    userId,
  }: {
    /** Token validity window in seconds. Defaults to 1 hour. */
    lifetimeSeconds?: number;
    /** Null issues a token for the global fleet. */
    organizationId: string | null;
    /** Null when issued automatically by an internal service such as ec2-scaler. */
    userId: string | null;
  },
) => {
  const token = `umbra_reg_${randomBytes(32).toString("base64url")}`;
  const [row] = await db
    .insert(runnerRegistrationTokens)
    .values({
      createdByUserId: userId,
      expiresAt: sql`now() + make_interval(secs => ${lifetimeSeconds})`,
      organizationId,
      scope: organizationId ? "organization" : "global",
      tokenHash: hashToken(token),
    })
    .returning({
      expiresAt: runnerRegistrationTokens.expiresAt,
      id: runnerRegistrationTokens.id,
    });
  return { expiresAt: row!.expiresAt, id: row!.id, token };
};

/** Marks an unused registration token as consumed so it can never be redeemed. */
export const invalidateRegistrationToken = async (
  db: Database,
  token: string,
) => {
  const [row] = await db
    .update(runnerRegistrationTokens)
    .set({ usedAt: sql`now()` })
    .where(
      and(
        eq(runnerRegistrationTokens.tokenHash, hashToken(token)),
        isNull(runnerRegistrationTokens.usedAt),
      ),
    )
    .returning({ id: runnerRegistrationTokens.id });
  return Boolean(row);
};

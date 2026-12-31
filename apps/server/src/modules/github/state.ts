import { config } from "@config";
import { createHmac, timingSafeEqual } from "node:crypto";

const LIFETIME_MS = 10 * 60 * 1000;

export interface InstallState {
  organizationId: string;
  userId: string;
}

const sign = (payload: string) => {
  const { value } = config.secrets.toSorted(
    (a, b) => b.version - a.version,
  )[0]!;
  return createHmac("sha256", value)
    .update(`github-install:${payload}`)
    .digest("base64url");
};

/** Ties an installation callback to the user and organization that began it. */
export const createInstallState = (state: InstallState) => {
  const payload = Buffer.from(
    JSON.stringify({ ...state, expires: Date.now() + LIFETIME_MS }),
  ).toString("base64url");
  return `${payload}.${sign(payload)}`;
};

export const isValidInstallState = (
  token: string,
  expected: InstallState,
): boolean => {
  const [payload = "", signature = ""] = token.split(".");
  const actual = Buffer.from(signature);
  const wanted = Buffer.from(sign(payload));
  if (actual.length !== wanted.length || !timingSafeEqual(actual, wanted)) {
    return false;
  }
  const state = JSON.parse(Buffer.from(payload, "base64url").toString());
  return (
    state.organizationId === expected.organizationId &&
    state.userId === expected.userId &&
    state.expires > Date.now()
  );
};

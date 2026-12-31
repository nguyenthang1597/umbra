import { logger } from "@deps/logger";
import { GitHubError } from "@libs/github";
import { Elysia, HTTPError, status } from "elysia";

/** Keeps unexpected errors, which can quote queries, out of responses. */
export const errors = new Elysia({ name: "errors" }).onError(
  "global",
  ({ error }) => {
    if (error instanceof GitHubError) {
      logger.error({ err: error }, "GitHub request failed");
      return status(502, { detail: "GitHub request failed", status: 502 });
    }
    const code = (error as { status?: number }).status;
    // Deliberate errors already say what the client may know.
    if (error instanceof HTTPError || (code && code < 500)) {
      return;
    }
    logger.error({ err: error }, "Unhandled error");
    return status(500, { detail: "Internal Server Error", status: 500 });
  },
);

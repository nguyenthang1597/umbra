import { db } from "@deps/db";
import { logger } from "@deps/logger";
import { type AuditEventInput, recordAuditEvent } from "@libs/ci";

import { CLIENT_IP_HEADER } from "../plugins/client-ip";

/** Records an organization audit event with the verified client IP. */
export const recordAudit = async (
  request: Request,
  input: Omit<AuditEventInput, "ipAddress">,
): Promise<void> => {
  try {
    await recordAuditEvent(db.client, {
      ...input,
      ipAddress: request.headers.get(CLIENT_IP_HEADER),
    });
  } catch (error) {
    logger.warn(
      { action: input.action, err: error, organizationId: input.organizationId },
      "Could not write audit log entry",
    );
  }
};

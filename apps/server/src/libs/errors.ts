import { HTTPError, StatusMap } from "elysia";

export class BadRequestError extends HTTPError.id(
  "bad-request",
  StatusMap["Bad Request"],
) {}

export class UnauthorizedError extends HTTPError.id(
  "unauthorized",
  StatusMap.Unauthorized,
) {}

export class ForbiddenError extends HTTPError.id(
  "forbidden",
  StatusMap.Forbidden,
) {}

export class NotFoundError extends HTTPError.id(
  "not-found",
  StatusMap["Not Found"],
) {}

export class ConflictError extends HTTPError.id(
  "conflict",
  StatusMap.Conflict,
) {}

export class UnavailableError extends HTTPError.id(
  "unavailable",
  StatusMap["Service Unavailable"],
) {}

export const isUniqueViolation = (error: unknown) =>
  (error as { cause?: { errno?: string } })?.cause?.errno === "23505";

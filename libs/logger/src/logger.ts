import pino, { type Logger, type LoggerOptions } from "pino";

// oxlint-disable oxc/no-rest-spread-properties no-ternary
import { PII_REDACT_PATHS, REDACTED, sanitizePii } from "./pii";

export interface CreateLoggerOptions {
  namespace: string;
  level: string;
  extraRedactPaths?: string[];
  pretty: boolean;
  env: string;
}

const resolvePrettyTarget = (): string | null => {
  try {
    return import.meta.resolve("pino-pretty");
  } catch {
    return null;
  }
};

export const createLogger = (options: CreateLoggerOptions): Logger => {
  const { namespace, level, extraRedactPaths = [], pretty, env } = options;
  const prettyTarget = pretty ? resolvePrettyTarget() : null;

  const pinoOptions: LoggerOptions = {
    base: {
      env,
      namespace,
    },
    hooks: {
      logMethod(inputArgs, method) {
        const sanitizedArgs = inputArgs.map((arg) => sanitizePii(arg));
        return method.apply(this, sanitizedArgs as Parameters<typeof method>);
      },
    },
    level,
    redact: {
      censor: REDACTED,
      paths: [...PII_REDACT_PATHS, ...extraRedactPaths],
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    ...(prettyTarget
      ? {
          transport: {
            options: {
              colorize: true,
              ignore: "pid,hostname",
              translateTime: "SYS:standard",
            },
            // Resolve from this package: apps don't depend on pino-pretty.
            target: prettyTarget,
          },
        }
      : {}),
  };

  return pino(pinoOptions);
};

export type AppLogger = Logger;

/** Canonical structured log fields for job execution, streaming, and sweeping. */
export const jobLogContext = (jobId: string, attempt: number) => ({
  attempt,
  job_id: jobId,
});

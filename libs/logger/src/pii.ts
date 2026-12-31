export const REDACTED = "[REDACTED]";

/**
 * Pino fast-path redaction for known sensitive keys (supports wildcards).
 */
export const PII_REDACT_PATHS: string[] = [
  "password",
  "*.password",
  "pass",
  "*.pass",
  "token",
  "*.token",
  "accessToken",
  "*.accessToken",
  "refreshToken",
  "*.refreshToken",
  "secret",
  "*.secret",
  "apiKey",
  "*.apiKey",
  "ssn",
  "*.ssn",
  "creditCard",
  "*.creditCard",
  "cardNumber",
  "*.cardNumber",
  "cvv",
  "*.cvv",
  "email",
  "*.email",
  "phone",
  "*.phone",
  "phoneNumber",
  "*.phoneNumber",
  "address",
  "*.address",
  "req.headers.authorization",
  "req.headers.cookie",
  "headers.authorization",
  "headers.cookie",
];

const SENSITIVE_KEY_PATTERN =
  /^(pass(word)?|secret|token|api[-_]?key|auth(orization)?|cookie|ssn|cvv|card[-_]?number|credit[-_]?card|email|phone([-_]?number)?|dob|birth[-_]?date|address)$/i;

const PII_VALUE_PATTERNS: { regex: RegExp; replacement: string }[] = [
  // Bearer tokens & JWTs
  {
    regex: /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
    replacement: `Bearer ${REDACTED}`,
  },
  {
    regex: /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
    replacement: "[REDACTED_JWT]",
  },
  // Email addresses
  {
    regex: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    replacement: "[REDACTED_EMAIL]",
  },
  // Credit card numbers (13–19 digits, allowing spaces or dashes)
  {
    regex: /\b(?:\d[ -]*?){13,19}\b/g,
    replacement: "[REDACTED_CARD]",
  },
  // US SSN (xxx-xx-xxxx)
  {
    regex: /\b\d{3}-\d{2}-\d{4}\b/g,
    replacement: "[REDACTED_SSN]",
  },
  // Phone numbers (E.164 & common formats)
  {
    regex:
      /(?<!\w)(?:\+?\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?!\w)/g,
    replacement: "[REDACTED_PHONE]",
  },
];

export const scrubString = (input: string): string => {
  let result = input;
  for (const { regex, replacement } of PII_VALUE_PATTERNS) {
    result = result.replace(regex, replacement);
  }
  return result;
};

/**
 * Recursively scrubs strings and sensitive keys in arbitrary log objects.
 * Protects against circular references.
 */
export const sanitizePii = <Value>(
  value: Value,
  seen = new WeakSet<object>(),
): Value => {
  if (typeof value === "string") {
    return scrubString(value) as Value;
  }

  if (value === null || typeof value !== "object") {
    return value;
  }

  if (value instanceof Error) {
    return {
      message: scrubString(value.message),
      name: value.name,
      // oxlint-disable-next-line no-ternary no-undefined
      stack: value.stack ? scrubString(value.stack) : undefined,
    } as Value;
  }

  if (seen.has(value)) {
    return "[Circular]" as Value;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizePii(item, seen)) as Value;
  }

  const output: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      output[key] = REDACTED;
    } else {
      output[key] = sanitizePii(val, seen);
    }
  }

  return output as Value;
};

/**
 * Structured, secret-safe event logging for background flows (certificates,
 * agent command queue and Cloudflare OAuth). Every event is written as one JSON
 * line to stdout/stderr so it lands in the PM2 log files of the process that
 * emitted it (lh-api or lh-certificate-worker).
 *
 * Never pass credentials to these functions. As a second line of defence, keys
 * that look like credentials are dropped and string values that look like
 * bearer tokens are masked before anything is written.
 */

export type LogLevel = "info" | "warn" | "error";

export type LogFields = {
  commandId?: string | null;
  domainId?: string | null;
  hostname?: string | null;
  nodeId?: string | null;
  teamId?: string | null;
  integrationId?: string | null;
  correlationId?: string | null;
  errorType?: string | null;
  [key: string]: unknown;
};

const SENSITIVE_KEY =
  /(token|secret|password|passphrase|authorization|cookie|credential|private_?key|privatekey|^code$|auth_?code|refresh|access_?token|api_?key)/i;

// Long opaque strings (JWTs, OAuth tokens, base64 secrets) are masked even when
// they appear under an innocent key such as "message".
const OPAQUE_VALUE = /[A-Za-z0-9_\-+/=]{40,}/g;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9_\-.~+/=]+/gi;
// Identifier fields are written verbatim (hostnames can be long).
const IDENTIFIER_KEYS = new Set([
  "hostname",
  "rootDomain",
  "commandId",
  "domainId",
  "nodeId",
  "teamId",
  "integrationId",
  "applicationId",
  "correlationId",
]);

export function redactLogValue(
  value: unknown,
  depth = 0,
  key?: string,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    if (key && IDENTIFIER_KEYS.has(key)) return value.slice(0, 253);
    return value
      .replace(BEARER, "$1 [redacted]")
      .replace(OPAQUE_VALUE, "[redacted]")
      .slice(0, 2_000);
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return { name: value.name, message: redactLogValue(value.message) };
  }
  if (depth >= 3) return "[truncated]";
  if (Array.isArray(value))
    return value.slice(0, 20).map((item) => redactLogValue(item, depth + 1));
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key)) continue;
      output[key] = redactLogValue(item, depth + 1, key);
    }
    return output;
  }
  return String(value);
}

type Sink = (level: LogLevel, line: string) => void;

const defaultSink: Sink = (level, line) => {
  if (level === "info") process.stdout.write(`${line}\n`);
  else process.stderr.write(`${line}\n`);
};

let sink: Sink = defaultSink;

/** Test hook: capture log lines instead of writing them. */
export function setLogSink(next: Sink | null) {
  sink = next ?? defaultSink;
}

export function logEvent(level: LogLevel, event: string, fields: LogFields = {}) {
  const record = {
    time: new Date().toISOString(),
    level,
    event,
    ...(redactLogValue(fields) as Record<string, unknown>),
  };
  try {
    sink(level, JSON.stringify(record));
  } catch {
    // Logging must never break the flow it observes.
  }
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

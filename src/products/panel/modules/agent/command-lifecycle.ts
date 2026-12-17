import { isCloudflareIntegrationError } from "../../../../shared/modules/integrations/cloudflare-errors.js";

/**
 * Pure policy for the agent command lifecycle. The SQL in
 * agent-command.service.ts applies these decisions; keeping them here makes
 * them unit-testable without a database.
 *
 * Lifecycle:
 *
 *   queued ──claim──▶ leased (preparing: delivered_at NULL, short lease)
 *     ▲                 │ preparation ok → delivered_at=now, attempts+1, full lease
 *     │                 │ preparation temporary failure → queued + backoff
 *     │                 │ preparation permanent failure → failed (with output)
 *     │                 ▼
 *     └── lease expiry ─ leased (delivered) ──result──▶ succeeded | failed | cancelled
 *
 * - `attempts` counts deliveries to the agent only, never preparations.
 * - A preparation lease that expires (API crashed mid-preparation) is returned
 *   to the queue without consuming a delivery attempt.
 * - A delivered lease that expires is retried with backoff until
 *   MAX_DELIVERY_ATTEMPTS, then failed permanently.
 * - An agent runs several leases at once: never two non-log commands of one
 *   application, and never two certificate commands on one node.
 */

export const MAX_DELIVERY_ATTEMPTS = 3;
export const MAX_PREPARATION_ATTEMPTS = 5;
export const PREPARATION_LEASE_SECONDS = 120;
export const DELIVERY_LEASE_SECONDS = 30 * 60;
export const PROGRESS_LEASE_EXTENSION_SECONDS = 5 * 60;

const BASE_RETRY_SECONDS = 60;
const MAX_RETRY_SECONDS = 60 * 60;

/** Exponential backoff: 1, 2, 4, 8 … minutes, capped at one hour. */
export function retryDelaySeconds(failures: number) {
  const exponent = Math.max(0, Math.min(failures - 1, 10));
  return Math.min(BASE_RETRY_SECONDS * 2 ** exponent, MAX_RETRY_SECONDS);
}

/** Raised for command payload/config problems that retries cannot fix. */
export class CommandPreparationError extends Error {
  readonly code: string;
  readonly permanent: boolean;
  constructor(code: string, message: string, permanent = true) {
    super(message);
    this.name = "CommandPreparationError";
    this.code = code;
    this.permanent = permanent;
  }
}

export type PreparationFailure = {
  code: string;
  permanent: boolean;
  /** Safe, user-facing explanation stored in output / domain last_error. */
  message: string;
  /** True when the failure is a Cloudflare grant problem (needs reconnect). */
  reauthorizationRequired: boolean;
};

export function classifyPreparationError(error: unknown): PreparationFailure {
  if (isCloudflareIntegrationError(error)) {
    if (error.kind === "reauthorization_required")
      return {
        code: "cloudflare_reauthorization_required",
        permanent: true,
        message: error.message,
        reauthorizationRequired: true,
      };
    if (error.kind === "temporary")
      return {
        code: `cloudflare_${error.code}`.slice(0, 80),
        permanent: false,
        message: `Cloudflare is temporarily unavailable: ${error.message}`,
        reauthorizationRequired: false,
      };
    return {
      code: `cloudflare_${error.code}`.slice(0, 80),
      permanent: true,
      message:
        error.kind === "zone_not_connected"
          ? "The domain's Cloudflare zone is not connected to this workspace."
          : error.kind === "credentials_unreadable"
            ? "Stored Cloudflare credentials could not be read. Check CREDENTIAL_ENCRYPTION_KEY or reconnect Cloudflare."
            : `Cloudflare OAuth is misconfigured on the platform (${error.code}).`,
      reauthorizationRequired: false,
    };
  }
  if (error instanceof CommandPreparationError)
    return {
      code: error.code,
      permanent: error.permanent,
      message: error.message,
      reauthorizationRequired: false,
    };
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: "preparation_failed",
    permanent: false,
    message: `Command preparation failed: ${message}`.slice(0, 1_000),
    reauthorizationRequired: false,
  };
}

export type PreparationDecision =
  | { status: "queued"; retryInSeconds: number }
  | { status: "failed" };

export function preparationFailureDecision(
  failure: PreparationFailure,
  previousPreparationAttempts: number,
): PreparationDecision {
  const attempts = previousPreparationAttempts + 1;
  if (failure.permanent || attempts >= MAX_PREPARATION_ATTEMPTS)
    return { status: "failed" };
  return { status: "queued", retryInSeconds: retryDelaySeconds(attempts) };
}

export type ExpiredLease = {
  delivered: boolean;
  attempts: number;
  preparationAttempts: number;
};

export type LeaseExpiryDecision =
  | { status: "queued"; retryInSeconds: number; reason: string }
  | { status: "failed"; reason: string };

export function leaseExpiryDecision(lease: ExpiredLease): LeaseExpiryDecision {
  if (!lease.delivered) {
    // The API died while preparing: nothing reached the agent.
    const preparations = lease.preparationAttempts + 1;
    if (preparations >= MAX_PREPARATION_ATTEMPTS)
      return { status: "failed", reason: "Command preparation did not complete" };
    return {
      status: "queued",
      retryInSeconds: retryDelaySeconds(preparations),
      reason: "preparation_lease_expired",
    };
  }
  if (lease.attempts >= MAX_DELIVERY_ATTEMPTS)
    return { status: "failed", reason: "Command lease expired too many times" };
  return {
    status: "queued",
    retryInSeconds: retryDelaySeconds(lease.attempts),
    reason: "delivery_lease_expired",
  };
}

/**
 * Classifies agent-reported certificate failures from certbot / nginx output so
 * the panel can tell DNS (Cloudflare) problems from ACME problems.
 */
export function classifyCertificateFailureOutput(output: string | undefined) {
  const text = (output ?? "").toLowerCase();
  if (/missing tls credentials|invalid cloudflare access token|invalid acme account email/.test(text))
    return "command_payload_invalid";
  if (
    /dns-cloudflare|cloudflare api|error determining zone|invalid request headers|authentication error|zone_id|_acme-challenge/.test(
      text,
    )
  )
    return "cloudflare_dns_failed";
  if (/nginx|proxy route|application port/.test(text)) return "proxy_configuration_failed";
  if (/certbot|acme|let's encrypt|letsencrypt|too many certificates|rate limit|urn:ietf:params:acme/.test(text))
    return "acme_failed";
  return "certificate_command_failed";
}

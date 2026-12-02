/**
 * Typed Cloudflare integration failures. The `kind` decides how callers react:
 *
 * - reauthorization_required: the stored grant is permanently unusable
 *   (invalid_grant, missing refresh token, revoked). Only a new OAuth
 *   authorization by a workspace administrator can fix it. Never retried.
 * - configuration: Legacy Hosting's own OAuth client is misconfigured
 *   (invalid_client, unauthorized_client, missing env). Operator action.
 * - zone_not_connected: no enabled Cloudflare zone for the root domain.
 * - credentials_unreadable: the stored credentials cannot be decrypted, which
 *   points at a CREDENTIAL_ENCRYPTION_KEY mismatch, not a revoked grant.
 * - temporary: network errors, timeouts, 429/5xx, lock contention. Retryable.
 */
export type CloudflareFailureKind =
  | "reauthorization_required"
  | "configuration"
  | "zone_not_connected"
  | "credentials_unreadable"
  | "temporary";

export class CloudflareIntegrationError extends Error {
  readonly kind: CloudflareFailureKind;
  readonly code: string;
  readonly status: number | null;
  readonly integrationId: string | null;

  constructor(
    kind: CloudflareFailureKind,
    code: string,
    message: string,
    options: { status?: number | null; integrationId?: string | null } = {},
  ) {
    super(message);
    this.name = "CloudflareIntegrationError";
    this.kind = kind;
    this.code = code;
    this.status = options.status ?? null;
    this.integrationId = options.integrationId ?? null;
  }

  get permanent() {
    return this.kind !== "temporary";
  }
}

/** Raised by the token endpoint client; carries only safe, sanitized data. */
export class CloudflareTokenEndpointError extends Error {
  readonly status: number;
  readonly providerError: string | null;
  readonly operation: "exchange" | "refresh";

  constructor(
    operation: "exchange" | "refresh",
    status: number,
    providerError: string | null,
    message: string,
  ) {
    super(message);
    this.name = "CloudflareTokenEndpointError";
    this.operation = operation;
    this.status = status;
    this.providerError = providerError;
  }
}

/** Shown to users on domains and integrations. Contains no secrets. */
export const REAUTHORIZATION_MESSAGE =
  "Cloudflare authorization expired or was revoked. A workspace administrator must reconnect Cloudflare under Settings → Integrations.";

/**
 * Maps a token endpoint failure to how the platform must react. RFC 6749
 * section 5.2: invalid_grant means the refresh token is invalid, expired,
 * revoked or was issued to another client, so retrying cannot succeed.
 */
export function classifyTokenEndpointFailure(
  error: CloudflareTokenEndpointError,
  integrationId: string | null = null,
): CloudflareIntegrationError {
  const provider = error.providerError ?? "";
  if (provider === "invalid_grant") {
    return new CloudflareIntegrationError(
      "reauthorization_required",
      "invalid_grant",
      `Cloudflare token refresh failed with status ${error.status} (invalid_grant)`,
      { status: error.status, integrationId },
    );
  }
  if (provider === "invalid_client" || provider === "unauthorized_client") {
    return new CloudflareIntegrationError(
      "configuration",
      provider,
      `Cloudflare rejected the platform OAuth client (${provider})`,
      { status: error.status, integrationId },
    );
  }
  if (provider === "invalid_scope") {
    return new CloudflareIntegrationError(
      "reauthorization_required",
      provider,
      "Cloudflare rejected the stored OAuth scope (invalid_scope)",
      { status: error.status, integrationId },
    );
  }
  if (error.status === 429 || error.status >= 500 || error.status === 0) {
    return new CloudflareIntegrationError(
      "temporary",
      provider || `http_${error.status}`,
      error.message,
      { status: error.status, integrationId },
    );
  }
  if (error.status === 401 && !provider) {
    // A bare 401 from the token endpoint is client authentication failure.
    return new CloudflareIntegrationError(
      "configuration",
      "http_401",
      error.message,
      { status: error.status, integrationId },
    );
  }
  // Other 4xx (including 400 invalid_request and upstream challenges) are not
  // retried blindly; they are temporary so they back off and surface in logs,
  // but they never mark a working grant as needing reauthorization.
  return new CloudflareIntegrationError(
    "temporary",
    provider || `http_${error.status}`,
    error.message,
    { status: error.status, integrationId },
  );
}

export function isCloudflareIntegrationError(
  error: unknown,
): error is CloudflareIntegrationError {
  return error instanceof CloudflareIntegrationError;
}

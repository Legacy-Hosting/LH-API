import { randomUUID } from "node:crypto";
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { database } from "../../../core/database/mysql.js";
import { errorMessage, logEvent } from "../../observability/log.js";
import { decryptSecret, encryptSecret } from "../../security/secrets.js";
import {
  classifyTokenEndpointFailure,
  CloudflareIntegrationError,
  CloudflareTokenEndpointError,
  REAUTHORIZATION_MESSAGE,
} from "./cloudflare-errors.js";
import {
  refreshCloudflareAccessToken,
  type CloudflareTokenSet,
} from "./cloudflare-oauth.js";

/**
 * Race-free Cloudflare OAuth access token retrieval.
 *
 * Cloudflare may rotate the refresh token on every refresh. If two processes
 * (lh-api, the certificate worker, a second API instance during a deploy) or
 * two concurrent requests in one process refresh with the same refresh token,
 * the second request gets invalid_grant and, with refresh token reuse
 * detection, the whole grant can be revoked. A refreshed token that is not
 * persisted is lost for the same reason.
 *
 * Guarantees implemented here:
 * 1. Only one refresh per integration at a time, across processes: a MySQL
 *    named lock (GET_LOCK) held on a dedicated connection. The lock is released
 *    automatically by MySQL if the process or connection dies.
 * 2. Double-checked refresh: after the lock is acquired, the row is re-read; if
 *    another holder already refreshed (credentials_version changed or the token
 *    is no longer near expiry), its token is used and no request is sent.
 * 3. Atomic compare-and-swap persistence: the new token set is written only if
 *    credentials_version still equals the version that was refreshed, so an
 *    older token set can never overwrite a newer one.
 * 4. invalid_grant (and missing refresh tokens) mark the integration
 *    `reauthorization_required` and are never retried until an administrator
 *    reconnects Cloudflare. Temporary failures are counted and retried later.
 * 5. No token, secret or authorization code is ever logged.
 */

export const REFRESH_SKEW_MS = 2 * 60 * 1000;
const LOCK_WAIT_SECONDS = 25;
const SAVE_ATTEMPTS = 3;

export type StoredCloudflareCredentials = {
  integrationId: string;
  teamId: string;
  version: number;
  encryptedCredentials: Buffer;
  tokenExpiresAt: Date | null;
  authStatus: "connected" | "reauthorization_required";
  authErrorCode: string | null;
  disconnected: boolean;
};

export const LOCK_UNAVAILABLE = Symbol("cloudflare_refresh_lock_unavailable");

export interface CloudflareCredentialStore {
  read(integrationId: string): Promise<StoredCloudflareCredentials | null>;
  withRefreshLock<T>(
    integrationId: string,
    action: () => Promise<T>,
  ): Promise<T | typeof LOCK_UNAVAILABLE>;
  /** Compare-and-swap on credentials_version. Returns false if it changed. */
  saveRefreshed(
    integrationId: string,
    expectedVersion: number,
    encryptedCredentials: Buffer,
    tokenExpiresAt: Date | null,
  ): Promise<boolean>;
  /** Returns true only for the call that changed the state. */
  markReauthorizationRequired(
    integrationId: string,
    expectedVersion: number,
    code: string,
  ): Promise<boolean>;
  recordTemporaryFailure(integrationId: string, code: string): Promise<void>;
}

export type TokenRefreshDependencies = {
  store: CloudflareCredentialStore;
  refresh: (refreshToken: string) => Promise<CloudflareTokenSet>;
  encrypt: (value: string) => Buffer;
  decrypt: (value: Buffer) => string;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
};

export function needsRefresh(tokenExpiresAt: Date | null, now: number) {
  return Boolean(
    tokenExpiresAt && tokenExpiresAt.getTime() < now + REFRESH_SKEW_MS,
  );
}

function reauthorizationError(integrationId: string, code: string) {
  return new CloudflareIntegrationError(
    "reauthorization_required",
    code,
    REAUTHORIZATION_MESSAGE,
    { integrationId },
  );
}

function readTokens(
  stored: StoredCloudflareCredentials,
  dependencies: TokenRefreshDependencies,
): CloudflareTokenSet {
  try {
    const parsed = JSON.parse(
      dependencies.decrypt(stored.encryptedCredentials),
    ) as Partial<CloudflareTokenSet>;
    if (typeof parsed.access_token !== "string" || !parsed.access_token)
      throw new Error("missing access token");
    return parsed as CloudflareTokenSet;
  } catch {
    throw new CloudflareIntegrationError(
      "credentials_unreadable",
      "credentials_unreadable",
      "Stored Cloudflare credentials could not be decrypted or parsed",
      { integrationId: stored.integrationId },
    );
  }
}

function assertUsable(stored: StoredCloudflareCredentials | null, integrationId: string) {
  if (!stored || stored.disconnected)
    throw new CloudflareIntegrationError(
      "zone_not_connected",
      "cloudflare_integration_disconnected",
      "The Cloudflare integration is disconnected",
      { integrationId },
    );
  if (stored.authStatus === "reauthorization_required")
    throw reauthorizationError(
      integrationId,
      stored.authErrorCode ?? "reauthorization_required",
    );
  return stored;
}

// In-process single flight, keyed per credential store. Concurrent callers in
// one process share a single refresh, so they never queue up pool connections
// waiting for the MySQL named lock (which could starve the pool while the lock
// holder needs a connection to save).
const inFlight = new WeakMap<CloudflareCredentialStore, Map<string, Promise<string>>>();

export async function getCloudflareAccessToken(
  integrationId: string,
  context: { correlationId?: string } = {},
  dependencies: TokenRefreshDependencies = defaultTokenRefreshDependencies(),
): Promise<string> {
  const correlationId = context.correlationId ?? randomUUID();
  const initial = assertUsable(
    await dependencies.store.read(integrationId),
    integrationId,
  );
  const initialTokens = readTokens(initial, dependencies);
  if (!needsRefresh(initial.tokenExpiresAt, dependencies.now()))
    return initialTokens.access_token;

  const pending =
    inFlight.get(dependencies.store) ?? new Map<string, Promise<string>>();
  inFlight.set(dependencies.store, pending);
  const existing = pending.get(integrationId);
  if (existing) return existing;
  const refresh = refreshUnderLock(
    integrationId,
    initial,
    correlationId,
    dependencies,
  ).finally(() => {
    pending.delete(integrationId);
  });
  pending.set(integrationId, refresh);
  return refresh;
}

async function refreshUnderLock(
  integrationId: string,
  initial: StoredCloudflareCredentials,
  correlationId: string,
  dependencies: TokenRefreshDependencies,
): Promise<string> {
  const fields = {
    integrationId,
    teamId: initial.teamId,
    correlationId,
  };

  const result = await dependencies.store.withRefreshLock(
    integrationId,
    async () => {
      // Double-check under the lock: another process may have refreshed.
      const current = assertUsable(
        await dependencies.store.read(integrationId),
        integrationId,
      );
      const currentTokens = readTokens(current, dependencies);
      if (!needsRefresh(current.tokenExpiresAt, dependencies.now())) {
        logEvent("info", "cloudflare.oauth.refresh_skipped", {
          ...fields,
          reason: "already_refreshed",
          version: current.version,
        });
        return currentTokens.access_token;
      }
      if (!currentTokens.refresh_token) {
        await flagReauthorization(current, "missing_refresh_token", dependencies, fields);
        throw reauthorizationError(integrationId, "missing_refresh_token");
      }

      logEvent("info", "cloudflare.oauth.refresh_started", {
        ...fields,
        version: current.version,
      });
      let refreshed: CloudflareTokenSet;
      try {
        refreshed = await dependencies.refresh(currentTokens.refresh_token);
      } catch (error) {
        const classified =
          error instanceof CloudflareTokenEndpointError
            ? classifyTokenEndpointFailure(error, integrationId)
            : error instanceof CloudflareIntegrationError
              ? error
              : new CloudflareIntegrationError(
                  errorMessage(error) === "Cloudflare OAuth is not configured"
                    ? "configuration"
                    : "temporary",
                  "refresh_failed",
                  errorMessage(error),
                  { integrationId },
                );
        logEvent("error", "cloudflare.oauth.refresh_failed", {
          ...fields,
          errorType: classified.kind,
          errorCode: classified.code,
          status: classified.status,
          version: current.version,
          ...(classified.code === "timeout" || classified.code === "network_error"
            ? {
                note: "request outcome unknown; if Cloudflare rotated the grant the next refresh returns invalid_grant",
              }
            : {}),
        });
        if (classified.kind === "reauthorization_required") {
          await flagReauthorization(current, classified.code, dependencies, fields);
          throw reauthorizationError(integrationId, classified.code);
        }
        try {
          await dependencies.store.recordTemporaryFailure(
            integrationId,
            classified.code,
          );
        } catch {
          // Failure bookkeeping must not hide the original error.
        }
        throw classified;
      }

      // Keep the previous refresh token only when Cloudflare did not rotate it.
      const tokenSet: CloudflareTokenSet = {
        ...refreshed,
        refresh_token: refreshed.refresh_token ?? currentTokens.refresh_token,
      };
      const expiresAt = refreshed.expires_in
        ? new Date(dependencies.now() + refreshed.expires_in * 1000)
        : null;
      const encrypted = dependencies.encrypt(JSON.stringify(tokenSet));

      let saved: boolean | undefined;
      let lastError: unknown;
      for (let attempt = 1; attempt <= SAVE_ATTEMPTS; attempt += 1) {
        try {
          saved = await dependencies.store.saveRefreshed(
            integrationId,
            current.version,
            encrypted,
            expiresAt,
          );
          break;
        } catch (error) {
          lastError = error;
          if (attempt < SAVE_ATTEMPTS) await dependencies.sleep(250 * attempt);
        }
      }
      if (saved === undefined) {
        // The new token set exists only in memory. If Cloudflare rotated the
        // refresh token, the stored one is now invalid; this event is the
        // signal that a reconnect may be needed.
        logEvent("error", "cloudflare.oauth.refresh_persist_failed", {
          ...fields,
          errorType: "database",
          message: errorMessage(lastError),
          rotated: Boolean(refreshed.refresh_token),
          version: current.version,
        });
        throw new CloudflareIntegrationError(
          "temporary",
          "refresh_persist_failed",
          "Refreshed Cloudflare credentials could not be stored",
          { integrationId },
        );
      }
      if (!saved) {
        // Should not happen while the lock is held, but never overwrite a newer
        // version: use whatever is stored now.
        logEvent("warn", "cloudflare.oauth.refresh_conflict", {
          ...fields,
          version: current.version,
        });
        const latest = assertUsable(
          await dependencies.store.read(integrationId),
          integrationId,
        );
        return readTokens(latest, dependencies).access_token;
      }
      logEvent("info", "cloudflare.oauth.refresh_succeeded", {
        ...fields,
        rotated: Boolean(refreshed.refresh_token),
        expiresAt: expiresAt?.toISOString() ?? null,
        version: current.version + 1,
      });
      return tokenSet.access_token;
    },
  );

  if (result !== LOCK_UNAVAILABLE) return result;

  // Another holder kept the lock for the whole wait. If it refreshed, use it.
  const latest = assertUsable(
    await dependencies.store.read(integrationId),
    integrationId,
  );
  if (!needsRefresh(latest.tokenExpiresAt, dependencies.now()))
    return readTokens(latest, dependencies).access_token;
  logEvent("warn", "cloudflare.oauth.refresh_lock_timeout", fields);
  throw new CloudflareIntegrationError(
    "temporary",
    "refresh_lock_timeout",
    "Timed out waiting for a concurrent Cloudflare token refresh",
    { integrationId },
  );
}

async function flagReauthorization(
  stored: StoredCloudflareCredentials,
  code: string,
  dependencies: TokenRefreshDependencies,
  fields: Record<string, unknown>,
) {
  try {
    const changed = await dependencies.store.markReauthorizationRequired(
      stored.integrationId,
      stored.version,
      code,
    );
    if (changed)
      logEvent("error", "cloudflare.oauth.reauthorization_required", {
        ...fields,
        errorType: "reauthorization_required",
        errorCode: code,
      });
  } catch (error) {
    logEvent("error", "cloudflare.oauth.reauthorization_flag_failed", {
      ...fields,
      errorType: "database",
      message: errorMessage(error),
    });
  }
}

type CredentialRow = RowDataPacket & {
  integrationId: string;
  teamId: string;
  version: number;
  credentials: Buffer;
  tokenExpiresAt: Date | null;
  authStatus: "connected" | "reauthorization_required";
  authErrorCode: string | null;
  disconnected: number;
};

export function refreshLockName(integrationId: string) {
  return `lh:cf-oauth-refresh:${integrationId}`;
}

export const mysqlCredentialStore: CloudflareCredentialStore = {
  async read(integrationId) {
    const [rows] = await database().query<CredentialRow[]>(
      `SELECT BIN_TO_UUID(id) AS integrationId,BIN_TO_UUID(team_id) AS teamId,
              credentials_version AS version,encrypted_credentials AS credentials,
              token_expires_at AS tokenExpiresAt,auth_status AS authStatus,
              auth_error_code AS authErrorCode,disconnected_at IS NOT NULL AS disconnected
       FROM integrations WHERE id=UUID_TO_BIN(?) AND provider='cloudflare' LIMIT 1`,
      [integrationId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      integrationId: row.integrationId,
      teamId: row.teamId,
      version: Number(row.version),
      encryptedCredentials: row.credentials,
      tokenExpiresAt: row.tokenExpiresAt,
      authStatus: row.authStatus,
      authErrorCode: row.authErrorCode,
      disconnected: Boolean(row.disconnected),
    };
  },

  async withRefreshLock(integrationId, action) {
    const name = refreshLockName(integrationId);
    const connection: PoolConnection = await database().getConnection();
    let healthy = true;
    try {
      const [[lock]] = await connection.query<
        (RowDataPacket & { acquired: number | null })[]
      >("SELECT GET_LOCK(?, ?) AS acquired", [name, LOCK_WAIT_SECONDS]);
      if (lock?.acquired !== 1) return LOCK_UNAVAILABLE;
      try {
        return await action();
      } finally {
        try {
          await connection.query("SELECT RELEASE_LOCK(?)", [name]);
        } catch {
          // A broken connection releases the lock server-side; never reuse it.
          healthy = false;
        }
      }
    } finally {
      if (healthy) connection.release();
      else connection.destroy();
    }
  },

  async saveRefreshed(integrationId, expectedVersion, encryptedCredentials, tokenExpiresAt) {
    const [result] = await database().execute<ResultSetHeader>(
      `UPDATE integrations SET encrypted_credentials=?,token_expires_at=?,
         credentials_version=credentials_version+1,auth_status='connected',
         auth_error_code=NULL,auth_error_at=NULL,refresh_failure_count=0,
         last_refreshed_at=CURRENT_TIMESTAMP(3),updated_at=CURRENT_TIMESTAMP(3)
       WHERE id=UUID_TO_BIN(?) AND credentials_version=? AND disconnected_at IS NULL`,
      [encryptedCredentials, tokenExpiresAt, integrationId, expectedVersion],
    );
    return result.affectedRows === 1;
  },

  async markReauthorizationRequired(integrationId, expectedVersion, code) {
    const connection = await database().getConnection();
    try {
      await connection.beginTransaction();
      const [result] = await connection.execute<ResultSetHeader>(
        `UPDATE integrations SET auth_status='reauthorization_required',auth_error_code=?,
           auth_error_at=CURRENT_TIMESTAMP(3),updated_at=CURRENT_TIMESTAMP(3)
         WHERE id=UUID_TO_BIN(?) AND credentials_version=?
           AND auth_status<>'reauthorization_required' AND disconnected_at IS NULL`,
        [code.slice(0, 80), integrationId, expectedVersion],
      );
      if (result.affectedRows === 1) {
        await connection.execute(
          `INSERT INTO notifications
           (id,team_id,notification_type,severity,title,message,resource_type,resource_id)
           SELECT UUID_TO_BIN(?),team_id,'cloudflare_reauthorization_required','error',
                  'Cloudflare must be reconnected',?, 'integration',BIN_TO_UUID(id)
           FROM integrations WHERE id=UUID_TO_BIN(?)`,
          [randomUUID(), REAUTHORIZATION_MESSAGE, integrationId],
        );
        await connection.execute(
          `INSERT INTO audit_events (team_id,product_key,action,resource_type,resource_id,metadata)
           SELECT team_id,'panel','integration.cloudflare.reauthorization_required','integration',BIN_TO_UUID(id),?
           FROM integrations WHERE id=UUID_TO_BIN(?)`,
          [JSON.stringify({ reason: code.slice(0, 80) }), integrationId],
        );
      }
      await connection.commit();
      return result.affectedRows === 1;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  async recordTemporaryFailure(integrationId, code) {
    await database().execute(
      `UPDATE integrations SET refresh_failure_count=refresh_failure_count+1,
         auth_error_code=IF(auth_status='connected',?,auth_error_code),
         auth_error_at=CURRENT_TIMESTAMP(3)
       WHERE id=UUID_TO_BIN(?)`,
      [code.slice(0, 80), integrationId],
    );
  },
};

export function defaultTokenRefreshDependencies(): TokenRefreshDependencies {
  return {
    store: mysqlCredentialStore,
    refresh: (refreshToken) => refreshCloudflareAccessToken(refreshToken),
    encrypt: encryptSecret,
    decrypt: decryptSecret,
    now: () => Date.now(),
    sleep: (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
  };
}

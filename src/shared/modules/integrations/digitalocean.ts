import type { ResultSetHeader, RowDataPacket } from "mysql2";
import { env } from "../../../core/config/env.js";
import { database } from "../../../core/database/mysql.js";
import { decryptSecret, encryptSecret } from "../../security/secrets.js";
import { logEvent } from "../../observability/log.js";

const OAUTH_ORIGIN = "https://cloud.digitalocean.com";
const USER_AGENT = "Legacy-Hosting-Panel/1.0 (+https://legacyhosting.xyz)";
/** Refresh when the access token has less than this left (tokens last 30 days). */
const REFRESH_MARGIN_MS = 24 * 60 * 60 * 1000;

export class DigitalOceanError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

export type DigitalOceanTokenSet = {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
  info?: {
    name?: string;
    email?: string;
    uuid?: string;
    team_uuid?: string;
    team_name?: string;
  };
};

function configuration() {
  const clientId = env.DIGITALOCEAN_OAUTH_CLIENT_ID;
  const clientSecret = env.DIGITALOCEAN_OAUTH_CLIENT_SECRET;
  const redirectUri = env.DIGITALOCEAN_OAUTH_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri)
    throw new DigitalOceanError(
      "digitalocean_not_configured",
      "DigitalOcean OAuth is not configured on the API",
    );
  return { clientId, clientSecret, redirectUri };
}

export function digitalOceanConfigured() {
  return Boolean(
    env.DIGITALOCEAN_OAUTH_CLIENT_ID &&
      env.DIGITALOCEAN_OAUTH_CLIENT_SECRET &&
      env.DIGITALOCEAN_OAUTH_REDIRECT_URI,
  );
}

export function digitalOceanAuthorizationUrl(state: string) {
  const config = configuration();
  const url = new URL("/v1/oauth/authorize", OAUTH_ORIGIN);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", env.DIGITALOCEAN_OAUTH_SCOPES);
  url.searchParams.set("state", state);
  return url.toString();
}

function validTokenSet(payload: unknown): DigitalOceanTokenSet {
  const value = payload as Partial<DigitalOceanTokenSet> | null;
  if (!value || typeof value.access_token !== "string" || !value.access_token)
    throw new DigitalOceanError(
      "invalid_token_response",
      "DigitalOcean returned an invalid token response",
    );
  return value as DigitalOceanTokenSet;
}

async function tokenRequest(
  parameters: Record<string, string>,
  operation: "exchange" | "refresh",
  fetcher: typeof fetch = fetch,
) {
  const config = configuration();
  const body = new URLSearchParams({
    ...parameters,
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });
  let response: Response;
  try {
    response = await fetcher(new URL("/v1/oauth/token", OAUTH_ORIGIN), {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": USER_AGENT,
      },
      body,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new DigitalOceanError(
      "network_error",
      `DigitalOcean token ${operation} did not complete`,
    );
  }
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const providerError =
      typeof (payload as { error?: unknown })?.error === "string"
        ? String((payload as { error: string }).error)
            .replace(/[^a-zA-Z0-9_.-]/g, "")
            .slice(0, 80)
        : null;
    throw new DigitalOceanError(
      providerError ?? `http_${response.status}`,
      `DigitalOcean token ${operation} failed with status ${response.status}${providerError ? ` (${providerError})` : ""}`,
      response.status,
    );
  }
  return validTokenSet(payload);
}

export function exchangeDigitalOceanCode(code: string, fetcher?: typeof fetch) {
  const config = configuration();
  return tokenRequest(
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: config.redirectUri,
    },
    "exchange",
    fetcher,
  );
}

export function refreshDigitalOceanToken(
  refreshToken: string,
  fetcher?: typeof fetch,
) {
  return tokenRequest(
    { grant_type: "refresh_token", refresh_token: refreshToken },
    "refresh",
    fetcher,
  );
}

export async function revokeDigitalOceanToken(accessToken: string) {
  try {
    await fetch(new URL("/v1/oauth/revoke", OAUTH_ORIGIN), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": USER_AGENT,
      },
      body: new URLSearchParams({ token: accessToken }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // Best effort: the integration is disconnected locally either way.
  }
}

/** Calls the DigitalOcean API v2. Throws DigitalOceanError with a safe message. */
export async function digitalOceanApi<T>(
  accessToken: string,
  path: string,
  options: { method?: string; body?: unknown } = {},
  fetcher: typeof fetch = fetch,
): Promise<T> {
  let response: Response;
  try {
    response = await fetcher(new URL(`/v2${path}`, env.DIGITALOCEAN_API_ORIGIN), {
      method: options.method ?? "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        "User-Agent": USER_AGENT,
        ...(options.body === undefined
          ? {}
          : { "Content-Type": "application/json" }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new DigitalOceanError(
      "digitalocean_unreachable",
      "DigitalOcean could not be reached. Try again in a moment.",
    );
  }
  if (response.status === 204) return undefined as T;
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const message =
      typeof (payload as { message?: unknown })?.message === "string"
        ? String((payload as { message: string }).message).slice(0, 300)
        : `DigitalOcean request failed with status ${response.status}`;
    const code =
      response.status === 401
        ? "digitalocean_reauthorization_required"
        : response.status === 403
          ? "digitalocean_forbidden"
          : response.status === 404
            ? "digitalocean_not_found"
            : response.status === 422
              ? "digitalocean_invalid_request"
              : "digitalocean_request_failed";
    throw new DigitalOceanError(code, message, response.status);
  }
  return payload as T;
}

type IntegrationTokenRow = RowDataPacket & {
  encryptedCredentials: Buffer;
  tokenExpiresAt: Date | null;
  authStatus: string;
};

async function markReauthorizationRequired(integrationId: string, code: string) {
  await database().execute(
    `UPDATE integrations SET auth_status='reauthorization_required',auth_error_code=?,
       auth_error_at=CURRENT_TIMESTAMP(3),refresh_failure_count=refresh_failure_count+1
     WHERE id=UUID_TO_BIN(?) AND provider='digitalocean'`,
    [code.slice(0, 80), integrationId],
  );
}

/**
 * Returns a usable access token for a DigitalOcean integration, refreshing it
 * under a row lock when it is close to expiry (refresh tokens are single use).
 */
export async function digitalOceanAccessToken(
  integrationId: string,
  dependencies: { refresh: typeof refreshDigitalOceanToken } = {
    refresh: refreshDigitalOceanToken,
  },
) {
  const [rows] = await database().query<IntegrationTokenRow[]>(
    `SELECT encrypted_credentials AS encryptedCredentials,token_expires_at AS tokenExpiresAt,
            auth_status AS authStatus
     FROM integrations WHERE id=UUID_TO_BIN(?) AND provider='digitalocean'
       AND disconnected_at IS NULL LIMIT 1`,
    [integrationId],
  );
  const row = rows[0];
  if (!row)
    throw new DigitalOceanError(
      "digitalocean_not_connected",
      "DigitalOcean is not connected for this cluster",
    );
  if (row.authStatus === "reauthorization_required")
    throw new DigitalOceanError(
      "digitalocean_reauthorization_required",
      "DigitalOcean must be reconnected under Settings → Integrations",
    );
  const tokens = JSON.parse(
    decryptSecret(row.encryptedCredentials),
  ) as DigitalOceanTokenSet;
  if (
    !row.tokenExpiresAt ||
    row.tokenExpiresAt.getTime() - Date.now() > REFRESH_MARGIN_MS
  )
    return tokens.access_token;

  const connection = await database().getConnection();
  try {
    await connection.beginTransaction();
    const [locked] = await connection.query<IntegrationTokenRow[]>(
      `SELECT encrypted_credentials AS encryptedCredentials,token_expires_at AS tokenExpiresAt,
              auth_status AS authStatus
       FROM integrations WHERE id=UUID_TO_BIN(?) AND provider='digitalocean'
         AND disconnected_at IS NULL FOR UPDATE`,
      [integrationId],
    );
    const current = locked[0];
    if (!current) throw new DigitalOceanError("digitalocean_not_connected", "DigitalOcean is not connected");
    const currentTokens = JSON.parse(
      decryptSecret(current.encryptedCredentials),
    ) as DigitalOceanTokenSet;
    if (
      current.tokenExpiresAt &&
      current.tokenExpiresAt.getTime() - Date.now() > REFRESH_MARGIN_MS
    ) {
      await connection.commit();
      return currentTokens.access_token;
    }
    if (!currentTokens.refresh_token)
      throw new DigitalOceanError(
        "digitalocean_reauthorization_required",
        "DigitalOcean must be reconnected under Settings → Integrations",
      );
    let refreshed: DigitalOceanTokenSet;
    try {
      refreshed = await dependencies.refresh(currentTokens.refresh_token);
    } catch (error) {
      await connection.rollback();
      if (
        error instanceof DigitalOceanError &&
        error.status >= 400 &&
        error.status < 500
      ) {
        await markReauthorizationRequired(integrationId, error.code);
        throw new DigitalOceanError(
          "digitalocean_reauthorization_required",
          "DigitalOcean must be reconnected under Settings → Integrations",
        );
      }
      throw error;
    }
    const next = { ...currentTokens, ...refreshed };
    await connection.execute<ResultSetHeader>(
      `UPDATE integrations SET encrypted_credentials=?,token_expires_at=?,
         credentials_version=credentials_version+1,last_refreshed_at=CURRENT_TIMESTAMP(3),
         refresh_failure_count=0,auth_status='connected',auth_error_code=NULL,auth_error_at=NULL
       WHERE id=UUID_TO_BIN(?)`,
      [
        encryptSecret(JSON.stringify(next)),
        refreshed.expires_in
          ? new Date(Date.now() + refreshed.expires_in * 1000)
          : null,
        integrationId,
      ],
    );
    await connection.commit();
    logEvent("info", "digitalocean.oauth.refreshed", { integrationId });
    return next.access_token;
  } catch (error) {
    try {
      await connection.rollback();
    } catch {
      // already rolled back
    }
    throw error;
  } finally {
    connection.release();
  }
}

export type DigitalOceanCluster = {
  id: string;
  name: string;
  engine: string;
  version?: string;
  region?: string;
  status?: string;
  size?: string;
  num_nodes?: number;
  created_at?: string;
  connection?: {
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database?: string;
    ssl?: boolean;
  };
};

export async function listDigitalOceanClusters(accessToken: string) {
  const payload = await digitalOceanApi<{ databases?: DigitalOceanCluster[] | null }>(
    accessToken,
    "/databases",
  );
  return payload.databases ?? [];
}

export async function getDigitalOceanCluster(accessToken: string, clusterId: string) {
  const payload = await digitalOceanApi<{ database: DigitalOceanCluster }>(
    accessToken,
    `/databases/${encodeURIComponent(clusterId)}`,
  );
  return payload.database;
}

export async function getDigitalOceanClusterCa(accessToken: string, clusterId: string) {
  const payload = await digitalOceanApi<{ ca?: { certificate?: string } }>(
    accessToken,
    `/databases/${encodeURIComponent(clusterId)}/ca`,
  );
  const certificate = payload.ca?.certificate;
  if (!certificate)
    throw new DigitalOceanError(
      "digitalocean_ca_missing",
      "DigitalOcean did not return a CA certificate for this cluster",
    );
  // DigitalOcean returns the PEM base64-encoded.
  return Buffer.from(certificate, "base64").toString("utf8");
}

export function publicCluster(cluster: DigitalOceanCluster) {
  return {
    id: cluster.id,
    name: cluster.name,
    engine: cluster.engine,
    version: cluster.version ?? null,
    region: cluster.region ?? null,
    status: cluster.status ?? null,
    size: cluster.size ?? null,
    nodes: cluster.num_nodes ?? null,
    host: cluster.connection?.host ?? null,
    port: cluster.connection?.port ?? null,
    createdAt: cluster.created_at ?? null,
  };
}

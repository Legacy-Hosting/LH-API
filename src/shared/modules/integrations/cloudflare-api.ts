import type { RowDataPacket } from "mysql2";
import { database } from "../../../core/database/mysql.js";
import { CloudflareIntegrationError } from "./cloudflare-errors.js";
import { getCloudflareAccessToken } from "./cloudflare-token-refresh.js";

type ZoneConnection = RowDataPacket & {
  integrationId: string;
  zoneId: string;
  authStatus: "connected" | "reauthorization_required";
};

export type CloudflareZoneConnection = {
  integrationId: string;
  zoneId: string;
  authStatus: "connected" | "reauthorization_required";
};

/** Finds the connected zone for a root domain without touching Cloudflare. */
export async function cloudflareZoneConnection(
  teamId: string,
  rootDomain: string,
): Promise<CloudflareZoneConnection | null> {
  const [rows] = await database().query<ZoneConnection[]>(
    `SELECT BIN_TO_UUID(i.id) AS integrationId,r.external_resource_id AS zoneId,
            i.auth_status AS authStatus
     FROM integration_resources r JOIN integrations i ON i.id=r.integration_id
     WHERE i.team_id=UUID_TO_BIN(?) AND i.provider='cloudflare' AND i.disconnected_at IS NULL
       AND r.resource_type='zone' AND r.display_name=? AND r.enabled=TRUE
     ORDER BY i.auth_status='connected' DESC,i.updated_at DESC LIMIT 1`,
    [teamId, rootDomain],
  );
  const row = rows[0];
  return row
    ? {
        integrationId: row.integrationId,
        zoneId: row.zoneId,
        authStatus: row.authStatus,
      }
    : null;
}

export async function cloudflareAccessForZone(
  teamId: string,
  rootDomain: string,
  context: { correlationId?: string } = {},
) {
  const connection = await cloudflareZoneConnection(teamId, rootDomain);
  if (!connection)
    throw new CloudflareIntegrationError(
      "zone_not_connected",
      "cloudflare_zone_not_connected",
      "cloudflare_zone_not_connected",
    );
  const accessToken = await getCloudflareAccessToken(
    connection.integrationId,
    context,
  );
  return {
    integrationId: connection.integrationId,
    zoneId: connection.zoneId,
    accessToken,
  };
}

async function cloudflareRequest<T>(
  path: string,
  accessToken: string,
  init: RequestInit = {},
) {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
    signal: AbortSignal.timeout(20_000),
  });
  let payload: {
    success?: boolean;
    result?: T;
    errors?: { code: number; message: string }[];
  } = {};
  try {
    payload = (await response.json()) as typeof payload;
  } catch {
    // Non-JSON (for example an upstream error page); use the status below.
  }
  if (!response.ok || !payload.success) {
    const message =
      payload.errors?.[0]?.message ??
      `Cloudflare API failed with status ${response.status}`;
    throw new CloudflareIntegrationError(
      // API failures surface to the user (domain last_error) and are retried
      // with backoff; they never mark the OAuth grant as revoked.
      "temporary",
      `cloudflare_api_${response.status}`,
      message.slice(0, 500),
      { status: response.status },
    );
  }
  return payload.result as T;
}

export async function provisionCloudflareCname(input: {
  teamId: string;
  rootDomain: string;
  hostname: string;
  target: string;
  proxied: boolean;
}) {
  const connection = await cloudflareAccessForZone(
    input.teamId,
    input.rootDomain,
  );
  const existing = await cloudflareRequest<{ id: string }[]>(
    `/zones/${connection.zoneId}/dns_records?type=CNAME&name=${encodeURIComponent(input.hostname)}`,
    connection.accessToken,
  );
  const body = JSON.stringify({
    type: "CNAME",
    name: input.hostname,
    content: input.target,
    proxied: input.proxied,
    ttl: 1,
  });
  const record = existing[0]
    ? await cloudflareRequest<{ id: string }>(
        `/zones/${connection.zoneId}/dns_records/${existing[0].id}`,
        connection.accessToken,
        { method: "PUT", body },
      )
    : await cloudflareRequest<{ id: string }>(
        `/zones/${connection.zoneId}/dns_records`,
        connection.accessToken,
        { method: "POST", body },
      );
  return { integrationId: connection.integrationId, recordId: record.id };
}

export async function removeCloudflareRecord(
  teamId: string,
  rootDomain: string,
  recordId: string,
) {
  const connection = await cloudflareAccessForZone(teamId, rootDomain);
  await cloudflareRequest(
    `/zones/${connection.zoneId}/dns_records/${recordId}`,
    connection.accessToken,
    { method: "DELETE" },
  );
}

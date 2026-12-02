import { randomUUID } from "node:crypto";
import type { RowDataPacket } from "mysql2";
import type { Pool } from "mysql2/promise";
import { database } from "../../../../core/database/mysql.js";
import {
  cloudflareZoneConnection,
  provisionCloudflareCname,
} from "../../../../shared/modules/integrations/cloudflare-api.js";
import { errorMessage, logEvent } from "../../../../shared/observability/log.js";
import { domainProxyRoutes } from "../../../../workers/certificate-scheduler.js";

/**
 * User-triggered retry for a domain whose DNS provisioning or certificate
 * failed (for example while Cloudflare needed reauthorization). It only
 * creates/updates the CNAME of this one hostname when DNS was never
 * provisioned, then queues a single certificate command. Nothing runs for any
 * other domain.
 */

export class DomainRetryError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, message = code) {
    super(message);
    this.name = "DomainRetryError";
    this.code = code;
    this.status = status;
  }
}

type DomainRow = RowDataPacket & {
  domainId: string;
  hostname: string;
  rootDomain: string;
  status: "pending" | "active" | "error";
  proxyStatus: string;
  proxied: number;
  providerRecordId: string | null;
  certificateExpiresAt: Date | null;
  applicationId: string;
  routingMode: "shared" | "dedicated";
  primaryDomainId: string | null;
  nodeId: string;
  cnameTarget: string;
};

export type DomainRetryDependencies = {
  database: () => Pool;
  zoneConnection: typeof cloudflareZoneConnection;
  provisionCname: typeof provisionCloudflareCname;
};

const defaults: DomainRetryDependencies = {
  database,
  zoneConnection: cloudflareZoneConnection,
  provisionCname: provisionCloudflareCname,
};

export async function retryDomainProvisioning(
  input: { domainId: string; teamId: string; userId: string; correlationId: string },
  dependencies: DomainRetryDependencies = defaults,
) {
  const pool = dependencies.database();
  const [rows] = await pool.query<DomainRow[]>(
    `SELECT BIN_TO_UUID(d.id) AS domainId,d.hostname,d.root_domain AS rootDomain,d.status,
            d.proxy_status AS proxyStatus,d.proxied,d.provider_record_id AS providerRecordId,
            d.certificate_expires_at AS certificateExpiresAt,
            BIN_TO_UUID(a.id) AS applicationId,ad.routing_mode AS routingMode,
            BIN_TO_UUID(a.domain_id) AS primaryDomainId,BIN_TO_UUID(a.node_id) AS nodeId,
            n.cname_target AS cnameTarget
     FROM domains d JOIN application_domains ad ON ad.domain_id=d.id
     JOIN applications a ON a.id=ad.application_id AND a.deleted_at IS NULL
     JOIN nodes n ON n.id=a.node_id
     WHERE d.id=UUID_TO_BIN(?) AND d.team_id=UUID_TO_BIN(?) LIMIT 1`,
    [input.domainId, input.teamId],
  );
  const domain = rows[0];
  if (!domain) throw new DomainRetryError("domain_not_found", 404);

  const zone = await dependencies.zoneConnection(input.teamId, domain.rootDomain);
  if (!zone)
    throw new DomainRetryError("cloudflare_zone_not_connected", 409);
  if (zone.authStatus === "reauthorization_required")
    throw new DomainRetryError(
      "cloudflare_reauthorization_required",
      409,
      "Reconnect Cloudflare under Settings → Integrations before retrying.",
    );

  const [active] = await pool.query<RowDataPacket[]>(
    `SELECT 1 FROM node_commands WHERE domain_ref=? AND status IN ('queued','leased')
       AND command_type IN ('configure_proxy','renew_certificate') LIMIT 1`,
    [domain.domainId],
  );
  if (active.length) throw new DomainRetryError("certificate_already_queued", 409);

  const fields = {
    domainId: domain.domainId,
    hostname: domain.hostname,
    teamId: input.teamId,
    nodeId: domain.nodeId,
    correlationId: input.correlationId,
  };

  let dns: { integrationId: string; recordId: string } | null = null;
  if (domain.status !== "active" || !domain.providerRecordId) {
    try {
      dns = await dependencies.provisionCname({
        teamId: input.teamId,
        rootDomain: domain.rootDomain,
        hostname: domain.hostname,
        target: domain.cnameTarget,
        proxied: Boolean(domain.proxied),
      });
      logEvent("info", "domain.dns_provisioned", fields);
    } catch (error) {
      const message = errorMessage(error).slice(0, 4_000) || "cloudflare_dns_failed";
      await pool.execute(
        "UPDATE domains SET status='error',last_error=? WHERE id=UUID_TO_BIN(?)",
        [message, domain.domainId],
      );
      logEvent("error", "domain.dns_provisioning_failed", {
        ...fields,
        errorType: "cloudflare_dns_failed",
        message,
      });
      throw new DomainRetryError("cloudflare_dns_failed", 502, message);
    }
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const routes = await domainProxyRoutes(
      connection,
      domain.applicationId,
      domain.routingMode === "shared" && domain.primaryDomainId
        ? domain.primaryDomainId
        : domain.domainId,
    );
    await connection.execute(
      `UPDATE domains SET integration_id=COALESCE(UUID_TO_BIN(?),integration_id),
         provider_record_id=COALESCE(?,provider_record_id),status='active',
         proxy_status=IF(proxy_status='active','active',IF(?, 'configuring', 'pending')),
         last_error=NULL,certificate_error_code=NULL,certificate_failure_count=0,
         certificate_retry_at=NULL
       WHERE id=UUID_TO_BIN(?)`,
      [
        dns?.integrationId ?? null,
        dns?.recordId ?? null,
        routes.length > 0,
        domain.domainId,
      ],
    );
    let commandId: string | null = null;
    if (routes.length) {
      commandId = randomUUID();
      await connection.execute(
        `INSERT INTO node_commands (id,node_id,application_id,command_type,payload,correlation_id)
         VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),?,?,?)`,
        [
          commandId,
          domain.nodeId,
          domain.applicationId,
          domain.certificateExpiresAt ? "renew_certificate" : "configure_proxy",
          JSON.stringify({
            domainId: domain.domainId,
            hostname: domain.hostname,
            rootDomain: domain.rootDomain,
            routes,
          }),
          input.correlationId.slice(0, 64),
        ],
      );
    }
    await connection.execute(
      `INSERT INTO audit_events (team_id,user_id,product_key,action,resource_type,resource_id,metadata)
       VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),'panel','domain.provisioning_retried','domain',?,?)`,
      [
        input.teamId,
        input.userId,
        domain.domainId,
        JSON.stringify({
          hostname: domain.hostname,
          dnsProvisioned: Boolean(dns),
          commandId,
        }),
      ],
    );
    await connection.commit();
    if (commandId)
      logEvent("info", "agent.command.queued", {
        ...fields,
        commandId,
        commandType: domain.certificateExpiresAt ? "renew_certificate" : "configure_proxy",
      });
    return {
      domainId: domain.domainId,
      dnsProvisioned: Boolean(dns),
      certificateQueued: Boolean(commandId),
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

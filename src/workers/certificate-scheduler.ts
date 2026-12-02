import { randomUUID } from "node:crypto";
import type { RowDataPacket } from "mysql2";
import type { Pool, PoolConnection } from "mysql2/promise";
import { recordDomainCertificateFailure } from "../products/panel/modules/domains/certificate-state.js";
import { REAUTHORIZATION_MESSAGE } from "../shared/modules/integrations/cloudflare-errors.js";
import { errorMessage, logEvent } from "../shared/observability/log.js";

/**
 * Certificate scheduler. Selection rules (all must hold):
 *
 * - the application is not deleted and the domain's DNS record was provisioned
 *   (`domains.status='active'`). Domains in `pending`/`error` never got their
 *   CNAME, so an origin certificate cannot be used yet; they are retried by
 *   saving the application or POST /domains/:id/retry-provisioning.
 * - proxy_status is configuring, active or error;
 * - the certificate is missing or expires within CERTIFICATE_RENEWAL_DAYS;
 * - the per-domain backoff (`certificate_retry_at`) has passed;
 * - no configure_proxy/renew_certificate command for the domain is queued or
 *   leased (indexed through node_commands.domain_ref).
 *
 * Before queuing, `planCertificateWork` checks that the work can actually be
 * delivered: Cloudflare connected and authorized for the zone, the node agent
 * online in hosting-node mode, and at least one public route. Anything else is
 * recorded on the domain (with backoff) or skipped, and the domain is never
 * moved to `configuring` for work that cannot run.
 */

export const AGENT_ONLINE_WINDOW_MS = 5 * 60 * 1000;

export type ProxyRoute = { prefix: string; port: number; processName: string };

export type CertificateCandidate = {
  applicationId: string;
  domainId: string;
  nodeId: string;
  teamId: string;
  hostname: string;
  rootDomain: string;
  proxyStatus: "pending" | "configuring" | "active" | "error";
  certificateExpiresAt: Date | null;
  nodeAgentMode: string | null;
  nodeLastHeartbeatAt: Date | null;
  integrationAuthStatus: "connected" | "reauthorization_required" | null;
  routes: ProxyRoute[];
};

export type CertificatePlan =
  | {
      action: "queue";
      commandType: "configure_proxy" | "renew_certificate";
      markConfiguring: boolean;
    }
  | {
      action: "skip";
      reason:
        | "agent_offline"
        | "no_public_routes"
        | "cloudflare_zone_not_connected"
        | "cloudflare_reauthorization_required";
      failure: null | {
        code: string;
        message: string;
        reauthorizationRequired: boolean;
      };
    };

export function planCertificateWork(
  candidate: CertificateCandidate,
  now: number,
): CertificatePlan {
  if (candidate.integrationAuthStatus === null)
    return {
      action: "skip",
      reason: "cloudflare_zone_not_connected",
      failure: {
        code: "cloudflare_zone_not_connected",
        message: `The Cloudflare zone ${candidate.rootDomain} is not connected to this workspace.`,
        reauthorizationRequired: false,
      },
    };
  if (candidate.integrationAuthStatus === "reauthorization_required")
    return {
      action: "skip",
      reason: "cloudflare_reauthorization_required",
      failure: {
        code: "cloudflare_reauthorization_required",
        message: REAUTHORIZATION_MESSAGE,
        reauthorizationRequired: true,
      },
    };
  if (
    candidate.nodeAgentMode !== "hosting-node" ||
    !candidate.nodeLastHeartbeatAt ||
    candidate.nodeLastHeartbeatAt.getTime() < now - AGENT_ONLINE_WINDOW_MS
  )
    // Transient: leave the domain untouched and look again next run.
    return { action: "skip", reason: "agent_offline", failure: null };
  if (!candidate.routes.length)
    // A certificate without a proxy route cannot be installed by the agent.
    return { action: "skip", reason: "no_public_routes", failure: null };
  return {
    action: "queue",
    commandType: candidate.certificateExpiresAt
      ? "renew_certificate"
      : "configure_proxy",
    // Renewing a working certificate must not make a live site look broken.
    markConfiguring: candidate.proxyStatus !== "active",
  };
}

/** Public, enabled routes served on a domain (same rules as provisioning). */
export async function domainProxyRoutes(
  connection: Pick<PoolConnection, "query">,
  applicationId: string,
  processDomainId: string,
): Promise<ProxyRoute[]> {
  const [processes] = await connection.query<
    (RowDataPacket & {
      processName: string;
      internalPort: number;
      routes: string | string[];
    })[]
  >(
    `SELECT name AS processName,internal_port AS internalPort,routes
     FROM application_processes
     WHERE application_id=UUID_TO_BIN(?) AND domain_id=UUID_TO_BIN(?)
       AND enabled=TRUE AND is_public=TRUE AND internal_port IS NOT NULL
     ORDER BY start_order,created_at`,
    [applicationId, processDomainId],
  );
  return processes.flatMap((process) => {
    let prefixes: string[] = [];
    try {
      prefixes = Array.isArray(process.routes)
        ? process.routes
        : (JSON.parse(process.routes) as string[]);
    } catch {
      prefixes = [];
    }
    return prefixes.map((prefix) => ({
      prefix,
      port: Number(process.internalPort),
      processName: process.processName,
    }));
  });
}

type CandidateRow = RowDataPacket & {
  applicationId: string;
  domainId: string;
  nodeId: string;
  teamId: string;
  hostname: string;
  rootDomain: string;
  routingMode: "shared" | "dedicated";
  primaryDomainId: string | null;
  proxyStatus: CertificateCandidate["proxyStatus"];
  certificateExpiresAt: Date | null;
  nodeAgentMode: string | null;
  nodeLastHeartbeatAt: Date | null;
  integrationAuthStatus: CertificateCandidate["integrationAuthStatus"];
};

export type SchedulerOptions = {
  renewalDays: number;
  batchSize: number;
  dryRun?: boolean;
  now?: () => number;
};

export type SchedulerSummary = {
  correlationId: string;
  dryRun: boolean;
  considered: number;
  queued: Array<{ domainId: string; hostname: string; commandType: string }>;
  skipped: Array<{ domainId: string; hostname: string; reason: string }>;
};

export async function queueCertificateWork(
  pool: Pool,
  options: SchedulerOptions,
): Promise<SchedulerSummary> {
  const now = options.now?.() ?? Date.now();
  const correlationId = randomUUID();
  const cutoff = new Date(now + options.renewalDays * 24 * 60 * 60 * 1000);
  const summary: SchedulerSummary = {
    correlationId,
    dryRun: Boolean(options.dryRun),
    considered: 0,
    queued: [],
    skipped: [],
  };
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query<CandidateRow[]>(
      `SELECT BIN_TO_UUID(a.id) AS applicationId,BIN_TO_UUID(d.id) AS domainId,
              BIN_TO_UUID(a.node_id) AS nodeId,BIN_TO_UUID(a.team_id) AS teamId,
              d.hostname,d.root_domain AS rootDomain,ad.routing_mode AS routingMode,
              BIN_TO_UUID(a.domain_id) AS primaryDomainId,d.proxy_status AS proxyStatus,
              d.certificate_expires_at AS certificateExpiresAt,
              n.agent_mode AS nodeAgentMode,n.last_heartbeat_at AS nodeLastHeartbeatAt,
              (SELECT i.auth_status FROM integration_resources r
                 JOIN integrations i ON i.id=r.integration_id
               WHERE i.team_id=a.team_id AND i.provider='cloudflare' AND i.disconnected_at IS NULL
                 AND r.resource_type='zone' AND r.display_name=d.root_domain AND r.enabled=TRUE
               ORDER BY i.auth_status='connected' DESC LIMIT 1) AS integrationAuthStatus
       FROM domains d JOIN application_domains ad ON ad.domain_id=d.id
       JOIN applications a ON a.id=ad.application_id
       JOIN nodes n ON n.id=a.node_id
       WHERE a.deleted_at IS NULL AND d.status='active'
         AND d.proxy_status IN ('configuring','active','error')
         AND (d.certificate_expires_at IS NULL OR d.certificate_expires_at<=?)
         AND (d.certificate_retry_at IS NULL OR d.certificate_retry_at<=?)
         AND NOT EXISTS (
           SELECT 1 FROM node_commands c
           WHERE c.domain_ref=BIN_TO_UUID(d.id)
             AND c.status IN ('queued','leased')
             AND c.command_type IN ('configure_proxy','renew_certificate')
         )
       ORDER BY COALESCE(d.certificate_expires_at,'1970-01-01'),d.hostname
       LIMIT ? FOR UPDATE OF d SKIP LOCKED`,
      [cutoff, new Date(now), options.batchSize],
    );

    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.domainId)) continue;
      seen.add(row.domainId);
      summary.considered += 1;
      const processDomainId =
        row.routingMode === "shared" && row.primaryDomainId
          ? row.primaryDomainId
          : row.domainId;
      const routes = await domainProxyRoutes(
        connection,
        row.applicationId,
        processDomainId,
      );
      const candidate: CertificateCandidate = { ...row, routes };
      const plan = planCertificateWork(candidate, now);
      const fields = {
        domainId: row.domainId,
        hostname: row.hostname,
        nodeId: row.nodeId,
        teamId: row.teamId,
        applicationId: row.applicationId,
        correlationId,
      };

      if (plan.action === "skip") {
        summary.skipped.push({
          domainId: row.domainId,
          hostname: row.hostname,
          reason: plan.reason,
        });
        logEvent(plan.failure ? "warn" : "info", "certificate.skipped", {
          ...fields,
          errorType: plan.reason,
          dryRun: summary.dryRun,
        });
        if (plan.failure && !options.dryRun)
          await recordDomainCertificateFailure(connection, {
            domainId: row.domainId,
            code: plan.failure.code,
            message: plan.failure.message,
            reauthorizationRequired: plan.failure.reauthorizationRequired,
            nodeId: row.nodeId,
            correlationId,
          });
        continue;
      }

      summary.queued.push({
        domainId: row.domainId,
        hostname: row.hostname,
        commandType: plan.commandType,
      });
      logEvent("info", "certificate.scheduled", {
        ...fields,
        commandType: plan.commandType,
        previousExpiration: row.certificateExpiresAt?.toISOString() ?? null,
        dryRun: summary.dryRun,
      });
      if (options.dryRun) continue;

      const commandId = randomUUID();
      await connection.execute(
        `INSERT INTO node_commands (id,node_id,application_id,command_type,payload,correlation_id)
         VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),?,?,?)`,
        [
          commandId,
          row.nodeId,
          row.applicationId,
          plan.commandType,
          JSON.stringify({
            domainId: row.domainId,
            hostname: row.hostname,
            rootDomain: row.rootDomain,
            routes,
          }),
          correlationId,
        ],
      );
      if (plan.markConfiguring)
        await connection.execute(
          "UPDATE domains SET proxy_status='configuring' WHERE id=UUID_TO_BIN(?)",
          [row.domainId],
        );
      await connection.execute(
        `INSERT INTO audit_events (team_id,product_key,action,resource_type,resource_id,metadata)
         VALUES (UUID_TO_BIN(?),'panel','certificate.queued','domain',?,?)`,
        [
          row.teamId,
          row.domainId,
          JSON.stringify({
            hostname: row.hostname,
            commandType: plan.commandType,
            commandId,
            correlationId,
            previousExpiration: row.certificateExpiresAt?.toISOString() ?? null,
          }),
        ],
      );
      logEvent("info", "agent.command.queued", {
        ...fields,
        commandId,
        commandType: plan.commandType,
      });
    }
    if (options.dryRun) await connection.rollback();
    else await connection.commit();
  } catch (error) {
    await connection.rollback();
    logEvent("error", "certificate.scheduler_failed", {
      correlationId,
      errorType: "scheduler",
      message: errorMessage(error),
    });
    throw error;
  } finally {
    connection.release();
  }
  logEvent("info", "certificate.scheduler_run", {
    correlationId,
    dryRun: summary.dryRun,
    considered: summary.considered,
    queued: summary.queued.length,
    skipped: summary.skipped.length,
  });
  return summary;
}

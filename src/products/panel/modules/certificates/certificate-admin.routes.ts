import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import type { RowDataPacket } from "mysql2/promise";
import { env } from "../../../../core/config/env.js";
import { database } from "../../../../core/database/mysql.js";
import type { SessionUser } from "../../../../shared/modules/auth/auth.types.js";
import { teamFrom } from "../../../../shared/modules/teams/team.context.js";
import { errorMessage, logEvent } from "../../../../shared/observability/log.js";
import {
  queueCertificateWork,
  type SchedulerSummary,
} from "../../../../workers/certificate-scheduler.js";

function userFrom(request: FastifyRequest) {
  return (request as FastifyRequest & { sessionUser: SessionUser }).sessionUser;
}

type CertificateRow = RowDataPacket & {
  domainId: string;
  hostname: string;
  status: string;
  proxyStatus: string;
  certificateExpiresAt: Date | null;
  certificateRenewedAt: Date | null;
  certificateErrorCode: string | null;
  certificateRetryAt: Date | null;
  lastError: string | null;
};

export type CertificateAdminDependencies = {
  runScheduler: (dryRun: boolean) => Promise<SchedulerSummary>;
  listDomains: () => Promise<CertificateRow[]>;
  recordRun: (input: {
    teamId: string;
    userId: string;
    summary: SchedulerSummary;
  }) => Promise<void>;
};

export const defaultCertificateAdminDependencies: CertificateAdminDependencies = {
  runScheduler: (dryRun) =>
    queueCertificateWork(database(), {
      renewalDays: env.CERTIFICATE_RENEWAL_DAYS,
      batchSize: env.CERTIFICATE_SCHEDULER_BATCH_SIZE,
      dryRun,
    }),
  listDomains: async () => {
    const [rows] = await database().query<CertificateRow[]>(
      `SELECT BIN_TO_UUID(id) AS domainId,hostname,status,proxy_status AS proxyStatus,
              certificate_expires_at AS certificateExpiresAt,
              certificate_renewed_at AS certificateRenewedAt,
              certificate_error_code AS certificateErrorCode,
              certificate_retry_at AS certificateRetryAt,
              LEFT(last_error,500) AS lastError
       FROM domains
       ORDER BY certificate_expires_at IS NULL DESC, certificate_expires_at ASC, hostname
       LIMIT 500`,
    );
    return rows;
  },
  recordRun: async ({ teamId, userId, summary }) => {
    await database().execute(
      `INSERT INTO audit_events (team_id,user_id,product_key,action,resource_type,resource_id,metadata)
       VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),'panel','certificate.scheduler_run','certificate_scheduler',?,?)`,
      [
        teamId,
        userId,
        summary.correlationId,
        JSON.stringify({
          queued: summary.queued.map((item) => item.hostname),
          skipped: summary.skipped.length,
        }),
      ],
    );
  },
};

// One manual run at a time per API process. The scheduler itself is safe to run
// concurrently with the worker (row locks + per-domain dedupe), this only stops
// double clicks from doing redundant work.
let manualRunInFlight = false;

/**
 * Platform-admin endpoints for the certificate scheduler:
 *   GET  /certificates/scheduler      dry-run preview + certificate overview
 *   POST /certificates/scheduler/run  run one scheduler pass now
 * A manual run uses exactly the same selection, backoff, dedupe and batch size
 * as `lh-certificate-worker`, so it never starts a mass renewal.
 */
export function certificateAdminRoutes(
  deps: CertificateAdminDependencies = defaultCertificateAdminDependencies,
): FastifyPluginAsync {
  return async (app) => {
    app.get("/certificates/scheduler", async (request, reply) => {
      if (!userFrom(request).isPlatformAdmin)
        return reply.status(403).send({ error: "platform_admin_required" });
      reply.header("Cache-Control", "no-store");
      const [preview, rows] = await Promise.all([
        deps.runScheduler(true),
        deps.listDomains(),
      ]);
      return {
        data: {
          renewalDays: env.CERTIFICATE_RENEWAL_DAYS,
          batchSize: env.CERTIFICATE_SCHEDULER_BATCH_SIZE,
          intervalMinutes: env.CERTIFICATE_SCHEDULER_INTERVAL_MINUTES,
          preview,
          domains: rows,
        },
      };
    });

    app.post("/certificates/scheduler/run", async (request, reply) => {
      const user = userFrom(request);
      if (!user.isPlatformAdmin)
        return reply.status(403).send({ error: "platform_admin_required" });
      if (manualRunInFlight)
        return reply.status(409).send({ error: "certificate_scheduler_running" });
      manualRunInFlight = true;
      try {
        const summary = await deps.runScheduler(false);
        logEvent("info", "certificate.scheduler_manual_run", {
          correlationId: summary.correlationId,
          userId: user.id,
          queued: summary.queued.length,
          skipped: summary.skipped.length,
        });
        try {
          await deps.recordRun({
            teamId: teamFrom(request).id,
            userId: user.id,
            summary,
          });
        } catch (error) {
          // The run already happened; a missing audit row must not hide that.
          logEvent("warn", "certificate.scheduler_manual_run_audit_failed", {
            correlationId: summary.correlationId,
            error: errorMessage(error),
          });
        }
        return reply.status(202).send({ data: summary });
      } finally {
        manualRunInFlight = false;
      }
    });
  };
}

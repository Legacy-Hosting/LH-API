import { randomUUID } from "node:crypto";
import type { ResultSetHeader, RowDataPacket } from "mysql2";
import type { PoolConnection } from "mysql2/promise";
import { logEvent } from "../../../../shared/observability/log.js";

/**
 * Single place that writes certificate state on a domain. Certificate metadata
 * (expiry, renewed_at) is only written after the agent reported a successful
 * certificate operation; failures only touch error/backoff fields.
 * Callers pass the connection of their open transaction.
 */

type Executor = PoolConnection;

export const CERTIFICATE_REAUTHORIZATION_RETRY_SECONDS = 24 * 60 * 60;

/** 15 min, 30 min, 1 h … capped at 24 h. */
export function certificateRetryDelaySeconds(previousFailures: number) {
  const exponent = Math.max(0, Math.min(previousFailures, 7));
  return Math.min(15 * 60 * 2 ** exponent, 24 * 60 * 60);
}

export type DomainCertificateFailure = {
  domainId: string;
  code: string;
  message: string;
  reauthorizationRequired?: boolean;
  correlationId?: string | null;
  commandId?: string | null;
  nodeId?: string | null;
};

type DomainRow = RowDataPacket & {
  teamId: string;
  hostname: string;
  failures: number;
  certificateValid: number;
};

export async function recordDomainCertificateFailure(
  executor: Executor,
  failure: DomainCertificateFailure,
) {
  const [rows] = await executor.query<DomainRow[]>(
    `SELECT BIN_TO_UUID(team_id) AS teamId,hostname,certificate_failure_count AS failures,
            certificate_expires_at IS NOT NULL AND certificate_expires_at>CURRENT_TIMESTAMP(3) AS certificateValid
     FROM domains WHERE id=UUID_TO_BIN(?) LIMIT 1`,
    [failure.domainId],
  );
  const domain = rows[0];
  if (!domain) return;
  const retrySeconds = failure.reauthorizationRequired
    ? CERTIFICATE_REAUTHORIZATION_RETRY_SECONDS
    : certificateRetryDelaySeconds(Number(domain.failures));
  // A renewal failure while the current certificate is still valid keeps the
  // origin serving: proxy stays `active`, but the error is visible.
  await executor.execute<ResultSetHeader>(
    `UPDATE domains SET
       proxy_status=IF(?,proxy_status,'error'),
       last_error=?,certificate_error_code=?,
       certificate_retry_at=CURRENT_TIMESTAMP(3)+INTERVAL ? SECOND,
       certificate_failure_count=LEAST(certificate_failure_count+1,65535)
     WHERE id=UUID_TO_BIN(?)`,
    [
      Boolean(domain.certificateValid),
      failure.message.slice(0, 4_000),
      failure.code.slice(0, 80),
      retrySeconds,
      failure.domainId,
    ],
  );
  // Notify once per failure streak; reauthorization has its own integration
  // notification so it is not repeated for every domain.
  if (Number(domain.failures) === 0 && !failure.reauthorizationRequired) {
    await executor.execute(
      `INSERT INTO notifications
       (id,team_id,notification_type,severity,title,message,resource_type,resource_id)
       VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),'certificate_failed','error',?,?,'domain',?)`,
      [
        randomUUID(),
        domain.teamId,
        `Certificate operation failed for ${domain.hostname}`.slice(0, 191),
        `${failure.message.slice(0, 500)} Legacy Hosting retries automatically.`,
        failure.domainId,
      ],
    );
  }
  logEvent("warn", "certificate.renewal_failed", {
    domainId: failure.domainId,
    hostname: domain.hostname,
    teamId: domain.teamId,
    commandId: failure.commandId ?? null,
    nodeId: failure.nodeId ?? null,
    correlationId: failure.correlationId ?? failure.commandId ?? null,
    errorType: failure.code,
    retryInSeconds: retrySeconds,
    failures: Number(domain.failures) + 1,
  });
}

export async function recordDomainCertificateSuccess(
  executor: Executor,
  input: {
    domainId: string;
    certificateExpiresAt: Date | null;
    renewalWindowDays: number;
  },
) {
  if (!input.certificateExpiresAt) {
    // Proxy configured, but no certificate metadata was reported: never invent
    // certificate data. The scheduler will verify it again on its next run.
    await executor.execute(
      `UPDATE domains SET proxy_status='active',last_error=NULL,certificate_error_code=NULL,
         certificate_failure_count=0,certificate_retry_at=NULL WHERE id=UUID_TO_BIN(?)`,
      [input.domainId],
    );
    return { renewed: false, deferred: false };
  }
  const [rows] = await executor.query<
    (RowDataPacket & { previous: Date | null })[]
  >(
    "SELECT certificate_expires_at AS previous FROM domains WHERE id=UUID_TO_BIN(?) LIMIT 1",
    [input.domainId],
  );
  const previous = rows[0]?.previous ?? null;
  const renewed =
    !previous ||
    Math.abs(previous.getTime() - input.certificateExpiresAt.getTime()) > 1_000;
  // certbot --keep-until-expiring may keep a certificate that is still inside
  // our renewal window (its own threshold is smaller). Back off for a day
  // instead of re-queuing on every scheduler run.
  const deferred =
    input.certificateExpiresAt.getTime() <=
    Date.now() + input.renewalWindowDays * 24 * 60 * 60 * 1000;
  await executor.execute(
    `UPDATE domains SET proxy_status='active',
       certificate_renewed_at=IF(?,CURRENT_TIMESTAMP(3),certificate_renewed_at),
       certificate_expires_at=?,last_error=NULL,certificate_error_code=NULL,
       certificate_failure_count=0,
       certificate_retry_at=IF(?,CURRENT_TIMESTAMP(3)+INTERVAL 1 DAY,NULL)
     WHERE id=UUID_TO_BIN(?)`,
    [renewed, input.certificateExpiresAt, deferred, input.domainId],
  );
  return { renewed, deferred };
}

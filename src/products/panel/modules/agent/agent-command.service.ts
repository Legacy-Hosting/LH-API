import { linkedDatabaseEnvironment } from "../databases/database.service.js";
import {
  randomToken,
  tokenHash,
} from "../../../../shared/modules/auth/auth.crypto.js";
import { database } from "../../../../core/database/mysql.js";
import { decryptSecret } from "../../../../shared/security/secrets.js";
import { createGitHubInstallationToken } from "../../../../shared/modules/integrations/github-app.js";
import {
  cloudflareAccessForZone,
  removeCloudflareRecord,
} from "../../../../shared/modules/integrations/cloudflare-api.js";
import { env } from "../../../../core/config/env.js";
import { errorMessage, logEvent } from "../../../../shared/observability/log.js";
import {
  recordDomainCertificateFailure,
  recordDomainCertificateSuccess,
} from "../domains/certificate-state.js";
import {
  classifyCertificateFailureOutput,
  classifyPreparationError,
  CommandPreparationError,
  DELIVERY_LEASE_SECONDS,
  leaseExpiryDecision,
  MAX_DELIVERY_ATTEMPTS,
  PREPARATION_LEASE_SECONDS,
  preparationFailureDecision,
  PROGRESS_LEASE_EXTENSION_SECONDS,
  type PreparationFailure,
} from "./command-lifecycle.js";
import { randomUUID } from "node:crypto";
import type { RowDataPacket, ResultSetHeader } from "mysql2";
import type { Pool, PoolConnection } from "mysql2/promise";

type CommandType =
  | "deploy"
  | "start"
  | "stop"
  | "restart"
  | "delete"
  | "configure_proxy"
  | "renew_certificate"
  | "logs"
  | "write_persistent_file";

const CERTIFICATE_COMMANDS: ReadonlySet<string> = new Set([
  "configure_proxy",
  "renew_certificate",
]);
const LIFECYCLE_COMMANDS: ReadonlySet<string> = new Set([
  "deploy",
  "start",
  "stop",
  "restart",
  "delete",
]);

type CommandRow = RowDataPacket & {
  id: string;
  commandType: CommandType;
  payload: string | Record<string, unknown>;
  attempts: number;
  preparationAttempts: number;
  correlationId: string | null;
  deploymentId: string | null;
  applicationId: string | null;
  applicationName: string | null;
  teamId: string | null;
  storagePath: string | null;
  processName: string | null;
  internalPort: number | null;
  repository: string | null;
  branch: string | null;
  runtime: string | Record<string, unknown> | null;
  domainId: string | null;
  hostname: string | null;
  rootDomain: string | null;
};

type ProcessRow = RowDataPacket & {
  id: string;
  name: string;
  processName: string;
  type: "web" | "api" | "bot" | "worker" | "custom";
  workingDirectory: string;
  executable: string;
  arguments: string | string[];
  internalPort: number | null;
  primary: number;
  public: number;
  routes: string | string[];
  enabled: number;
  startOrder: number;
  instances: number;
  restartDelayMs: number;
  inheritEnvironment: number;
  healthPath: string | null;
  hostVariable: string | null;
  portVariable: string | null;
  hostname: string | null;
  rootDomain: string | null;
};

export type CommandDependencies = {
  database: () => Pool;
  cloudflareAccessForZone: (
    teamId: string,
    rootDomain: string,
    context?: { correlationId?: string },
  ) => Promise<{ integrationId: string; zoneId: string; accessToken: string }>;
  createGitHubInstallationToken: (
    installationId: number,
    repositoryIds: number[],
  ) => Promise<{ token: string; expires_at: string }>;
  acmeEmail: () => string | undefined;
};

export const defaultCommandDependencies: CommandDependencies = {
  database,
  cloudflareAccessForZone,
  createGitHubInstallationToken,
  acmeEmail: () => env.ACME_EMAIL,
};

function json<T>(value: string | T | null): T | null {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

function previousApplicationStatus(payload: Record<string, unknown>) {
  const status = payload.previousApplicationStatus;
  return typeof status === "string" &&
    ["pending", "running", "stopped", "failed"].includes(status)
    ? status
    : "failed";
}

function commandLogFields(nodeId: string, command: CommandRow) {
  return {
    commandId: command.id,
    commandType: command.commandType,
    nodeId,
    teamId: command.teamId,
    applicationId: command.applicationId,
    domainId: command.domainId,
    hostname: command.hostname,
    correlationId: command.correlationId ?? command.id,
  };
}

/**
 * A node agent runs several commands at once. Claims for one node are
 * serialized with a named lock so the "one active command per application"
 * and "one certificate command per node" checks below always see the leases
 * committed by the previous claim (SKIP LOCKED alone would let two concurrent
 * claims lease two commands of the same application).
 */
const NODE_CLAIM_LOCK_WAIT_SECONDS = 10;

function nodeClaimLockName(nodeId: string) {
  return `lh:node-claim:${nodeId}`;
}

async function inNodeClaimTransaction<T>(
  pool: Pool,
  nodeId: string,
  action: (connection: PoolConnection) => Promise<T>,
): Promise<T | null> {
  const name = nodeClaimLockName(nodeId);
  const connection = await pool.getConnection();
  let healthy = true;
  try {
    const [[lock]] = await connection.query<
      (RowDataPacket & { acquired: number | null })[]
    >("SELECT GET_LOCK(?, ?) AS acquired", [name, NODE_CLAIM_LOCK_WAIT_SECONDS]);
    if (Number(lock?.acquired) !== 1) return null;
    try {
      await connection.beginTransaction();
      try {
        const result = await action(connection);
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback();
        throw error;
      }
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
}

async function inTransaction<T>(
  pool: Pool,
  action: (connection: PoolConnection) => Promise<T>,
) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await action(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function appendAgentCommandOutput(
  nodeId: string,
  input: { commandId: string; leaseToken: string; chunk: string },
  dependencies: CommandDependencies = defaultCommandDependencies,
) {
  // Progress keeps a delivered lease alive, but never shortens it.
  const [updated] = await dependencies.database().execute<ResultSetHeader>(
    `UPDATE node_commands SET output=RIGHT(CONCAT(COALESCE(output,''),?),200000),
       lease_expires_at=GREATEST(lease_expires_at,CURRENT_TIMESTAMP(3)+INTERVAL ? SECOND)
     WHERE id=UUID_TO_BIN(?) AND node_id=UUID_TO_BIN(?) AND status='leased'
       AND lease_token_hash=? AND lease_expires_at>CURRENT_TIMESTAMP(3)`,
    [
      input.chunk,
      PROGRESS_LEASE_EXTENSION_SECONDS,
      input.commandId,
      nodeId,
      tokenHash(input.leaseToken),
    ],
  );
  if (updated.affectedRows !== 1)
    throw new Error("invalid_or_expired_command_lease");
  const [commands] = await dependencies.database().query<
    (RowDataPacket & { cancelRequested: number })[]
  >(
    `SELECT cancel_requested_at IS NOT NULL AS cancelRequested FROM node_commands
     WHERE id=UUID_TO_BIN(?) AND node_id=UUID_TO_BIN(?) LIMIT 1`,
    [input.commandId, nodeId],
  );
  return { cancelRequested: Boolean(commands[0]?.cancelRequested) };
}

/**
 * Marks a command failed after it left the agent's hands (preparation failure
 * or exhausted lease) and applies the same side effects a failed agent result
 * would: deployment, application and domain state plus a notification.
 */
async function finalizeCommandFailure(
  connection: PoolConnection,
  nodeId: string,
  command: {
    id: string;
    commandType: string;
    deploymentId: string | null;
    applicationId: string | null;
    applicationName: string | null;
    teamId: string | null;
    domainId: string | null;
    correlationId: string | null;
  },
  failure: { code: string; message: string; reauthorizationRequired: boolean },
) {
  if (command.deploymentId) {
    await connection.execute(
      `UPDATE deployments SET status='failed',finished_at=CURRENT_TIMESTAMP(3)
       WHERE id=UUID_TO_BIN(?) AND status IN ('queued','building','deploying')`,
      [command.deploymentId],
    );
    if (command.teamId && command.applicationName)
      await connection.execute(
        `INSERT INTO notifications
         (id,team_id,notification_type,severity,title,message,resource_type,resource_id)
         VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),'deployment_failed','error',?,?,'deployment',?)`,
        [
          randomUUID(),
          command.teamId,
          `${command.applicationName} deployment failed`.slice(0, 191),
          failure.message.slice(0, 1_000),
          command.deploymentId,
        ],
      );
  }
  if (command.applicationId && LIFECYCLE_COMMANDS.has(command.commandType)) {
    await connection.execute(
      "UPDATE applications SET status='failed' WHERE id=UUID_TO_BIN(?) AND deleted_at IS NULL",
      [command.applicationId],
    );
  }
  if (command.domainId && CERTIFICATE_COMMANDS.has(command.commandType)) {
    await recordDomainCertificateFailure(connection, {
      domainId: command.domainId,
      code: failure.code,
      message: failure.message,
      reauthorizationRequired: failure.reauthorizationRequired,
      commandId: command.id,
      nodeId,
      correlationId: command.correlationId,
    });
  }
}

type ExpiredLeaseRow = RowDataPacket & {
  id: string;
  commandType: string;
  delivered: number;
  attempts: number;
  preparationAttempts: number;
  deploymentId: string | null;
  applicationId: string | null;
  applicationName: string | null;
  teamId: string | null;
  domainId: string | null;
  correlationId: string | null;
};

/** Returns expired leases of this node to the queue or fails them. */
export async function recoverExpiredLeases(
  nodeId: string,
  dependencies: CommandDependencies = defaultCommandDependencies,
) {
  await inTransaction(dependencies.database(), async (connection) => {
    // Cancellation requested and the agent never reported back: finish it.
    await connection.execute(
      `INSERT INTO notifications
       (id,team_id,notification_type,severity,title,message,resource_type,resource_id)
       SELECT UUID_TO_BIN(UUID()),a.team_id,'deployment_cancelled','info',
              CONCAT(a.name,' deployment cancelled'),
              'The deployment cancellation completed after its node lease expired.',
              'deployment',BIN_TO_UUID(c.deployment_id)
       FROM node_commands c JOIN applications a ON a.id=c.application_id
       WHERE c.node_id=UUID_TO_BIN(?) AND c.status='leased'
         AND c.lease_expires_at<CURRENT_TIMESTAMP(3) AND c.cancel_requested_at IS NOT NULL
         AND c.deployment_id IS NOT NULL`,
      [nodeId],
    );
    await connection.execute(
      `UPDATE applications a JOIN node_commands c ON c.application_id=a.id
       SET a.status=CASE JSON_UNQUOTE(JSON_EXTRACT(c.payload,'$.previousApplicationStatus'))
         WHEN 'pending' THEN 'pending' WHEN 'running' THEN 'running'
         WHEN 'stopped' THEN 'stopped' WHEN 'failed' THEN 'failed' ELSE 'failed' END
       WHERE c.node_id=UUID_TO_BIN(?) AND c.status='leased'
         AND c.lease_expires_at<CURRENT_TIMESTAMP(3) AND c.cancel_requested_at IS NOT NULL`,
      [nodeId],
    );
    await connection.execute(
      `UPDATE deployments d JOIN node_commands c ON c.deployment_id=d.id
       SET d.status='cancelled',d.finished_at=CURRENT_TIMESTAMP(3)
       WHERE c.node_id=UUID_TO_BIN(?) AND c.status='leased'
         AND c.lease_expires_at<CURRENT_TIMESTAMP(3) AND c.cancel_requested_at IS NOT NULL`,
      [nodeId],
    );
    await connection.execute(
      `UPDATE node_commands SET status='cancelled',lease_token_hash=NULL,lease_expires_at=NULL,
         finished_at=CURRENT_TIMESTAMP(3),output=CONCAT(COALESCE(output,''),'\nCancellation completed after lease expiry')
       WHERE node_id=UUID_TO_BIN(?) AND status='leased' AND lease_expires_at<CURRENT_TIMESTAMP(3)
         AND cancel_requested_at IS NOT NULL`,
      [nodeId],
    );

    const [expired] = await connection.query<ExpiredLeaseRow[]>(
      `SELECT BIN_TO_UUID(c.id) AS id,c.command_type AS commandType,
              c.delivered_at IS NOT NULL AS delivered,c.attempts,
              c.preparation_attempts AS preparationAttempts,
              BIN_TO_UUID(c.deployment_id) AS deploymentId,
              BIN_TO_UUID(c.application_id) AS applicationId,a.name AS applicationName,
              BIN_TO_UUID(a.team_id) AS teamId,c.domain_ref AS domainId,
              c.correlation_id AS correlationId
       FROM node_commands c LEFT JOIN applications a ON a.id=c.application_id
       WHERE c.node_id=UUID_TO_BIN(?) AND c.status='leased'
         AND c.lease_expires_at<CURRENT_TIMESTAMP(3) AND c.cancel_requested_at IS NULL
       ORDER BY c.created_at LIMIT 50 FOR UPDATE OF c SKIP LOCKED`,
      [nodeId],
    );
    for (const lease of expired) {
      const decision = leaseExpiryDecision({
        delivered: Boolean(lease.delivered),
        attempts: Number(lease.attempts),
        preparationAttempts: Number(lease.preparationAttempts),
      });
      const fields = {
        commandId: lease.id,
        commandType: lease.commandType,
        nodeId,
        teamId: lease.teamId,
        domainId: lease.domainId,
        correlationId: lease.correlationId ?? lease.id,
      };
      if (decision.status === "queued") {
        await connection.execute(
          `UPDATE node_commands SET status='queued',lease_token_hash=NULL,lease_expires_at=NULL,
             delivered_at=NULL,available_at=CURRENT_TIMESTAMP(3)+INTERVAL ? SECOND,
             preparation_attempts=IF(?,preparation_attempts,LEAST(preparation_attempts+1,255)),
             last_error_code=?,
             output=RIGHT(CONCAT(COALESCE(output,''),?),200000)
           WHERE id=UUID_TO_BIN(?) AND status='leased'`,
          [
            decision.retryInSeconds,
            Boolean(lease.delivered),
            decision.reason,
            `\n[Legacy Hosting] Lease expired (${decision.reason}); retrying in ${decision.retryInSeconds}s`,
            lease.id,
          ],
        );
        logEvent("warn", "agent.command.retry_scheduled", {
          ...fields,
          errorType: decision.reason,
          retryInSeconds: decision.retryInSeconds,
          attempts: Number(lease.attempts),
        });
      } else {
        await connection.execute(
          `UPDATE node_commands SET status='failed',lease_token_hash=NULL,lease_expires_at=NULL,
             finished_at=CURRENT_TIMESTAMP(3),last_error_code='lease_expired',
             output=RIGHT(CONCAT(COALESCE(output,''),?),200000)
           WHERE id=UUID_TO_BIN(?) AND status='leased'`,
          [`\n${decision.reason}`, lease.id],
        );
        await finalizeCommandFailure(connection, nodeId, lease, {
          code: "lease_expired",
          message: `${decision.reason}. The node agent did not report a result.`,
          reauthorizationRequired: false,
        });
        logEvent("error", "agent.command.permanently_failed", {
          ...fields,
          errorType: "lease_expired",
          attempts: Number(lease.attempts),
        });
      }
    }
  });
}

/**
 * Commands that never conflict with other work on the same application
 * (read-only log snapshots) run beside it instead of waiting.
 */
const PARALLEL_COMMAND_TYPES = ["logs"] as const;
/**
 * Certificate work runs certbot and rewrites Nginx; certbot refuses to run
 * twice on one host, so a node runs one of these at a time and a burst of
 * renewals never fills every agent slot.
 */
const NODE_SERIAL_COMMAND_TYPES = ["configure_proxy", "renew_certificate"] as const;
const sqlList = (values: readonly string[]) =>
  values.map((value) => `'${value}'`).join(",");
const PARALLEL_COMMAND_SQL = sqlList(PARALLEL_COMMAND_TYPES);
const NODE_SERIAL_COMMAND_SQL = sqlList(NODE_SERIAL_COMMAND_TYPES);

/**
 * Atomically takes the next ready command for preparation. Commands run in
 * parallel on a node, but never two non-log commands for one application and
 * never two certificate commands on one node. Otherwise strictly FIFO.
 */
async function leaseNextCommand(
  nodeId: string,
  dependencies: CommandDependencies,
) {
  return inNodeClaimTransaction(dependencies.database(), nodeId, async (connection) => {
    const [rows] = await connection.query<CommandRow[]>(
      `SELECT BIN_TO_UUID(c.id) AS id,c.command_type AS commandType,c.payload,
              c.attempts,c.preparation_attempts AS preparationAttempts,
              c.correlation_id AS correlationId,BIN_TO_UUID(c.deployment_id) AS deploymentId,
              BIN_TO_UUID(c.application_id) AS applicationId,a.name AS applicationName,
              BIN_TO_UUID(a.team_id) AS teamId,
              a.storage_path AS storagePath,a.pm2_process_name AS processName,
              COALESCE(p.internal_port,a.internal_port) AS internalPort,
              a.repository_full_name AS repository,a.repository_branch AS branch,a.detected_runtime AS runtime,
              BIN_TO_UUID(d.id) AS domainId,d.hostname,d.root_domain AS rootDomain
       FROM node_commands c LEFT JOIN applications a ON a.id=c.application_id
       LEFT JOIN application_processes p
         ON p.id=UUID_TO_BIN(JSON_UNQUOTE(JSON_EXTRACT(c.payload,'$.processId')))
       LEFT JOIN domains d ON d.id=COALESCE(
         UUID_TO_BIN(JSON_UNQUOTE(JSON_EXTRACT(c.payload,'$.domainId'))),p.domain_id,a.domain_id
       )
       WHERE c.node_id=UUID_TO_BIN(?) AND c.status='queued' AND c.attempts<?
         AND (c.available_at IS NULL OR c.available_at<=CURRENT_TIMESTAMP(3))
         AND NOT (
           c.command_type='deploy' AND EXISTS (
             SELECT 1 FROM node_commands proxy
             WHERE proxy.application_id=c.application_id
               AND proxy.command_type='configure_proxy'
               AND proxy.status IN ('queued','leased')
           )
         )
         AND (
           c.command_type IN (${PARALLEL_COMMAND_SQL}) OR c.application_id IS NULL OR NOT EXISTS (
             SELECT 1 FROM node_commands busy_app
             WHERE busy_app.application_id=c.application_id AND busy_app.status='leased'
               AND busy_app.command_type NOT IN (${PARALLEL_COMMAND_SQL})
           )
         )
         AND NOT (
           c.command_type IN (${NODE_SERIAL_COMMAND_SQL}) AND EXISTS (
             SELECT 1 FROM node_commands busy_node
             WHERE busy_node.node_id=c.node_id AND busy_node.status='leased'
               AND busy_node.command_type IN (${NODE_SERIAL_COMMAND_SQL})
           )
         )
       ORDER BY c.created_at LIMIT 1 FOR UPDATE OF c SKIP LOCKED`,
      [nodeId, MAX_DELIVERY_ATTEMPTS],
    );
    const command = rows[0];
    if (!command) return null;
    const leaseToken = randomToken(32);
    // Short preparation lease: if this process dies while preparing, the
    // command returns to the queue quickly and no delivery attempt is used.
    const [leased] = await connection.execute<ResultSetHeader>(
      `UPDATE node_commands SET status='leased',lease_token_hash=?,delivered_at=NULL,
         lease_expires_at=CURRENT_TIMESTAMP(3)+INTERVAL ? SECOND
       WHERE id=UUID_TO_BIN(?) AND status='queued'`,
      [tokenHash(leaseToken), PREPARATION_LEASE_SECONDS, command.id],
    );
    if (leased.affectedRows !== 1) return null;
    return { command, leaseToken };
  });
}

/** Builds the payload the agent executes. Throws on preparation failure. */
async function prepareCommand(
  command: CommandRow,
  dependencies: CommandDependencies,
) {
  const db = dependencies.database();
  let processes: ProcessRow[] = [];
  let cleanupProcessNames: string[] = [];
  let persistentPaths: { path: string; type: "file" | "directory" }[] = [];
  let hostnames: string[] = [];
  let proxies: Array<{
    hostname: string;
    routes: Array<{ prefix: string; port: number; processName: string }>;
  }> = [];
  if (command.applicationId) {
    const [rows] = await db.query<ProcessRow[]>(
      `SELECT BIN_TO_UUID(p.id) AS id,p.name,p.pm2_process_name AS processName,
              p.process_type AS type,p.working_directory AS workingDirectory,
              p.executable,p.arguments,p.internal_port AS internalPort,
              p.is_primary AS \`primary\`,p.is_public AS \`public\`,p.routes,p.enabled,
              p.start_order AS startOrder,p.instances,p.restart_delay_ms AS restartDelayMs,
              p.inherit_environment AS inheritEnvironment,p.health_path AS healthPath,
              p.host_variable AS hostVariable,p.port_variable AS portVariable,
              d.hostname,d.root_domain AS rootDomain
       FROM application_processes p LEFT JOIN domains d ON d.id=p.domain_id
       WHERE p.application_id=UUID_TO_BIN(?) ORDER BY p.is_primary DESC,p.created_at`,
      [command.applicationId],
    );
    processes = rows;
    const [cleanupRows] = await db.query<
      (RowDataPacket & { processName: string })[]
    >(
      `SELECT pm2_process_name AS processName FROM application_process_cleanup
       WHERE application_id=UUID_TO_BIN(?) ORDER BY created_at`,
      [command.applicationId],
    );
    cleanupProcessNames = cleanupRows.map((row) => row.processName);
    const [paths] = await db.query<
      (RowDataPacket & {
        path: string;
        type: "file" | "directory";
      })[]
    >(
      `SELECT relative_path AS path,path_type AS type
       FROM application_persistent_paths WHERE application_id=UUID_TO_BIN(?)
       ORDER BY relative_path`,
      [command.applicationId],
    );
    persistentPaths = paths;
    const [domainRows] = await db.query<
      (RowDataPacket & {
        hostname: string;
        routingMode: "shared" | "dedicated";
      })[]
    >(
      `SELECT d.hostname,ad.routing_mode AS routingMode FROM application_domains ad
       JOIN domains d ON d.id=ad.domain_id
       WHERE ad.application_id=UUID_TO_BIN(?) ORDER BY ad.is_primary DESC,d.hostname`,
      [command.applicationId],
    );
    hostnames = domainRows.map((domain) => domain.hostname);
    proxies = domainRows.map((domain) => ({
      hostname: domain.hostname,
      routes: processes
        .filter(
          (process) =>
            process.public &&
            process.enabled &&
            process.internalPort &&
            (domain.routingMode === "shared"
              ? process.hostname === command.hostname
              : process.hostname === domain.hostname),
        )
        .flatMap((process) =>
          (json<string[]>(process.routes) ?? []).map((prefix) => ({
            prefix,
            port: Number(process.internalPort),
            processName: process.name,
          })),
        ),
    }));
  }

  const environment: Record<string, string> = {};
  const generatedEnvironment: Record<string, string> = {};
  const processEnvironment = new Map<string, Record<string, string>>();
  const needsEnvironment = [
    "deploy",
    "start",
    "restart",
    "write_persistent_file",
  ].includes(command.commandType);
  if (command.applicationId && needsEnvironment) {
    const [variables] = await db.query<
      (RowDataPacket & {
        processName: string;
        variableKey: string;
        encryptedValue: Buffer;
      })[]
    >(
      `SELECT process_name AS processName,variable_key AS variableKey,encrypted_value AS encryptedValue
       FROM application_environment_variables WHERE application_id=UUID_TO_BIN(?) AND environment='production'`,
      [command.applicationId],
    );
    for (const variable of variables) {
      const value = decryptSecret(variable.encryptedValue);
      if (variable.processName === "*") {
        environment[variable.variableKey] = value;
      } else {
        const scoped = processEnvironment.get(variable.processName) ?? {};
        scoped[variable.variableKey] = value;
        processEnvironment.set(variable.processName, scoped);
      }
    }
  }
  if (command.applicationId && needsEnvironment) {
    // Linked databases: generated values win over same-named custom variables.
    Object.assign(
      generatedEnvironment,
      await linkedDatabaseEnvironment(command.applicationId, db),
    );
  }
  if (needsEnvironment) {
    for (const process of processes) {
      if (!process.internalPort) continue;
      const key = process.name.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
      generatedEnvironment[`LH_PROCESS_${key}_HOST`] = "127.0.0.1";
      generatedEnvironment[`LH_PROCESS_${key}_PORT`] = String(
        process.internalPort,
      );
      if (process.hostVariable)
        generatedEnvironment[process.hostVariable] = "127.0.0.1";
      if (process.portVariable)
        generatedEnvironment[process.portVariable] = String(
          process.internalPort,
        );
    }
  }

  let github: { token: string; expiresAt: string } | null = null;
  if (
    command.commandType === "deploy" &&
    command.repository &&
    command.teamId
  ) {
    const [repositories] = await db.query<
      (RowDataPacket & { installationId: string; repositoryId: string })[]
    >(
      `SELECT i.external_account_id AS installationId,r.external_resource_id AS repositoryId
       FROM integration_resources r JOIN integrations i ON i.id=r.integration_id
       WHERE i.team_id=UUID_TO_BIN(?) AND i.provider='github' AND i.disconnected_at IS NULL
         AND r.resource_type='repository' AND r.display_name=? LIMIT 1`,
      [command.teamId, command.repository],
    );
    const repository = repositories[0];
    if (!repository)
      throw new CommandPreparationError(
        "github_repository_unavailable",
        "GitHub repository installation is unavailable",
      );
    const access = await dependencies.createGitHubInstallationToken(
      Number(repository.installationId),
      [Number(repository.repositoryId)],
    );
    github = { token: access.token, expiresAt: access.expires_at };
  }

  let tls: { cloudflareToken: string; acmeEmail: string } | null = null;
  if (CERTIFICATE_COMMANDS.has(command.commandType)) {
    if (!command.teamId || !command.rootDomain || !command.domainId)
      throw new CommandPreparationError(
        "domain_not_found",
        "The domain or application for this certificate command no longer exists",
      );
    const acmeEmail = dependencies.acmeEmail();
    if (!acmeEmail)
      throw new CommandPreparationError(
        "acme_email_missing",
        "ACME_EMAIL is not configured on the API",
      );
    const access = await dependencies.cloudflareAccessForZone(
      command.teamId,
      command.rootDomain,
      { correlationId: command.correlationId ?? command.id },
    );
    tls = { cloudflareToken: access.accessToken, acmeEmail };
  }

  const deliveredPayload =
    json<Record<string, unknown>>(command.payload) ?? {};
  if (command.commandType === "write_persistent_file") {
    const path = deliveredPayload.path;
    const encryptedContent = deliveredPayload.encryptedContent;
    if (typeof path !== "string" || typeof encryptedContent !== "string")
      throw new CommandPreparationError(
        "payload_invalid",
        "Persistent file command payload is invalid",
      );
    deliveredPayload.content = decryptSecret(
      Buffer.from(encryptedContent, "base64"),
    );
    delete deliveredPayload.encryptedContent;
  }

  return {
    payload: deliveredPayload,
    application: command.applicationId
      ? {
          id: command.applicationId,
          storagePath: command.storagePath,
          processName: command.processName,
          internalPort: command.internalPort,
          repository: command.repository,
          branch: command.branch,
          hostname: command.hostname,
          rootDomain: command.rootDomain,
          hostnames,
          runtime: json<Record<string, unknown>>(command.runtime),
          cleanupProcessNames,
          proxies,
          processes: processes.map((process) => ({
            id: process.id,
            name: process.name,
            processName: process.processName,
            type: process.type,
            workingDirectory: process.workingDirectory,
            start: {
              command: process.executable,
              args: json<string[]>(process.arguments) ?? [],
            },
            internalPort: process.internalPort,
            primary: Boolean(process.primary),
            public: Boolean(process.public),
            routes: json<string[]>(process.routes) ?? [],
            enabled: Boolean(process.enabled),
            startOrder: Number(process.startOrder),
            instances: Number(process.instances),
            restartDelayMs: Number(process.restartDelayMs),
            inheritEnvironment: Boolean(process.inheritEnvironment),
            healthPath: process.healthPath,
            hostVariable: process.hostVariable,
            portVariable: process.portVariable,
            environment: processEnvironment.get(process.name) ?? {},
            hostname: process.hostname,
            rootDomain: process.rootDomain,
          })),
          persistentPaths,
          environment,
          generatedEnvironment,
          github,
          tls,
        }
      : null,
  };
}

/** Converts the preparation lease into a delivery lease. */
async function markDelivered(
  command: CommandRow,
  leaseToken: string,
  dependencies: CommandDependencies,
) {
  return inTransaction(dependencies.database(), async (connection) => {
    const [delivered] = await connection.execute<ResultSetHeader>(
      `UPDATE node_commands SET delivered_at=CURRENT_TIMESTAMP(3),attempts=attempts+1,
         lease_expires_at=CURRENT_TIMESTAMP(3)+INTERVAL ? SECOND,available_at=NULL,
         started_at=COALESCE(started_at,CURRENT_TIMESTAMP(3))
       WHERE id=UUID_TO_BIN(?) AND status='leased' AND lease_token_hash=?
         AND delivered_at IS NULL AND lease_expires_at>CURRENT_TIMESTAMP(3)`,
      [DELIVERY_LEASE_SECONDS, command.id, tokenHash(leaseToken)],
    );
    if (delivered.affectedRows !== 1) return false;
    const payload = json<{ deploymentId?: string }>(command.payload);
    if (command.commandType === "deploy" && payload?.deploymentId) {
      await connection.execute(
        `UPDATE deployments SET status='building',started_at=COALESCE(started_at,CURRENT_TIMESTAMP(3))
         WHERE id=UUID_TO_BIN(?) AND status='queued'`,
        [payload.deploymentId],
      );
    }
    return true;
  });
}

async function handlePreparationFailure(
  nodeId: string,
  command: CommandRow,
  leaseToken: string,
  failure: PreparationFailure,
  dependencies: CommandDependencies,
) {
  const decision = preparationFailureDecision(
    failure,
    Number(command.preparationAttempts),
  );
  const fields = commandLogFields(nodeId, command);
  const outputLine = `\n[Legacy Hosting] Command preparation failed (${failure.code}): ${failure.message}`;
  await inTransaction(dependencies.database(), async (connection) => {
    if (decision.status === "queued") {
      const [updated] = await connection.execute<ResultSetHeader>(
        `UPDATE node_commands SET status='queued',lease_token_hash=NULL,lease_expires_at=NULL,
           preparation_attempts=LEAST(preparation_attempts+1,255),
           available_at=CURRENT_TIMESTAMP(3)+INTERVAL ? SECOND,last_error_code=?,
           output=RIGHT(CONCAT(COALESCE(output,''),?),200000)
         WHERE id=UUID_TO_BIN(?) AND status='leased' AND lease_token_hash=? AND delivered_at IS NULL`,
        [
          decision.retryInSeconds,
          failure.code.slice(0, 80),
          outputLine,
          command.id,
          tokenHash(leaseToken),
        ],
      );
      if (updated.affectedRows === 1)
        logEvent("warn", "agent.command.retry_scheduled", {
          ...fields,
          errorType: failure.code,
          retryInSeconds: decision.retryInSeconds,
          preparationAttempts: Number(command.preparationAttempts) + 1,
        });
      return;
    }
    const [updated] = await connection.execute<ResultSetHeader>(
      `UPDATE node_commands SET status='failed',lease_token_hash=NULL,lease_expires_at=NULL,
         finished_at=CURRENT_TIMESTAMP(3),preparation_attempts=LEAST(preparation_attempts+1,255),
         last_error_code=?,output=RIGHT(CONCAT(COALESCE(output,''),?),200000)
       WHERE id=UUID_TO_BIN(?) AND status='leased' AND lease_token_hash=? AND delivered_at IS NULL`,
      [failure.code.slice(0, 80), outputLine, command.id, tokenHash(leaseToken)],
    );
    if (updated.affectedRows !== 1) return;
    await finalizeCommandFailure(connection, nodeId, command, failure);
    logEvent("error", "agent.command.permanently_failed", {
      ...fields,
      errorType: failure.code,
      needsReconnect: failure.reauthorizationRequired,
    });
  });
}

const MAX_COMMANDS_PER_CLAIM = 5;

export async function claimAgentCommand(
  nodeId: string,
  dependencies: CommandDependencies = defaultCommandDependencies,
) {
  const [nodes] = await dependencies.database().query<
    (RowDataPacket & { agentMode: string })[]
  >(
    "SELECT agent_mode AS agentMode FROM nodes WHERE id=UUID_TO_BIN(?) LIMIT 1",
    [nodeId],
  );
  if (nodes[0]?.agentMode !== "hosting-node") return null;

  await recoverExpiredLeases(nodeId, dependencies);

  // A command whose preparation fails is resolved (re-queued with backoff or
  // failed) and the next ready command is tried, so one broken command can
  // never block the node's queue.
  for (let tried = 0; tried < MAX_COMMANDS_PER_CLAIM; tried += 1) {
    const leased = await leaseNextCommand(nodeId, dependencies);
    if (!leased) return null;
    const { command, leaseToken } = leased;
    const fields = commandLogFields(nodeId, command);
    logEvent("info", "agent.command.claimed", {
      ...fields,
      attempts: Number(command.attempts),
    });

    let prepared: Awaited<ReturnType<typeof prepareCommand>>;
    try {
      logEvent("info", "agent.command.preparation_started", fields);
      prepared = await prepareCommand(command, dependencies);
    } catch (error) {
      const failure = classifyPreparationError(error);
      logEvent("error", "agent.command.preparation_failed", {
        ...fields,
        errorType: failure.code,
        permanent: failure.permanent,
        message: failure.message,
      });
      try {
        await handlePreparationFailure(
          nodeId,
          command,
          leaseToken,
          failure,
          dependencies,
        );
      } catch (bookkeepingError) {
        // The short preparation lease expires and recovery re-queues it.
        logEvent("error", "agent.command.preparation_failure_unrecorded", {
          ...fields,
          errorType: "database",
          message: errorMessage(bookkeepingError),
        });
        throw bookkeepingError;
      }
      continue;
    }

    if (!(await markDelivered(command, leaseToken, dependencies))) {
      // The preparation lease expired and the command was recovered by another
      // claim; never hand out a command whose lease we no longer own.
      logEvent("warn", "agent.command.delivery_aborted", {
        ...fields,
        errorType: "lease_lost",
      });
      continue;
    }
    logEvent("info", "agent.command.delivered", {
      ...fields,
      attempts: Number(command.attempts) + 1,
    });
    if (CERTIFICATE_COMMANDS.has(command.commandType))
      logEvent("info", "certificate.issuance_started", fields);

    return {
      id: command.id,
      type: command.commandType,
      leaseToken,
      payload: prepared.payload,
      application: prepared.application,
    };
  }
  return null;
}

export async function completeAgentCommand(
  nodeId: string,
  input: {
    commandId: string;
    leaseToken: string;
    succeeded: boolean;
    cancelled?: boolean;
    output?: string;
    metadata?: {
      certificateExpiresAt?: string;
      deploymentCommitSha?: string;
    };
  },
  dependencies: CommandDependencies = defaultCommandDependencies,
) {
  const [commands] = await dependencies.database().query<
    (RowDataPacket & {
      id: string;
      commandType: string;
      applicationId: string | null;
      payload: string | Record<string, unknown>;
      teamId: string | null;
      domainId: string | null;
      rootDomain: string | null;
      hostname: string | null;
      providerRecordId: string | null;
      deploymentId: string | null;
      applicationName: string | null;
      correlationId: string | null;
    })[]
  >(
    `SELECT BIN_TO_UUID(c.id) AS id,c.command_type AS commandType,BIN_TO_UUID(c.application_id) AS applicationId,
            BIN_TO_UUID(c.deployment_id) AS deploymentId,c.payload,BIN_TO_UUID(a.team_id) AS teamId,a.name AS applicationName,
            BIN_TO_UUID(d.id) AS domainId,d.hostname,d.root_domain AS rootDomain,d.provider_record_id AS providerRecordId,
            c.correlation_id AS correlationId
     FROM node_commands c LEFT JOIN applications a ON a.id=c.application_id
     LEFT JOIN application_processes p
       ON p.id=UUID_TO_BIN(JSON_UNQUOTE(JSON_EXTRACT(c.payload,'$.processId')))
     LEFT JOIN domains d ON d.id=COALESCE(
       UUID_TO_BIN(JSON_UNQUOTE(JSON_EXTRACT(c.payload,'$.domainId'))),p.domain_id,a.domain_id
     )
     WHERE c.id=UUID_TO_BIN(?) AND c.node_id=UUID_TO_BIN(?) AND c.status='leased'
       AND c.lease_token_hash=? AND c.lease_expires_at>CURRENT_TIMESTAMP(3) LIMIT 1`,
    [input.commandId, nodeId, tokenHash(input.leaseToken)],
  );
  const command = commands[0];
  if (!command) {
    logEvent("warn", "agent.command.result_rejected", {
      commandId: input.commandId,
      nodeId,
      errorType: "invalid_or_expired_command_lease",
    });
    throw new Error("invalid_or_expired_command_lease");
  }
  const payload =
    json<{ deploymentId?: string; previousApplicationStatus?: string }>(
      command.payload,
    ) ?? {};
  const fields = {
    commandId: command.id,
    commandType: command.commandType,
    nodeId,
    teamId: command.teamId,
    domainId: command.domainId,
    hostname: command.hostname,
    correlationId: command.correlationId ?? command.id,
  };
  const status = input.cancelled
    ? "cancelled"
    : input.succeeded
      ? "succeeded"
      : "failed";
  await inTransaction(dependencies.database(), async (connection) => {
    // Conditional on the lease so a result racing a lease expiry/recovery can
    // never overwrite the outcome of a newer delivery.
    const [updated] = await connection.execute<ResultSetHeader>(
      `UPDATE node_commands SET status=?,
         output=IF(?, ?, RIGHT(CONCAT(COALESCE(output,''),'\n',COALESCE(?,'')),200000)),
         last_error_code=IF(?,NULL,last_error_code),
         finished_at=CURRENT_TIMESTAMP(3),lease_token_hash=NULL,lease_expires_at=NULL
       WHERE id=UUID_TO_BIN(?) AND node_id=UUID_TO_BIN(?) AND status='leased'
         AND lease_token_hash=? AND lease_expires_at>CURRENT_TIMESTAMP(3)`,
      [
        status,
        input.succeeded,
        input.output?.slice(0, 200_000) ?? null,
        input.output?.slice(0, 200_000) ?? null,
        input.succeeded,
        command.id,
        nodeId,
        tokenHash(input.leaseToken),
      ],
    );
    if (updated.affectedRows !== 1)
      throw new Error("invalid_or_expired_command_lease");
    if (
      command.applicationId &&
      LIFECYCLE_COMMANDS.has(command.commandType)
    ) {
      const successStatus = input.cancelled
        ? previousApplicationStatus(payload)
        : command.commandType === "stop"
          ? "stopped"
          : command.commandType === "delete"
            ? "deleted"
            : "running";
      await connection.execute(
        `UPDATE applications SET status=?,deleted_at=IF(?='deleted',CURRENT_TIMESTAMP(3),deleted_at) WHERE id=UUID_TO_BIN(?)`,
        [
          input.succeeded || input.cancelled ? successStatus : "failed",
          successStatus,
          command.applicationId,
        ],
      );
      if (input.succeeded && successStatus === "deleted") {
        await connection.execute(
          "UPDATE applications SET internal_port=NULL WHERE id=UUID_TO_BIN(?) AND deleted_at IS NOT NULL",
          [command.applicationId],
        );
        await connection.execute(
          `UPDATE application_processes p JOIN applications a ON a.id=p.application_id
           SET p.internal_port=NULL WHERE p.application_id=UUID_TO_BIN(?) AND a.deleted_at IS NOT NULL`,
          [command.applicationId],
        );
      }
    }
    if (command.deploymentId) {
      await connection.execute(
        `UPDATE deployments SET status=?,commit_sha=COALESCE(?,commit_sha),finished_at=CURRENT_TIMESTAMP(3),
           started_at=COALESCE(started_at,CURRENT_TIMESTAMP(3))
         WHERE id=UUID_TO_BIN(?)`,
        [
          status,
          input.succeeded ? input.metadata?.deploymentCommitSha ?? null : null,
          command.deploymentId,
        ],
      );
    }
    if (
      input.succeeded &&
      command.applicationId &&
      ["deploy", "delete"].includes(command.commandType)
    ) {
      await connection.execute(
        "DELETE FROM application_process_cleanup WHERE application_id=UUID_TO_BIN(?)",
        [command.applicationId],
      );
    }
    if (command.domainId && CERTIFICATE_COMMANDS.has(command.commandType)) {
      if (input.succeeded) {
        const expiresAt = input.metadata?.certificateExpiresAt
          ? new Date(input.metadata.certificateExpiresAt)
          : null;
        const result = await recordDomainCertificateSuccess(connection, {
          domainId: command.domainId,
          certificateExpiresAt: expiresAt,
          renewalWindowDays: env.CERTIFICATE_RENEWAL_DAYS,
        });
        if (!expiresAt)
          logEvent("warn", "certificate.metadata_missing", fields);
        else
          logEvent("info", "certificate.issued", {
            ...fields,
            certificateExpiresAt: expiresAt.toISOString(),
            renewed: result.renewed,
            deferredByCertbot: result.deferred,
          });
      } else if (!input.cancelled) {
        await recordDomainCertificateFailure(connection, {
          domainId: command.domainId,
          code: classifyCertificateFailureOutput(input.output),
          message:
            (input.output ?? "proxy_command_failed").slice(-4_000) ||
            "proxy_command_failed",
          commandId: command.id,
          nodeId,
          correlationId: command.correlationId,
        });
      }
    }
    if (
      command.teamId &&
      command.deploymentId &&
      command.applicationName &&
      (input.cancelled || !input.succeeded)
    ) {
      await connection.execute(
        `INSERT INTO notifications
         (id,team_id,notification_type,severity,title,message,resource_type,resource_id)
         VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),?,?,?,?, 'deployment',?)`,
        [
          randomUUID(),
          command.teamId,
          input.cancelled ? "deployment_cancelled" : "deployment_failed",
          input.cancelled ? "info" : "error",
          `${command.applicationName} deployment ${input.cancelled ? "cancelled" : "failed"}`,
          input.cancelled
            ? "The node stopped the deployment after a cancellation request."
            : "The deployment failed. Open the application to inspect its build output.",
          command.deploymentId,
        ],
      );
    }
  });
  logEvent(input.succeeded || input.cancelled ? "info" : "warn", "agent.command.completed", {
    ...fields,
    status,
  });

  if (
    input.succeeded &&
    command.commandType === "delete" &&
    command.teamId &&
    command.applicationId
  ) {
    await removeDeletedApplicationDomains(
      dependencies.database(),
      command.teamId,
      command.applicationId,
    );
  }
}

// Hostnames belong to the application that claimed them: once its delete
// command succeeds, remove the Cloudflare record and the domain row so the
// hostname disappears from Domains and can be claimed again. A domain still
// linked to a live application is left alone, and one whose DNS record could
// not be removed is kept in the error state so the record is not orphaned.
export async function removeDeletedApplicationDomains(
  db: Pool,
  teamId: string,
  applicationId: string,
  removeRecord: typeof removeCloudflareRecord = removeCloudflareRecord,
) {
  const [domains] = await db.query<
    (RowDataPacket & {
      id: string;
      rootDomain: string;
      providerRecordId: string | null;
    })[]
  >(
    `SELECT BIN_TO_UUID(d.id) AS id,d.root_domain AS rootDomain,
            d.provider_record_id AS providerRecordId
     FROM application_domains ad JOIN domains d ON d.id=ad.domain_id
     WHERE ad.application_id=UUID_TO_BIN(?)
       AND NOT EXISTS (
         SELECT 1 FROM application_domains other
         JOIN applications a ON a.id=other.application_id
         WHERE other.domain_id=d.id AND other.application_id<>ad.application_id
           AND a.deleted_at IS NULL
       )`,
    [applicationId],
  );
  for (const domain of domains) {
    try {
      if (domain.providerRecordId)
        await removeRecord(teamId, domain.rootDomain, domain.providerRecordId);
    } catch (error) {
      await db.execute(
        "UPDATE domains SET status='error',last_error=? WHERE id=UUID_TO_BIN(?)",
        [errorMessage(error).slice(0, 4000) || "cloudflare_dns_delete_failed", domain.id],
      );
      continue;
    }
    await inTransaction(db, async (connection) => {
      await connection.execute(
        "UPDATE applications SET domain_id=NULL WHERE domain_id=UUID_TO_BIN(?) AND deleted_at IS NOT NULL",
        [domain.id],
      );
      await connection.execute("DELETE FROM domains WHERE id=UUID_TO_BIN(?)", [domain.id]);
    });
  }
}

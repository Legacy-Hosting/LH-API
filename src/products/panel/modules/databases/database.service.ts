import { randomUUID } from "node:crypto";
import type { ResultSetHeader, RowDataPacket } from "mysql2";
import { database } from "../../../../core/database/mysql.js";
import { decryptSecret, encryptSecret } from "../../../../shared/security/secrets.js";
import {
  DigitalOceanError,
  digitalOceanAccessToken,
  digitalOceanApi,
  getDigitalOceanCluster,
  getDigitalOceanClusterCa,
  listDigitalOceanClusters,
  publicCluster,
} from "../../../../shared/modules/integrations/digitalocean.js";
import {
  ClusterAdminError,
  createIsolatedDatabase,
  dropIsolatedDatabase,
  resetDatabasePassword,
  type ClusterAdminAccess,
} from "./cluster-admin.js";
import {
  conflictingEnvironmentNames,
  databaseEnvironment,
  generatedDatabaseIdentity,
  generatedDatabasePassword,
  parseStoredEnvironmentNames,
  type DatabaseEnvironmentNames,
} from "./database-environment.js";

export class DatabaseServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

type Actor = { teamId: string; userId: string };

async function audit(
  actor: Actor,
  action: string,
  resourceType: string,
  resourceId: string,
  metadata: Record<string, unknown> = {},
) {
  await database().execute(
    `INSERT INTO audit_events (team_id,user_id,product_key,action,resource_type,resource_id,metadata)
     VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),'panel',?,?,?,?)`,
    [actor.teamId, actor.userId, action, resourceType, resourceId, JSON.stringify(metadata)],
  );
}

async function teamIntegration(teamId: string, integrationId: string) {
  const [rows] = await database().query<RowDataPacket[]>(
    `SELECT 1 FROM integrations WHERE id=UUID_TO_BIN(?) AND team_id=UUID_TO_BIN(?)
       AND provider='digitalocean' AND disconnected_at IS NULL LIMIT 1`,
    [integrationId, teamId],
  );
  if (!rows[0])
    throw new DigitalOceanError(
      "digitalocean_not_connected",
      "This DigitalOcean connection was not found in the workspace",
    );
  return digitalOceanAccessToken(integrationId);
}

/* ------------------------------------------------------------------ */
/* DigitalOcean account management (live data from the DO API)          */
/* ------------------------------------------------------------------ */

export async function listDigitalOceanResources(teamId: string) {
  const [integrations] = await database().query<
    (RowDataPacket & { id: string; displayName: string })[]
  >(
    `SELECT BIN_TO_UUID(id) AS id,display_name AS displayName FROM integrations
     WHERE team_id=UUID_TO_BIN(?) AND provider='digitalocean' AND disconnected_at IS NULL
     ORDER BY created_at`,
    [teamId],
  );
  const [registered] = await database().query<
    (RowDataPacket & { id: string; integrationId: string; externalId: string; shared: number })[]
  >(
    `SELECT BIN_TO_UUID(id) AS id,BIN_TO_UUID(integration_id) AS integrationId,
            external_cluster_id AS externalId,shared_with_customers AS shared
     FROM database_clusters WHERE team_id=UUID_TO_BIN(?) AND deleted_at IS NULL`,
    [teamId],
  );
  return Promise.all(
    integrations.map(async (integration) => {
      try {
        const token = await digitalOceanAccessToken(integration.id);
        const clusters = await listDigitalOceanClusters(token);
        return {
          integrationId: integration.id,
          displayName: integration.displayName,
          error: null,
          clusters: clusters.map((cluster) => {
            const registration = registered.find(
              (row) =>
                row.integrationId === integration.id && row.externalId === cluster.id,
            );
            return {
              ...publicCluster(cluster),
              registeredClusterId: registration?.id ?? null,
              shared: Boolean(registration?.shared),
            };
          }),
        };
      } catch (error) {
        return {
          integrationId: integration.id,
          displayName: integration.displayName,
          error:
            error instanceof DigitalOceanError
              ? { code: error.code, message: error.message }
              : { code: "digitalocean_request_failed", message: "DigitalOcean could not be read" },
          clusters: [],
        };
      }
    }),
  );
}

export async function digitalOceanDatabaseOptions(teamId: string, integrationId: string) {
  const token = await teamIntegration(teamId, integrationId);
  const payload = await digitalOceanApi<{
    options?: Record<
      string,
      {
        regions?: string[];
        versions?: string[];
        layouts?: { num_nodes: number; sizes: string[] }[];
      }
    >;
    version_availability?: Record<string, { version: string; end_of_life?: string | null }[]>;
  }>(token, "/databases/options");
  const mysqlOptions = payload.options?.mysql ?? {};
  return {
    regions: mysqlOptions.regions ?? [],
    versions: mysqlOptions.versions ?? [],
    layouts: mysqlOptions.layouts ?? [],
  };
}

export async function createDigitalOceanCluster(
  actor: Actor,
  integrationId: string,
  input: { name: string; region: string; size: string; numNodes: number; version?: string },
) {
  const token = await teamIntegration(actor.teamId, integrationId);
  const payload = await digitalOceanApi<{ database: Parameters<typeof publicCluster>[0] }>(
    token,
    "/databases",
    {
      method: "POST",
      body: {
        name: input.name,
        engine: "mysql",
        region: input.region,
        size: input.size,
        num_nodes: input.numNodes,
        ...(input.version ? { version: input.version } : {}),
        tags: ["legacy-hosting"],
      },
    },
  );
  await audit(actor, "digitalocean.cluster.created", "digitalocean_cluster", payload.database.id, {
    name: input.name,
    region: input.region,
    size: input.size,
    numNodes: input.numNodes,
  });
  return publicCluster(payload.database);
}

export async function deleteDigitalOceanCluster(
  actor: Actor,
  integrationId: string,
  externalClusterId: string,
) {
  const token = await teamIntegration(actor.teamId, integrationId);
  const [live] = await database().query<RowDataPacket[]>(
    `SELECT 1 FROM managed_databases m JOIN database_clusters c ON c.id=m.cluster_id
     WHERE c.integration_id=UUID_TO_BIN(?) AND c.external_cluster_id=? AND c.deleted_at IS NULL
       AND m.deleted_at IS NULL LIMIT 1`,
    [integrationId, externalClusterId],
  );
  if (live[0])
    throw new DatabaseServiceError(
      "cluster_has_databases",
      "Customer databases still live on this cluster. Delete them before deleting the cluster.",
      409,
    );
  await digitalOceanApi(token, `/databases/${encodeURIComponent(externalClusterId)}`, {
    method: "DELETE",
  });
  await database().execute(
    `UPDATE database_clusters SET deleted_at=CURRENT_TIMESTAMP(3)
     WHERE integration_id=UUID_TO_BIN(?) AND external_cluster_id=? AND deleted_at IS NULL`,
    [integrationId, externalClusterId],
  );
  await audit(actor, "digitalocean.cluster.deleted", "digitalocean_cluster", externalClusterId);
}

/* ------------------------------------------------------------------ */
/* Clusters registered for database provisioning                         */
/* ------------------------------------------------------------------ */

type ClusterRow = RowDataPacket & {
  id: string;
  teamId: string;
  integrationId: string;
  externalId: string;
  name: string;
  engine: string;
  region: string | null;
  host: string;
  port: number;
  encryptedCa: Buffer | null;
  shared: number;
};

const CLUSTER_COLUMNS = `BIN_TO_UUID(c.id) AS id,BIN_TO_UUID(c.team_id) AS teamId,
  BIN_TO_UUID(c.integration_id) AS integrationId,c.external_cluster_id AS externalId,
  c.name,c.engine,c.region,c.host,c.port,c.encrypted_ca AS encryptedCa,
  c.shared_with_customers AS shared`;

export async function registerCluster(
  actor: Actor,
  integrationId: string,
  externalClusterId: string,
) {
  const token = await teamIntegration(actor.teamId, integrationId);
  const cluster = await getDigitalOceanCluster(token, externalClusterId);
  if (cluster.engine !== "mysql")
    throw new DatabaseServiceError(
      "unsupported_engine",
      "Only MySQL clusters can be used for customer databases right now.",
    );
  if (!cluster.connection?.host || !cluster.connection.port)
    throw new DatabaseServiceError(
      "cluster_not_ready",
      "The cluster has no connection details yet. Wait until it is online.",
      409,
    );
  const caPem = await getDigitalOceanClusterCa(token, externalClusterId);
  const id = randomUUID();
  await database().execute(
    `INSERT INTO database_clusters
     (id,team_id,integration_id,external_cluster_id,name,engine,region,host,port,encrypted_ca,shared_with_customers)
     VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),?,?,?,?,?,?,?,TRUE)
     ON DUPLICATE KEY UPDATE name=VALUES(name),region=VALUES(region),host=VALUES(host),
       port=VALUES(port),encrypted_ca=VALUES(encrypted_ca),shared_with_customers=TRUE,deleted_at=NULL`,
    [
      id,
      actor.teamId,
      integrationId,
      cluster.id,
      cluster.name.slice(0, 191),
      cluster.engine,
      cluster.region ?? null,
      cluster.connection.host,
      cluster.connection.port,
      encryptSecret(caPem),
    ],
  );
  const [rows] = await database().query<(RowDataPacket & { id: string })[]>(
    `SELECT BIN_TO_UUID(id) AS id FROM database_clusters
     WHERE integration_id=UUID_TO_BIN(?) AND external_cluster_id=? LIMIT 1`,
    [integrationId, cluster.id],
  );
  const registeredId = rows[0]?.id ?? id;
  await audit(actor, "database.cluster.registered", "database_cluster", registeredId, {
    externalClusterId: cluster.id,
    name: cluster.name,
  });
  return { id: registeredId };
}

export async function unregisterCluster(actor: Actor, clusterId: string) {
  const [live] = await database().query<RowDataPacket[]>(
    `SELECT 1 FROM managed_databases WHERE cluster_id=UUID_TO_BIN(?) AND deleted_at IS NULL LIMIT 1`,
    [clusterId],
  );
  if (live[0])
    throw new DatabaseServiceError(
      "cluster_has_databases",
      "Databases still live on this cluster. Delete them first.",
      409,
    );
  const [result] = await database().execute<ResultSetHeader>(
    `UPDATE database_clusters SET deleted_at=CURRENT_TIMESTAMP(3),shared_with_customers=FALSE
     WHERE id=UUID_TO_BIN(?) AND team_id=UUID_TO_BIN(?) AND deleted_at IS NULL`,
    [clusterId, actor.teamId],
  );
  if (!result.affectedRows)
    throw new DatabaseServiceError("cluster_not_found", "Cluster not found", 404);
  await audit(actor, "database.cluster.unregistered", "database_cluster", clusterId);
}

export async function setClusterSharing(actor: Actor, clusterId: string, shared: boolean) {
  const [result] = await database().execute<ResultSetHeader>(
    `UPDATE database_clusters SET shared_with_customers=?
     WHERE id=UUID_TO_BIN(?) AND team_id=UUID_TO_BIN(?) AND deleted_at IS NULL`,
    [shared, clusterId, actor.teamId],
  );
  if (!result.affectedRows)
    throw new DatabaseServiceError("cluster_not_found", "Cluster not found", 404);
  await audit(actor, "database.cluster.sharing_changed", "database_cluster", clusterId, { shared });
}

/** Clusters a workspace may create databases on: its own and shared ones. */
export async function listAvailableClusters(teamId: string) {
  const [rows] = await database().query<ClusterRow[]>(
    `SELECT ${CLUSTER_COLUMNS}
     FROM database_clusters c JOIN integrations i ON i.id=c.integration_id
     WHERE c.deleted_at IS NULL AND i.disconnected_at IS NULL
       AND (c.team_id=UUID_TO_BIN(?) OR c.shared_with_customers=TRUE)
     ORDER BY c.shared_with_customers DESC,c.name`,
    [teamId],
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    engine: row.engine,
    region: row.region,
    host: row.host,
    port: Number(row.port),
    shared: Boolean(row.shared),
    ownedByTeam: row.teamId === teamId,
  }));
}

async function clusterForTeam(teamId: string, clusterId: string) {
  const [rows] = await database().query<ClusterRow[]>(
    `SELECT ${CLUSTER_COLUMNS}
     FROM database_clusters c JOIN integrations i ON i.id=c.integration_id
     WHERE c.id=UUID_TO_BIN(?) AND c.deleted_at IS NULL AND i.disconnected_at IS NULL
       AND (c.team_id=UUID_TO_BIN(?) OR c.shared_with_customers=TRUE) LIMIT 1`,
    [clusterId, teamId],
  );
  if (!rows[0])
    throw new DatabaseServiceError(
      "cluster_not_available",
      "This database cluster is not available to the workspace",
      404,
    );
  return rows[0];
}

async function clusterById(clusterId: string) {
  const [rows] = await database().query<ClusterRow[]>(
    `SELECT ${CLUSTER_COLUMNS} FROM database_clusters c WHERE c.id=UUID_TO_BIN(?) LIMIT 1`,
    [clusterId],
  );
  if (!rows[0])
    throw new DatabaseServiceError("cluster_not_found", "Database cluster not found", 404);
  return rows[0];
}

/** Admin (doadmin) access to a cluster, read live from DigitalOcean. */
async function adminAccess(cluster: ClusterRow): Promise<ClusterAdminAccess> {
  const token = await digitalOceanAccessToken(cluster.integrationId);
  const live = await getDigitalOceanCluster(token, cluster.externalId);
  const connection = live.connection;
  if (!connection?.user || !connection.password || !connection.host || !connection.port)
    throw new DatabaseServiceError(
      "cluster_admin_unavailable",
      "DigitalOcean did not return admin credentials for the cluster. Reconnect DigitalOcean with read and write access.",
      409,
    );
  return {
    host: connection.host,
    port: connection.port,
    user: connection.user,
    password: connection.password,
    caPem: cluster.encryptedCa
      ? decryptSecret(cluster.encryptedCa)
      : await getDigitalOceanClusterCa(token, cluster.externalId),
  };
}

/* ------------------------------------------------------------------ */
/* Customer databases                                                    */
/* ------------------------------------------------------------------ */

type DatabaseRow = RowDataPacket & {
  id: string;
  clusterId: string;
  displayName: string;
  databaseName: string;
  username: string;
  encryptedPassword: Buffer | null;
  status: string;
  lastError: string | null;
  createdAt: Date;
};

const DATABASE_COLUMNS = `BIN_TO_UUID(m.id) AS id,BIN_TO_UUID(m.cluster_id) AS clusterId,
  m.display_name AS displayName,m.database_name AS databaseName,m.username,
  m.encrypted_password AS encryptedPassword,m.status,m.last_error AS lastError,m.created_at AS createdAt`;

export async function listDatabases(teamId: string) {
  const [rows] = await database().query<
    (DatabaseRow & { clusterName: string; host: string; port: number; region: string | null })[]
  >(
    `SELECT ${DATABASE_COLUMNS},c.name AS clusterName,c.host,c.port,c.region
     FROM managed_databases m JOIN database_clusters c ON c.id=m.cluster_id
     WHERE m.team_id=UUID_TO_BIN(?) AND m.deleted_at IS NULL ORDER BY m.created_at DESC`,
    [teamId],
  );
  const [links] = await database().query<
    (RowDataPacket & {
      id: string;
      databaseId: string;
      applicationId: string;
      applicationName: string;
      environmentNames: string | Record<string, unknown>;
    })[]
  >(
    `SELECT BIN_TO_UUID(l.id) AS id,BIN_TO_UUID(l.managed_database_id) AS databaseId,
            BIN_TO_UUID(a.id) AS applicationId,a.name AS applicationName,
            l.environment_names AS environmentNames
     FROM application_database_links l
     JOIN managed_databases m ON m.id=l.managed_database_id
     JOIN applications a ON a.id=l.application_id
     WHERE m.team_id=UUID_TO_BIN(?) AND m.deleted_at IS NULL AND a.deleted_at IS NULL
     ORDER BY a.name`,
    [teamId],
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.displayName,
    databaseName: row.databaseName,
    username: row.username,
    status: row.status,
    lastError: row.lastError,
    createdAt: row.createdAt,
    cluster: {
      id: row.clusterId,
      name: row.clusterName,
      host: row.host,
      port: Number(row.port),
      region: row.region,
    },
    links: links
      .filter((link) => link.databaseId === row.id)
      .map((link) => ({
        id: link.id,
        applicationId: link.applicationId,
        applicationName: link.applicationName,
        environmentNames: parseStoredEnvironmentNames(link.environmentNames),
      })),
  }));
}

/** Throws unless the workspace owns the database and it is ready to link. */
export async function assertLinkableDatabase(teamId: string, databaseId: string) {
  const row = await databaseForTeam(teamId, databaseId);
  if (row.status !== "ready")
    throw new DatabaseServiceError("database_not_ready", "Database is not ready", 409);
}

async function databaseForTeam(teamId: string, databaseId: string) {
  const [rows] = await database().query<DatabaseRow[]>(
    `SELECT ${DATABASE_COLUMNS} FROM managed_databases m
     WHERE m.id=UUID_TO_BIN(?) AND m.team_id=UUID_TO_BIN(?) AND m.deleted_at IS NULL LIMIT 1`,
    [databaseId, teamId],
  );
  if (!rows[0])
    throw new DatabaseServiceError("database_not_found", "Database not found", 404);
  return rows[0];
}

export async function createDatabase(
  actor: Actor,
  input: { clusterId: string; name: string },
) {
  const cluster = await clusterForTeam(actor.teamId, input.clusterId);
  const [duplicates] = await database().query<RowDataPacket[]>(
    `SELECT 1 FROM managed_databases WHERE team_id=UUID_TO_BIN(?) AND display_name=?
       AND deleted_at IS NULL LIMIT 1`,
    [actor.teamId, input.name],
  );
  if (duplicates[0])
    throw new DatabaseServiceError(
      "database_name_in_use",
      "The workspace already has a database with this name.",
      409,
    );
  const identity = generatedDatabaseIdentity(input.name);
  const password = generatedDatabasePassword();
  const id = randomUUID();
  await database().execute(
    `INSERT INTO managed_databases
     (id,team_id,cluster_id,display_name,database_name,username,encrypted_password,status,created_by)
     VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),?,?,?,?,'provisioning',UUID_TO_BIN(?))`,
    [
      id,
      actor.teamId,
      cluster.id,
      input.name,
      identity.databaseName,
      identity.username,
      encryptSecret(password),
      actor.userId,
    ],
  );
  try {
    const access = await adminAccess(cluster);
    await createIsolatedDatabase(access, { ...identity, password });
  } catch (error) {
    const message =
      error instanceof ClusterAdminError ||
      error instanceof DatabaseServiceError ||
      error instanceof DigitalOceanError
        ? error.message
        : "The database could not be created";
    // Nothing exists on the cluster after a failure, so the row is released.
    await database().execute(
      `UPDATE managed_databases SET status='error',last_error=?,deleted_at=CURRENT_TIMESTAMP(3)
       WHERE id=UUID_TO_BIN(?)`,
      [message.slice(0, 500), id],
    );
    if (error instanceof DatabaseServiceError) throw error;
    throw new DatabaseServiceError(
      error instanceof ClusterAdminError || error instanceof DigitalOceanError
        ? error.code
        : "database_create_failed",
      message,
      422,
    );
  }
  await database().execute(
    "UPDATE managed_databases SET status='ready',last_error=NULL WHERE id=UUID_TO_BIN(?)",
    [id],
  );
  await audit(actor, "database.created", "managed_database", id, {
    clusterId: cluster.id,
    databaseName: identity.databaseName,
    username: identity.username,
  });
  return { id, ...identity };
}

export async function deleteDatabase(actor: Actor, databaseId: string) {
  const row = await databaseForTeam(actor.teamId, databaseId);
  const cluster = await clusterById(row.clusterId);
  await database().execute(
    "UPDATE managed_databases SET status='deleting' WHERE id=UUID_TO_BIN(?)",
    [databaseId],
  );
  try {
    const access = await adminAccess(cluster);
    await dropIsolatedDatabase(access, {
      databaseName: row.databaseName,
      username: row.username,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Delete failed";
    await database().execute(
      "UPDATE managed_databases SET status='error',last_error=? WHERE id=UUID_TO_BIN(?)",
      [message.slice(0, 500), databaseId],
    );
    throw new DatabaseServiceError(
      error instanceof ClusterAdminError || error instanceof DigitalOceanError
        ? error.code
        : "database_delete_failed",
      message,
      422,
    );
  }
  const connection = await database().getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(
      "DELETE FROM application_database_links WHERE managed_database_id=UUID_TO_BIN(?)",
      [databaseId],
    );
    await connection.execute(
      `UPDATE managed_databases SET deleted_at=CURRENT_TIMESTAMP(3),encrypted_password=NULL,
         status='deleting',last_error=NULL WHERE id=UUID_TO_BIN(?)`,
      [databaseId],
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  await audit(actor, "database.deleted", "managed_database", databaseId, {
    databaseName: row.databaseName,
  });
}

async function credentialsFor(row: DatabaseRow) {
  if (!row.encryptedPassword)
    throw new DatabaseServiceError("database_not_ready", "Database is not ready", 409);
  const cluster = await clusterById(row.clusterId);
  return {
    host: cluster.host,
    port: Number(cluster.port),
    username: row.username,
    password: decryptSecret(row.encryptedPassword),
    database: row.databaseName,
    caPem: cluster.encryptedCa ? decryptSecret(cluster.encryptedCa) : null,
  };
}

export async function databaseCredentials(actor: Actor, databaseId: string) {
  const row = await databaseForTeam(actor.teamId, databaseId);
  if (row.status !== "ready")
    throw new DatabaseServiceError("database_not_ready", "Database is not ready", 409);
  const credentials = await credentialsFor(row);
  await audit(actor, "database.credentials_viewed", "managed_database", databaseId);
  return {
    ...credentials,
    caBase64: credentials.caPem
      ? Buffer.from(credentials.caPem, "utf8").toString("base64")
      : null,
    uri: `mysql://${encodeURIComponent(credentials.username)}:${encodeURIComponent(credentials.password)}@${credentials.host}:${credentials.port}/${credentials.database}?ssl-mode=REQUIRED`,
  };
}

export async function rotateDatabasePassword(actor: Actor, databaseId: string) {
  const row = await databaseForTeam(actor.teamId, databaseId);
  if (row.status !== "ready")
    throw new DatabaseServiceError("database_not_ready", "Database is not ready", 409);
  const cluster = await clusterById(row.clusterId);
  const password = generatedDatabasePassword();
  const access = await adminAccess(cluster);
  await resetDatabasePassword(access, { username: row.username, password });
  await database().execute(
    "UPDATE managed_databases SET encrypted_password=? WHERE id=UUID_TO_BIN(?)",
    [encryptSecret(password), databaseId],
  );
  await audit(actor, "database.password_rotated", "managed_database", databaseId);
}

/* ------------------------------------------------------------------ */
/* Application links                                                     */
/* ------------------------------------------------------------------ */

async function assertApplication(teamId: string, applicationId: string) {
  const [rows] = await database().query<RowDataPacket[]>(
    `SELECT 1 FROM applications WHERE id=UUID_TO_BIN(?) AND team_id=UUID_TO_BIN(?)
       AND deleted_at IS NULL LIMIT 1`,
    [applicationId, teamId],
  );
  if (!rows[0])
    throw new DatabaseServiceError("application_not_found", "Application not found", 404);
}

async function otherLinkNames(applicationId: string, exceptLinkId: string | null) {
  const [rows] = await database().query<
    (RowDataPacket & { id: string; environmentNames: string | Record<string, unknown> })[]
  >(
    `SELECT BIN_TO_UUID(id) AS id,environment_names AS environmentNames
     FROM application_database_links WHERE application_id=UUID_TO_BIN(?)`,
    [applicationId],
  );
  return rows
    .filter((row) => row.id !== exceptLinkId)
    .map((row) => parseStoredEnvironmentNames(row.environmentNames));
}

function assertNoConflicts(names: DatabaseEnvironmentNames, others: DatabaseEnvironmentNames[]) {
  const conflicts = conflictingEnvironmentNames(names, others);
  if (conflicts.length)
    throw new DatabaseServiceError(
      "environment_name_conflict",
      `Another database on this application already uses ${conflicts.join(", ")}. Choose different names.`,
      409,
    );
}

export async function linkDatabase(
  actor: Actor,
  input: { applicationId: string; databaseId: string; environmentNames: DatabaseEnvironmentNames },
) {
  await assertApplication(actor.teamId, input.applicationId);
  const row = await databaseForTeam(actor.teamId, input.databaseId);
  if (row.status !== "ready")
    throw new DatabaseServiceError("database_not_ready", "Database is not ready", 409);
  assertNoConflicts(input.environmentNames, await otherLinkNames(input.applicationId, null));
  const id = randomUUID();
  try {
    await database().execute(
      `INSERT INTO application_database_links
       (id,application_id,managed_database_id,environment_names,created_by)
       VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),?,UUID_TO_BIN(?))`,
      [id, input.applicationId, input.databaseId, JSON.stringify(input.environmentNames), actor.userId],
    );
  } catch (error) {
    if ((error as { code?: string }).code === "ER_DUP_ENTRY")
      throw new DatabaseServiceError(
        "database_already_linked",
        "This database is already connected to the application.",
        409,
      );
    throw error;
  }
  await audit(actor, "database.linked", "managed_database", input.databaseId, {
    applicationId: input.applicationId,
    environmentNames: input.environmentNames,
  });
  return { id };
}

async function linkForTeam(teamId: string, linkId: string) {
  const [rows] = await database().query<
    (RowDataPacket & { id: string; applicationId: string; databaseId: string })[]
  >(
    `SELECT BIN_TO_UUID(l.id) AS id,BIN_TO_UUID(l.application_id) AS applicationId,
            BIN_TO_UUID(l.managed_database_id) AS databaseId
     FROM application_database_links l JOIN managed_databases m ON m.id=l.managed_database_id
     WHERE l.id=UUID_TO_BIN(?) AND m.team_id=UUID_TO_BIN(?) LIMIT 1`,
    [linkId, teamId],
  );
  if (!rows[0])
    throw new DatabaseServiceError("link_not_found", "Database connection not found", 404);
  return rows[0];
}

export async function updateLink(
  actor: Actor,
  linkId: string,
  environmentNames: DatabaseEnvironmentNames,
) {
  const link = await linkForTeam(actor.teamId, linkId);
  assertNoConflicts(environmentNames, await otherLinkNames(link.applicationId, link.id));
  await database().execute(
    "UPDATE application_database_links SET environment_names=? WHERE id=UUID_TO_BIN(?)",
    [JSON.stringify(environmentNames), linkId],
  );
  await audit(actor, "database.link_updated", "managed_database", link.databaseId, {
    applicationId: link.applicationId,
    environmentNames,
  });
  return { applicationId: link.applicationId };
}

export async function unlinkDatabase(actor: Actor, linkId: string) {
  const link = await linkForTeam(actor.teamId, linkId);
  await database().execute("DELETE FROM application_database_links WHERE id=UUID_TO_BIN(?)", [
    linkId,
  ]);
  await audit(actor, "database.unlinked", "managed_database", link.databaseId, {
    applicationId: link.applicationId,
  });
  return { applicationId: link.applicationId };
}

/** Names only, for the application details view. Values are never returned. */
export async function applicationDatabaseLinks(applicationId: string) {
  const [rows] = await database().query<
    (RowDataPacket & {
      id: string;
      databaseId: string;
      name: string;
      status: string;
      environmentNames: string | Record<string, unknown>;
    })[]
  >(
    `SELECT BIN_TO_UUID(l.id) AS id,BIN_TO_UUID(m.id) AS databaseId,m.display_name AS name,
            m.status,l.environment_names AS environmentNames
     FROM application_database_links l JOIN managed_databases m ON m.id=l.managed_database_id
     WHERE l.application_id=UUID_TO_BIN(?) AND m.deleted_at IS NULL ORDER BY m.display_name`,
    [applicationId],
  );
  return rows.map((row) => ({
    id: row.id,
    databaseId: row.databaseId,
    name: row.name,
    status: row.status,
    environmentNames: parseStoredEnvironmentNames(row.environmentNames),
  }));
}

/** Environment the agent receives for every database linked to the application. */
export async function linkedDatabaseEnvironment(
  applicationId: string,
  db = database(),
) {
  const [rows] = await db.query<
    (RowDataPacket & {
      environmentNames: string | Record<string, unknown>;
      databaseName: string;
      username: string;
      encryptedPassword: Buffer | null;
      host: string;
      port: number;
      encryptedCa: Buffer | null;
    })[]
  >(
    `SELECT l.environment_names AS environmentNames,m.database_name AS databaseName,m.username,
            m.encrypted_password AS encryptedPassword,c.host,c.port,c.encrypted_ca AS encryptedCa
     FROM application_database_links l
     JOIN managed_databases m ON m.id=l.managed_database_id
     JOIN database_clusters c ON c.id=m.cluster_id
     WHERE l.application_id=UUID_TO_BIN(?) AND m.deleted_at IS NULL AND m.status='ready'
     ORDER BY l.created_at`,
    [applicationId],
  );
  const environment: Record<string, string> = {};
  for (const row of rows) {
    if (!row.encryptedPassword) continue;
    Object.assign(
      environment,
      databaseEnvironment(parseStoredEnvironmentNames(row.environmentNames), {
        host: row.host,
        port: Number(row.port),
        username: row.username,
        password: decryptSecret(row.encryptedPassword),
        database: row.databaseName,
        caPem: row.encryptedCa ? decryptSecret(row.encryptedCa) : null,
      }),
    );
  }
  return environment;
}

import mysql, { type Connection, type RowDataPacket } from "mysql2/promise";
import {
  grantDatabasePattern,
  grantsAreIsolated,
} from "./database-environment.js";

export type ClusterAdminAccess = {
  host: string;
  port: number;
  user: string;
  password: string;
  caPem: string | null;
};

export class ClusterAdminError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function adminConnection(access: ClusterAdminAccess) {
  try {
    return await mysql.createConnection({
      host: access.host,
      port: access.port,
      user: access.user,
      password: access.password,
      ssl: access.caPem
        ? { ca: access.caPem, rejectUnauthorized: true }
        : { rejectUnauthorized: true },
      connectTimeout: 10_000,
      multipleStatements: false,
    });
  } catch (error) {
    throw new ClusterAdminError(
      "database_cluster_unreachable",
      `Could not connect to the database cluster as its admin user (${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}). Check the cluster's trusted sources.`,
    );
  }
}

async function literalGrantNames(connection: Connection) {
  const [rows] = await connection.query<RowDataPacket[]>(
    "SELECT @@GLOBAL.partial_revokes AS partialRevokes",
  );
  return Number(rows[0]?.partialRevokes) === 1;
}

/** Connects as the new user to prove it can reach and use its database. */
async function probeUserAccess(
  access: ClusterAdminAccess,
  input: { databaseName: string; username: string; password: string },
) {
  let connection: Connection | undefined;
  try {
    connection = await mysql.createConnection({
      host: access.host,
      port: access.port,
      user: input.username,
      password: input.password,
      database: input.databaseName,
      ssl: access.caPem
        ? { ca: access.caPem, rejectUnauthorized: true }
        : { rejectUnauthorized: true },
      connectTimeout: 10_000,
    });
    await connection.query(
      "CREATE TABLE lh_access_probe (id INT PRIMARY KEY)",
    );
    await connection.query("DROP TABLE lh_access_probe");
  } catch (error) {
    throw new ClusterAdminError(
      "database_access_check_failed",
      `The new database user could not use its database (${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}), so it was removed.`,
    );
  } finally {
    await connection?.end().catch(() => undefined);
  }
}

/** Grants the user its own database only, replacing any earlier grant. */
export async function grantOwnDatabase(
  access: ClusterAdminAccess,
  input: { databaseName: string; username: string },
) {
  const connection = await adminConnection(access);
  try {
    const literal = await literalGrantNames(connection);
    for (const grant of await grantsFor(connection, input.username)) {
      const match = grant.match(/^GRANT .+ ON ([`"])(.+?)\1\.\* TO /i);
      if (match && match[2] !== grantDatabasePattern(input.databaseName, literal))
        await connection.query("REVOKE ALL PRIVILEGES ON ??.* FROM ?@'%'", [
          match[2],
          input.username,
        ]);
    }
    await connection.query("GRANT ALL PRIVILEGES ON ??.* TO ?@'%'", [
      grantDatabasePattern(input.databaseName, literal),
      input.username,
    ]);
    const grants = await grantsFor(connection, input.username);
    if (!grantsAreIsolated(grants, input.databaseName, literal))
      throw new ClusterAdminError(
        "database_isolation_failed",
        "The database user has access beyond its own database.",
      );
    return grants;
  } finally {
    await connection.end().catch(() => undefined);
  }
}

async function grantsFor(connection: Connection, username: string) {
  const [rows] = await connection.query<RowDataPacket[]>(
    "SHOW GRANTS FOR ?@'%'",
    [username],
  );
  return rows.map((row) => String(Object.values(row)[0]));
}

/**
 * Creates the database and a user that can reach only that database. If the
 * grants cannot be verified as isolated, everything created here is removed.
 */
export async function createIsolatedDatabase(
  access: ClusterAdminAccess,
  input: { databaseName: string; username: string; password: string },
) {
  const connection = await adminConnection(access);
  let createdDatabase = false;
  let createdUser = false;
  try {
    await connection.query(
      "CREATE DATABASE ?? CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci",
      [input.databaseName],
    );
    createdDatabase = true;
    await connection.query("CREATE USER ?@'%' IDENTIFIED BY ?", [
      input.username,
      input.password,
    ]);
    createdUser = true;
    const literal = await literalGrantNames(connection);
    await connection.query("GRANT ALL PRIVILEGES ON ??.* TO ?@'%'", [
      grantDatabasePattern(input.databaseName, literal),
      input.username,
    ]);
    const grants = await grantsFor(connection, input.username);
    if (!grantsAreIsolated(grants, input.databaseName, literal))
      throw new ClusterAdminError(
        "database_isolation_failed",
        "The new database user got broader access than its own database, so it was removed.",
      );
    await probeUserAccess(access, input);
  } catch (error) {
    if (createdUser)
      await connection
        .query("DROP USER IF EXISTS ?@'%'", [input.username])
        .catch(() => undefined);
    if (createdDatabase)
      await connection
        .query("DROP DATABASE IF EXISTS ??", [input.databaseName])
        .catch(() => undefined);
    if (error instanceof ClusterAdminError) throw error;
    throw new ClusterAdminError(
      "database_create_failed",
      `The cluster refused to create the database: ${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}`,
    );
  } finally {
    await connection.end().catch(() => undefined);
  }
}

export async function dropIsolatedDatabase(
  access: ClusterAdminAccess,
  input: { databaseName: string; username: string },
) {
  const connection = await adminConnection(access);
  try {
    await connection.query("DROP USER IF EXISTS ?@'%'", [input.username]);
    await connection.query("DROP DATABASE IF EXISTS ??", [input.databaseName]);
  } catch (error) {
    throw new ClusterAdminError(
      "database_delete_failed",
      `The cluster refused to delete the database: ${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}`,
    );
  } finally {
    await connection.end().catch(() => undefined);
  }
}

export async function resetDatabasePassword(
  access: ClusterAdminAccess,
  input: { username: string; password: string },
) {
  const connection = await adminConnection(access);
  try {
    await connection.query("ALTER USER ?@'%' IDENTIFIED BY ?", [
      input.username,
      input.password,
    ]);
  } catch (error) {
    throw new ClusterAdminError(
      "database_password_reset_failed",
      `The cluster refused to change the password: ${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}`,
    );
  } finally {
    await connection.end().catch(() => undefined);
  }
}

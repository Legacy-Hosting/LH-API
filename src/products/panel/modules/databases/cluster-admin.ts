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
    await connection.query("GRANT ALL PRIVILEGES ON ??.* TO ?@'%'", [
      grantDatabasePattern(input.databaseName),
      input.username,
    ]);
    const grants = await grantsFor(connection, input.username);
    if (!grantsAreIsolated(grants, input.databaseName))
      throw new ClusterAdminError(
        "database_isolation_failed",
        "The new database user got broader access than its own database, so it was removed.",
      );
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

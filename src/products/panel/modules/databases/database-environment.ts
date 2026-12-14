import { randomBytes } from "node:crypto";
import { z } from "zod";

export const DATABASE_ENVIRONMENT_FIELDS = [
  "host",
  "port",
  "username",
  "password",
  "database",
  "caBase64",
] as const;

export type DatabaseEnvironmentField =
  (typeof DATABASE_ENVIRONMENT_FIELDS)[number];
export type DatabaseEnvironmentNames = Record<DatabaseEnvironmentField, string>;

export const DEFAULT_DATABASE_ENVIRONMENT_NAMES: DatabaseEnvironmentNames = {
  host: "DB_HOST",
  port: "DB_PORT",
  username: "DB_USERNAME",
  password: "DB_PASSWORD",
  database: "DB_DATABASE",
  caBase64: "DB_CA_BASE64",
};

const RESERVED_NAMES = new Set(["PORT", "NODE_ENV", "PATH", "HOME"]);

const environmentName = z
  .string()
  .trim()
  .min(1)
  .max(191)
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]*$/,
    "Use letters, digits and underscores, not starting with a digit",
  )
  .refine((name) => !RESERVED_NAMES.has(name.toUpperCase()), {
    message: "This name is reserved by Legacy Hosting",
  })
  .refine((name) => !name.toUpperCase().startsWith("LH_PROCESS_"), {
    message: "LH_PROCESS_ names are reserved by Legacy Hosting",
  });

export const environmentNamesSchema = z
  .object({
    host: environmentName,
    port: environmentName,
    username: environmentName,
    password: environmentName,
    database: environmentName,
    caBase64: environmentName,
  })
  .partial()
  .transform((names) => ({ ...DEFAULT_DATABASE_ENVIRONMENT_NAMES, ...names }))
  .superRefine((names, context) => {
    const seen = new Map<string, string>();
    for (const field of DATABASE_ENVIRONMENT_FIELDS) {
      const name = names[field];
      const previous = seen.get(name);
      if (previous)
        context.addIssue({
          code: "custom",
          path: [field],
          message: `${name} is already used for ${previous}`,
        });
      seen.set(name, field);
    }
  });

/** Returns the names in `candidate` that another link on the app already uses. */
export function conflictingEnvironmentNames(
  candidate: DatabaseEnvironmentNames,
  otherLinks: DatabaseEnvironmentNames[],
) {
  const used = new Set(otherLinks.flatMap((names) => Object.values(names)));
  return Object.values(candidate).filter((name) => used.has(name));
}

export function parseStoredEnvironmentNames(
  value: string | Record<string, unknown> | null,
): DatabaseEnvironmentNames {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = {};
    }
  }
  const result = environmentNamesSchema.safeParse(parsed ?? {});
  return result.success ? result.data : { ...DEFAULT_DATABASE_ENVIRONMENT_NAMES };
}

export type DatabaseCredentials = {
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
  caPem: string | null;
};

export function databaseEnvironment(
  names: DatabaseEnvironmentNames,
  credentials: DatabaseCredentials,
) {
  return {
    [names.host]: credentials.host,
    [names.port]: String(credentials.port),
    [names.username]: credentials.username,
    [names.password]: credentials.password,
    [names.database]: credentials.database,
    [names.caBase64]: credentials.caPem
      ? Buffer.from(credentials.caPem, "utf8").toString("base64")
      : "",
  };
}

export const databaseNameInput = z
  .string()
  .trim()
  .toLowerCase()
  .min(2)
  .max(40)
  .regex(
    /^[a-z][a-z0-9_-]*$/,
    "Start with a letter and use letters, digits, - and _",
  );

/** MySQL database and user names derived from a customer-facing name. */
export function generatedDatabaseIdentity(
  name: string,
  suffix = randomBytes(3).toString("hex"),
) {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
  return {
    databaseName: `${slug.slice(0, 50)}_${suffix}`,
    username: `u_${slug.slice(0, 20)}_${suffix}`,
  };
}

export function generatedDatabasePassword() {
  const alphabet =
    "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = randomBytes(32);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

/**
 * `_` and `%` are wildcards in GRANT database names, so `a_b` would also match
 * `axb`, and the escaped form is used. With `partial_revokes` on (DigitalOcean
 * MySQL 8.4) names are literal, so escaping would grant a database named
 * `a\_b` instead.
 */
export function grantDatabasePattern(databaseName: string, literalNames = false) {
  if (literalNames) return databaseName;
  return databaseName.replace(/[_%]/g, (character) => `\\${character}`);
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when SHOW GRANTS output gives the user nothing beyond its own database. */
export function grantsAreIsolated(
  grants: string[],
  databaseName: string,
  literalNames = false,
) {
  // Identifiers are quoted with backticks, or double quotes under ANSI_QUOTES.
  const name = escapeRegExp(grantDatabasePattern(databaseName, literalNames));
  const own = new RegExp(
    `^GRANT [A-Z ,_]+ ON (?:\`${name}\`|"${name}")\\.\\* TO `,
    "i",
  );
  return grants.every(
    (grant) => own.test(grant) || /^GRANT USAGE ON \*\.\* TO /i.test(grant),
  );
}

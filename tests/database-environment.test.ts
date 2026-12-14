import assert from "node:assert/strict";
import { test } from "node:test";
import {
  conflictingEnvironmentNames,
  databaseEnvironment,
  databaseNameInput,
  DEFAULT_DATABASE_ENVIRONMENT_NAMES,
  environmentNamesSchema,
  generatedDatabaseIdentity,
  generatedDatabasePassword,
  grantDatabasePattern,
  grantsAreIsolated,
  parseStoredEnvironmentNames,
} from "../src/products/panel/modules/databases/database-environment.js";

test("environment names default and accept custom names", () => {
  assert.deepEqual(
    environmentNamesSchema.parse({}),
    DEFAULT_DATABASE_ENVIRONMENT_NAMES,
  );
  const custom = environmentNamesSchema.parse({
    host: "MYSQL_HOST",
    caBase64: "MYSQL_CA",
  });
  assert.equal(custom.host, "MYSQL_HOST");
  assert.equal(custom.caBase64, "MYSQL_CA");
  assert.equal(custom.password, "DB_PASSWORD");
});

test("environment names reject reserved, invalid and duplicate names", () => {
  assert.equal(environmentNamesSchema.safeParse({ port: "PORT" }).success, false);
  assert.equal(
    environmentNamesSchema.safeParse({ host: "LH_PROCESS_WEB_HOST" }).success,
    false,
  );
  assert.equal(environmentNamesSchema.safeParse({ host: "1HOST" }).success, false);
  assert.equal(environmentNamesSchema.safeParse({ host: "DB-HOST" }).success, false);
  assert.equal(
    environmentNamesSchema.safeParse({ host: "DB_X", port: "DB_X" }).success,
    false,
  );
});

test("conflicting names across links on one application are reported", () => {
  const second = environmentNamesSchema.parse({ host: "CACHE_HOST" });
  assert.deepEqual(
    conflictingEnvironmentNames(second, [DEFAULT_DATABASE_ENVIRONMENT_NAMES]).sort(),
    ["DB_CA_BASE64", "DB_DATABASE", "DB_PASSWORD", "DB_PORT", "DB_USERNAME"],
  );
});

test("stored names fall back to defaults when unreadable", () => {
  assert.deepEqual(parseStoredEnvironmentNames("not json"), DEFAULT_DATABASE_ENVIRONMENT_NAMES);
  assert.equal(parseStoredEnvironmentNames('{"host":"H"}').host, "H");
});

test("database environment carries every value and the CA as base64", () => {
  const pem = "-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----\n";
  const environment = databaseEnvironment(DEFAULT_DATABASE_ENVIRONMENT_NAMES, {
    host: "db.example.test",
    port: 25060,
    username: "u_app_abc123",
    password: "secret",
    database: "app_abc123",
    caPem: pem,
  });
  assert.deepEqual(environment, {
    DB_HOST: "db.example.test",
    DB_PORT: "25060",
    DB_USERNAME: "u_app_abc123",
    DB_PASSWORD: "secret",
    DB_DATABASE: "app_abc123",
    DB_CA_BASE64: Buffer.from(pem).toString("base64"),
  });
});

test("generated identities fit MySQL limits", () => {
  const identity = generatedDatabaseIdentity(
    "a-very-long-database-name-for-testing-limits",
    "abc123",
  );
  assert.ok(identity.username.length <= 32);
  assert.ok(identity.databaseName.length <= 64);
  assert.match(identity.databaseName, /^[a-z0-9_]+$/);
  assert.match(identity.username, /^u_[a-z0-9_]+_abc123$/);
  assert.equal(databaseNameInput.safeParse("Min-App").success, true);
  assert.equal(databaseNameInput.safeParse("1app").success, false);
  const password = generatedDatabasePassword();
  assert.equal(password.length, 32);
  assert.match(password, /^[A-Za-z0-9]+$/);
});

test("grants escape wildcards and isolation check rejects global grants", () => {
  assert.equal(grantDatabasePattern("my_db_abc"), "my\\_db\\_abc");
  const user = "`u_my_abc`@`%`";
  assert.equal(
    grantsAreIsolated(
      [
        `GRANT USAGE ON *.* TO ${user}`,
        `GRANT ALL PRIVILEGES ON \`my\\_db\\_abc\`.* TO ${user}`,
      ],
      "my_db_abc",
    ),
    true,
  );
  assert.equal(
    grantsAreIsolated(
      [`GRANT SELECT, INSERT ON *.* TO ${user}`],
      "my_db_abc",
    ),
    false,
  );
  // DigitalOcean clusters run with ANSI_QUOTES.
  assert.equal(
    grantsAreIsolated(
      [
        'GRANT USAGE ON *.* TO "u_my_abc"@"%"',
        'GRANT ALL PRIVILEGES ON "my\\_db\\_abc".* TO "u_my_abc"@"%"',
      ],
      "my_db_abc",
    ),
    true,
  );
  // With partial_revokes on, names are literal and must not be escaped.
  assert.equal(grantDatabasePattern("my_db_abc", true), "my_db_abc");
  assert.equal(
    grantsAreIsolated(
      ['GRANT ALL PRIVILEGES ON "my_db_abc".* TO "u_my_abc"@"%"'],
      "my_db_abc",
      true,
    ),
    true,
  );
  assert.equal(
    grantsAreIsolated(
      ['GRANT ALL PRIVILEGES ON "my\\_db\\_abc".* TO "u_my_abc"@"%"'],
      "my_db_abc",
      true,
    ),
    false,
  );
  // An unescaped grant would also match other databases.
  assert.equal(
    grantsAreIsolated([`GRANT ALL PRIVILEGES ON \`my_db_abc\`.* TO ${user}`], "my_db_abc"),
    false,
  );
  assert.equal(
    grantsAreIsolated([`GRANT ALL PRIVILEGES ON \`other\`.* TO ${user}`], "my_db_abc"),
    false,
  );
});

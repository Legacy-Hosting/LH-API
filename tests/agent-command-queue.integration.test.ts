import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import type { RowDataPacket } from "mysql2";
import { closeDatabase, database } from "../src/core/database/mysql.js";
import {
  claimAgentCommand,
  completeAgentCommand,
  type CommandDependencies,
} from "../src/products/panel/modules/agent/agent-command.service.js";
import { MAX_DELIVERY_ATTEMPTS } from "../src/products/panel/modules/agent/command-lifecycle.js";
import { CloudflareIntegrationError } from "../src/shared/modules/integrations/cloudflare-errors.js";
import { setLogSink } from "../src/shared/observability/log.js";
import { queueCertificateWork } from "../src/workers/certificate-scheduler.js";

// Runs against the disposable MySQL 8 service in CI (migrated by `pnpm db:migrate`).
// It refuses to run against anything but a local test database. No Cloudflare
// or ACME call is ever made: Cloudflare access is a fake.
const url = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
const enabled =
  process.env.NODE_ENV === "test" &&
  url !== null &&
  ["127.0.0.1", "localhost"].includes(url.hostname);

setLogSink(() => undefined);
after(async () => {
  setLogSink(null);
  await closeDatabase();
});

type Fixture = Awaited<ReturnType<typeof createFixture>>;

async function createFixture(options: { heartbeatAgeSeconds?: number } = {}) {
  const suffix = randomUUID().slice(0, 8);
  const ids = {
    user: randomUUID(),
    team: randomUUID(),
    node: randomUUID(),
    integration: randomUUID(),
    domain: randomUUID(),
    application: randomUUID(),
    process: randomUUID(),
    hostname: `cert-${suffix}.queue.example.test`,
    rootDomain: "queue.example.test",
  };
  const db = database();
  await db.execute(
    "INSERT INTO users (id,email,display_name,status) VALUES (UUID_TO_BIN(?),?,'Queue Test','active')",
    [ids.user, `queue-${suffix}@example.invalid`],
  );
  await db.execute("INSERT INTO teams (id,name,slug) VALUES (UUID_TO_BIN(?),'Queue Test',?)", [
    ids.team,
    `queue-test-${suffix}`,
  ]);
  await db.execute(
    `INSERT INTO nodes (id,team_id,name,public_fqdn,public_ip,cname_target,status,agent_mode,last_heartbeat_at)
     VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),?,'node.queue.example.test','198.18.0.20',
             'node.queue.example.test','online','hosting-node',CURRENT_TIMESTAMP(3)-INTERVAL ? SECOND)`,
    [ids.node, ids.team, `queue-node-${suffix}`, options.heartbeatAgeSeconds ?? 10],
  );
  await db.execute(
    `INSERT INTO integrations (id,team_id,provider,external_account_id,display_name,encrypted_credentials)
     VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),'cloudflare',?,'Queue Cloudflare',?)`,
    [ids.integration, ids.team, `acct-${suffix}`, Buffer.alloc(40)],
  );
  await db.execute(
    `INSERT INTO integration_resources (id,integration_id,resource_type,external_resource_id,display_name,enabled)
     VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),'zone',?,?,TRUE)`,
    [randomUUID(), ids.integration, `zone-${suffix}`, ids.rootDomain],
  );
  await db.execute(
    `INSERT INTO domains (id,team_id,hostname,root_domain,dns_target,status,proxy_status)
     VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),?,?,'node.queue.example.test','active','configuring')`,
    [ids.domain, ids.team, ids.hostname, ids.rootDomain],
  );
  await db.execute(
    `INSERT INTO applications (id,team_id,node_id,domain_id,name,storage_path,pm2_process_name,internal_port,status)
     VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),?,?,?,3100,'running')`,
    [ids.application, ids.team, ids.node, ids.domain, `queue-${suffix}`, `/home/${ids.hostname}/app`, `queue-${suffix}`],
  );
  await db.execute(
    `INSERT INTO application_domains (application_id,domain_id,is_primary,routing_mode)
     VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),TRUE,'shared')`,
    [ids.application, ids.domain],
  );
  await db.execute(
    `INSERT INTO application_processes (id,application_id,node_id,domain_id,name,pm2_process_name,process_type,
       executable,arguments,internal_port,is_primary,is_public,routes)
     VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),'web',?,'web','node',
       JSON_ARRAY('server.js'),3100,TRUE,TRUE,JSON_ARRAY('/'))`,
    [ids.process, ids.application, ids.node, ids.domain, `queue-${suffix}-web`],
  );
  return ids;
}

async function cleanup(ids: Fixture) {
  const db = database();
  for (const [sql, id] of [
    ["DELETE FROM node_commands WHERE node_id=UUID_TO_BIN(?)", ids.node],
    ["DELETE FROM applications WHERE id=UUID_TO_BIN(?)", ids.application],
    ["DELETE FROM domains WHERE id=UUID_TO_BIN(?)", ids.domain],
    ["DELETE FROM nodes WHERE id=UUID_TO_BIN(?)", ids.node],
    ["DELETE FROM integrations WHERE id=UUID_TO_BIN(?)", ids.integration],
    ["DELETE FROM notifications WHERE team_id=UUID_TO_BIN(?)", ids.team],
    ["DELETE FROM audit_events WHERE team_id=UUID_TO_BIN(?)", ids.team],
    ["DELETE FROM teams WHERE id=UUID_TO_BIN(?)", ids.team],
    ["DELETE FROM users WHERE id=UUID_TO_BIN(?)", ids.user],
  ] as const)
    await db.execute(sql, [id]).catch(() => undefined);
}

async function queueCommand(
  nodeId: string,
  applicationId: string,
  type: "stop" | "restart" | "logs",
  ageSeconds: number,
) {
  const id = randomUUID();
  await database().execute(
    `INSERT INTO node_commands (id,node_id,application_id,command_type,payload,created_at)
     VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),?,?,CURRENT_TIMESTAMP(3)-INTERVAL ? SECOND)`,
    [id, nodeId, applicationId, type, JSON.stringify(type === "logs" ? { lines: 50 } : {}), ageSeconds],
  );
  return id;
}

async function queueCertificate(ids: Fixture) {
  const id = randomUUID();
  await database().execute(
    `INSERT INTO node_commands (id,node_id,application_id,command_type,payload)
     VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),'configure_proxy',?)`,
    [
      id,
      ids.node,
      ids.application,
      JSON.stringify({
        domainId: ids.domain,
        hostname: ids.hostname,
        rootDomain: ids.rootDomain,
        routes: [{ prefix: "/", port: 3100, processName: "web" }],
      }),
    ],
  );
  return id;
}

async function command(id: string) {
  const [rows] = await database().query<RowDataPacket[]>(
    `SELECT status,attempts,preparation_attempts AS preparationAttempts,last_error_code AS lastErrorCode,
            output,delivered_at IS NOT NULL AS delivered,
            available_at>CURRENT_TIMESTAMP(3) AS backoff
     FROM node_commands WHERE id=UUID_TO_BIN(?)`,
    [id],
  );
  return rows[0]!;
}

async function domain(ids: Fixture) {
  const [rows] = await database().query<RowDataPacket[]>(
    `SELECT status,proxy_status AS proxyStatus,last_error AS lastError,
            certificate_error_code AS errorCode,certificate_expires_at AS expiresAt,
            certificate_renewed_at AS renewedAt,certificate_retry_at>CURRENT_TIMESTAMP(3) AS backoff
     FROM domains WHERE id=UUID_TO_BIN(?)`,
    [ids.domain],
  );
  return rows[0]!;
}

function dependencies(
  access: CommandDependencies["cloudflareAccessForZone"] = async () => ({
    integrationId: "x",
    zoneId: "zone",
    accessToken: "fake-cloudflare-token",
  }),
): CommandDependencies {
  return {
    database,
    cloudflareAccessForZone: access,
    createGitHubInstallationToken: async () => {
      throw new Error("not used");
    },
    acmeEmail: () => "acme@example.invalid",
  };
}

test("agent command queue on MySQL", { skip: !enabled }, async (t) => {
  await t.test("normal claim delivers a prepared command with TLS credentials", async () => {
    const ids = await createFixture();
    try {
      const id = await queueCertificate(ids);
      const claimed = await claimAgentCommand(ids.node, dependencies());
      assert.equal(claimed?.id, id);
      assert.equal(claimed?.application?.tls?.cloudflareToken, "fake-cloudflare-token");
      const row = await command(id);
      assert.equal(row.status, "leased");
      assert.equal(Number(row.attempts), 1);
      assert.equal(Number(row.delivered), 1);
    } finally {
      await cleanup(ids);
    }
  });

  await t.test("a deploy waits until the application's proxy and certificate command is done", async () => {
    const ids = await createFixture();
    try {
      const deployId = randomUUID();
      await database().execute(
        `INSERT INTO node_commands (id,node_id,application_id,command_type,payload,created_at)
         VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),'deploy',JSON_OBJECT(),CURRENT_TIMESTAMP(3)-INTERVAL 5 SECOND)`,
        [deployId, ids.node, ids.application],
      );
      const proxyId = await queueCertificate(ids);
      const claimed = await claimAgentCommand(ids.node, dependencies());
      assert.equal(claimed?.id, proxyId);
      assert.equal(await claimAgentCommand(ids.node, dependencies()), null);
      assert.equal((await command(deployId)).status, "queued");
    } finally {
      await cleanup(ids);
    }
  });

  await t.test("two concurrent claims never hand out the same command", async () => {
    const ids = await createFixture();
    try {
      await queueCertificate(ids);
      const results = await Promise.all([
        claimAgentCommand(ids.node, dependencies()),
        claimAgentCommand(ids.node, dependencies()),
      ]);
      assert.equal(results.filter(Boolean).length, 1);
    } finally {
      await cleanup(ids);
    }
  });

  await t.test("different applications on one node run in parallel, one command per application", async () => {
    const first = await createFixture();
    const second = await createFixture();
    try {
      await database().execute(
        "UPDATE applications SET node_id=UUID_TO_BIN(?),internal_port=3101 WHERE id=UUID_TO_BIN(?)",
        [first.node, second.application],
      );
      const firstStop = await queueCommand(first.node, first.application, "stop", 30);
      const firstRestart = await queueCommand(first.node, first.application, "restart", 20);
      const secondStop = await queueCommand(first.node, second.application, "stop", 10);
      const logs = await queueCommand(first.node, first.application, "logs", 5);

      // Concurrent claims from one node: each application gets exactly one command.
      const claimed = await Promise.all([
        claimAgentCommand(first.node, dependencies()),
        claimAgentCommand(first.node, dependencies()),
      ]);
      assert.deepEqual(
        claimed.map((item) => item?.id).sort(),
        [firstStop, secondStop].sort(),
      );
      // The first application's restart waits for its stop; a log snapshot does not.
      assert.equal((await claimAgentCommand(first.node, dependencies()))?.id, logs);
      assert.equal(await claimAgentCommand(first.node, dependencies()), null);
      assert.equal((await command(firstRestart)).status, "queued");

      const stop = claimed.find((item) => item?.id === firstStop)!;
      await completeAgentCommand(first.node, {
        commandId: firstStop,
        leaseToken: stop.leaseToken,
        succeeded: true,
        output: "stopped",
      });
      assert.equal((await claimAgentCommand(first.node, dependencies()))?.id, firstRestart);
    } finally {
      await database()
        .execute("DELETE FROM node_commands WHERE node_id=UUID_TO_BIN(?)", [first.node])
        .catch(() => undefined);
      await cleanup(second);
      await cleanup(first);
    }
  });

  await t.test("certificate commands on one node run one at a time", async () => {
    const first = await createFixture();
    const second = await createFixture();
    try {
      await database().execute(
        "UPDATE applications SET node_id=UUID_TO_BIN(?),internal_port=3101 WHERE id=UUID_TO_BIN(?)",
        [first.node, second.application],
      );
      const firstProxy = await queueCertificate(first);
      const secondProxy = randomUUID();
      await database().execute(
        `INSERT INTO node_commands (id,node_id,application_id,command_type,payload)
         VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),'configure_proxy',?)`,
        [
          secondProxy,
          first.node,
          second.application,
          JSON.stringify({ domainId: second.domain, hostname: second.hostname, rootDomain: second.rootDomain }),
        ],
      );
      const stop = await queueCommand(first.node, second.application, "stop", -1);
      const claimed = await claimAgentCommand(first.node, dependencies());
      assert.ok(claimed && [firstProxy, secondProxy].includes(claimed.id));
      const waiting = claimed.id === firstProxy ? secondProxy : firstProxy;
      // The other certificate command waits; other work on the node does not.
      assert.equal((await claimAgentCommand(first.node, dependencies()))?.id, stop);
      assert.equal(await claimAgentCommand(first.node, dependencies()), null);
      assert.equal((await command(waiting)).status, "queued");
    } finally {
      await database()
        .execute("DELETE FROM node_commands WHERE node_id=UUID_TO_BIN(?)", [first.node])
        .catch(() => undefined);
      await cleanup(second);
      await cleanup(first);
    }
  });

  await t.test("complete requires a valid lease token and stores certificate metadata", async () => {
    const ids = await createFixture();
    try {
      const id = await queueCertificate(ids);
      const claimed = await claimAgentCommand(ids.node, dependencies());
      assert.ok(claimed);
      await assert.rejects(
        completeAgentCommand(ids.node, {
          commandId: id,
          leaseToken: "x".repeat(43),
          succeeded: true,
        }),
        /invalid_or_expired_command_lease/,
      );
      assert.equal((await command(id)).status, "leased");
      const expiresAt = new Date(Date.now() + 89 * 86_400_000);
      await completeAgentCommand(ids.node, {
        commandId: id,
        leaseToken: claimed.leaseToken,
        succeeded: true,
        output: "ok",
        metadata: { certificateExpiresAt: expiresAt.toISOString() },
      });
      assert.equal((await command(id)).status, "succeeded");
      const state = await domain(ids);
      assert.equal(state.proxyStatus, "active");
      assert.equal(state.lastError, null);
      assert.equal((state.expiresAt as Date).toISOString().slice(0, 19), expiresAt.toISOString().slice(0, 19));
      assert.ok(state.renewedAt);
      // A second result with the now-consumed lease is rejected.
      await assert.rejects(
        completeAgentCommand(ids.node, { commandId: id, leaseToken: claimed.leaseToken, succeeded: false }),
        /invalid_or_expired_command_lease/,
      );
    } finally {
      await cleanup(ids);
    }
  });

  await t.test("a revoked Cloudflare grant fails preparation instead of leaving a lease", async () => {
    const ids = await createFixture();
    try {
      const id = await queueCertificate(ids);
      const claimed = await claimAgentCommand(
        ids.node,
        dependencies(async () => {
          throw new CloudflareIntegrationError("reauthorization_required", "invalid_grant", "Reconnect Cloudflare");
        }),
      );
      assert.equal(claimed, null);
      const row = await command(id);
      assert.equal(row.status, "failed");
      assert.equal(Number(row.attempts), 0);
      assert.equal(row.lastErrorCode, "cloudflare_reauthorization_required");
      assert.match(String(row.output), /Reconnect Cloudflare/);
      const state = await domain(ids);
      assert.equal(state.proxyStatus, "error");
      assert.equal(state.errorCode, "cloudflare_reauthorization_required");
      assert.equal(Number(state.backoff), 1);
    } finally {
      await cleanup(ids);
    }
  });

  await t.test("a temporary preparation failure is re-queued with backoff", async () => {
    const ids = await createFixture();
    try {
      const id = await queueCertificate(ids);
      const failing = dependencies(async () => {
        throw new CloudflareIntegrationError("temporary", "http_503", "unavailable");
      });
      assert.equal(await claimAgentCommand(ids.node, failing), null);
      const row = await command(id);
      assert.equal(row.status, "queued");
      assert.equal(Number(row.attempts), 0);
      assert.equal(Number(row.preparationAttempts), 1);
      assert.equal(Number(row.backoff), 1);
      // Not claimable until the backoff passes, even with a healthy dependency.
      assert.equal(await claimAgentCommand(ids.node, dependencies()), null);
      await database().execute(
        "UPDATE node_commands SET available_at=CURRENT_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=UUID_TO_BIN(?)",
        [id],
      );
      assert.equal((await claimAgentCommand(ids.node, dependencies()))?.id, id);
    } finally {
      await cleanup(ids);
    }
  });

  await t.test("lease expiry retries, then fails permanently after the maximum", async () => {
    const ids = await createFixture();
    try {
      const id = await queueCertificate(ids);
      assert.ok(await claimAgentCommand(ids.node, dependencies()));
      await database().execute(
        "UPDATE node_commands SET lease_expires_at=CURRENT_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=UUID_TO_BIN(?)",
        [id],
      );
      assert.equal(await claimAgentCommand(ids.node, dependencies()), null);
      let row = await command(id);
      assert.equal(row.status, "queued");
      assert.equal(Number(row.backoff), 1);

      await database().execute(
        `UPDATE node_commands SET status='leased',delivered_at=CURRENT_TIMESTAMP(3),attempts=?,
           lease_token_hash=UNHEX(SHA2('expired',256)),lease_expires_at=CURRENT_TIMESTAMP(3)-INTERVAL 1 SECOND
         WHERE id=UUID_TO_BIN(?)`,
        [MAX_DELIVERY_ATTEMPTS, id],
      );
      assert.equal(await claimAgentCommand(ids.node, dependencies()), null);
      row = await command(id);
      assert.equal(row.status, "failed");
      assert.match(String(row.output), /Command lease expired too many times/);
      assert.equal((await domain(ids)).errorCode, "lease_expired");
    } finally {
      await cleanup(ids);
    }
  });

  await t.test("the scheduler queues once per domain and never duplicates", async () => {
    const ids = await createFixture();
    try {
      const options = { renewalDays: 30, batchSize: 100 };
      const first = await queueCertificateWork(database(), options);
      assert.ok(first.queued.some((item) => item.domainId === ids.domain));
      const second = await queueCertificateWork(database(), options);
      assert.equal(second.queued.some((item) => item.domainId === ids.domain), false);
      const [rows] = await database().query<RowDataPacket[]>(
        "SELECT COUNT(*) AS total FROM node_commands WHERE domain_ref=? AND status IN ('queued','leased')",
        [ids.domain],
      );
      assert.equal(Number(rows[0]!.total), 1);
    } finally {
      await cleanup(ids);
    }
  });

  await t.test("the scheduler records reauthorization and skips offline agents", async () => {
    const revoked = await createFixture();
    const offline = await createFixture({ heartbeatAgeSeconds: 3_600 });
    try {
      await database().execute(
        "UPDATE integrations SET auth_status='reauthorization_required' WHERE id=UUID_TO_BIN(?)",
        [revoked.integration],
      );
      const summary = await queueCertificateWork(database(), { renewalDays: 30, batchSize: 100 });
      assert.ok(summary.skipped.some((item) => item.domainId === revoked.domain && item.reason === "cloudflare_reauthorization_required"));
      assert.ok(summary.skipped.some((item) => item.domainId === offline.domain && item.reason === "agent_offline"));
      assert.equal((await domain(revoked)).errorCode, "cloudflare_reauthorization_required");
      const offlineState = await domain(offline);
      assert.equal(offlineState.proxyStatus, "configuring");
      assert.equal(offlineState.errorCode, null);
      const [rows] = await database().query<RowDataPacket[]>(
        "SELECT COUNT(*) AS total FROM node_commands WHERE domain_ref IN (?,?)",
        [revoked.domain, offline.domain],
      );
      assert.equal(Number(rows[0]!.total), 0);
    } finally {
      await cleanup(revoked);
      await cleanup(offline);
    }
  });

  await t.test("an ACME failure reported by the agent backs off and keeps metadata untouched", async () => {
    const ids = await createFixture();
    try {
      const id = await queueCertificate(ids);
      const claimed = await claimAgentCommand(ids.node, dependencies());
      assert.ok(claimed);
      await completeAgentCommand(ids.node, {
        commandId: id,
        leaseToken: claimed.leaseToken,
        succeeded: false,
        output: "certbot failed: urn:ietf:params:acme:error:rateLimited",
      });
      const state = await domain(ids);
      assert.equal(state.proxyStatus, "error");
      assert.equal(state.errorCode, "acme_failed");
      assert.equal(state.expiresAt, null);
      assert.equal(state.renewedAt, null);
      assert.equal(Number(state.backoff), 1);
    } finally {
      await cleanup(ids);
    }
  });
});

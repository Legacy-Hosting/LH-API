import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "mysql2/promise";
import { removeDeletedApplicationDomains } from "../src/products/panel/modules/agent/agent-command.service.js";

function fakePool(domains: Array<{ id: string; rootDomain: string; providerRecordId: string | null }>) {
  const statements: string[] = [];
  const execute = async (sql: string) => {
    statements.push(sql);
    return [{ affectedRows: 1 }, []];
  };
  const connection = {
    beginTransaction: async () => {},
    commit: async () => statements.push("COMMIT"),
    rollback: async () => statements.push("ROLLBACK"),
    release: () => {},
    execute,
  };
  const pool = {
    query: async () => [domains, []],
    execute,
    getConnection: async () => connection,
  } as unknown as Pool;
  return { pool, statements };
}

test("a deleted application's domains are removed from Cloudflare and the database", async () => {
  const { pool, statements } = fakePool([
    { id: "d1", rootDomain: "example.com", providerRecordId: "rec-1" },
    { id: "d2", rootDomain: "example.com", providerRecordId: null },
  ]);
  const removed: string[] = [];
  await removeDeletedApplicationDomains(pool, "team", "app", async (_team, _zone, record) => {
    removed.push(record);
  });
  assert.deepEqual(removed, ["rec-1"]);
  assert.equal(statements.filter((sql) => sql.startsWith("DELETE FROM domains")).length, 2);
  assert.equal(statements.filter((sql) => sql === "COMMIT").length, 2);
});

test("a domain whose DNS record cannot be removed is kept in the error state", async () => {
  const { pool, statements } = fakePool([{ id: "d1", rootDomain: "example.com", providerRecordId: "rec-1" }]);
  await removeDeletedApplicationDomains(pool, "team", "app", async () => {
    throw new Error("cloudflare_unavailable");
  });
  assert.equal(statements.some((sql) => sql.startsWith("DELETE FROM domains")), false);
  assert.equal(statements.some((sql) => sql.includes("status='error'")), true);
});

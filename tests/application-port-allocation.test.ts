import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { duplicateEntryError } from "../src/products/panel/modules/applications/application.routes.js";

const duplicate = (key: string) => ({
  code: "ER_DUP_ENTRY",
  sqlMessage: `Duplicate entry 'x-3011' for key 'applications.${key}'`,
});

test("port collisions are not reported as a name or hostname conflict", () => {
  assert.equal(duplicateEntryError(duplicate("uq_application_node_port")), "node_port_conflict");
  assert.equal(duplicateEntryError(duplicate("uq_process_node_port")), "node_port_conflict");
  assert.equal(duplicateEntryError(duplicate("uq_domain_hostname")), "application_or_domain_exists");
  assert.equal(duplicateEntryError(new Error("other")), null);
});

test("port allocation counts soft-deleted applications that still hold a port", () => {
  const source = readFileSync(
    new URL("../src/products/panel/modules/applications/application.service.ts", import.meta.url),
    "utf8",
  );
  const portQueries = [...source.matchAll(/`SELECT a?\.?internal_port AS internalPort FROM applications[\s\S]*?`/g)].map((m) => m[0]);
  assert.equal(portQueries.length, 2);
  for (const query of portQueries) assert.doesNotMatch(query, /deleted_at/);
});

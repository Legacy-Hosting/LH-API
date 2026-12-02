import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import {
  certificateAdminRoutes,
  type CertificateAdminDependencies,
} from "../src/products/panel/modules/certificates/certificate-admin.routes.js";
import type { SchedulerSummary } from "../src/workers/certificate-scheduler.js";

function summary(dryRun: boolean): SchedulerSummary {
  return {
    correlationId: "corr-1",
    dryRun,
    considered: 2,
    queued: [{ domainId: "d1", hostname: "tg.example.test", commandType: "renew_certificate" }],
    skipped: [{ domainId: "d2", hostname: "x.example.test", reason: "agent_offline" }],
  };
}

async function build(isPlatformAdmin: boolean, overrides: Partial<CertificateAdminDependencies> = {}) {
  const calls: { runs: boolean[]; recorded: number } = { runs: [], recorded: 0 };
  const deps: CertificateAdminDependencies = {
    runScheduler: async (dryRun) => {
      calls.runs.push(dryRun);
      return summary(dryRun);
    },
    listDomains: async () => [],
    recordRun: async () => {
      calls.recorded += 1;
    },
    ...overrides,
  };
  const app = Fastify();
  app.addHook("preHandler", async (request) => {
    Object.assign(request, {
      sessionUser: { id: "u1", email: "a@example.test", displayName: "A", isPlatformAdmin },
      teamContext: { id: "t1" },
    });
  });
  await app.register(certificateAdminRoutes(deps));
  return { app, calls };
}

test("certificate admin endpoints require a platform administrator", async () => {
  const { app, calls } = await build(false);
  try {
    const preview = await app.inject({ method: "GET", url: "/certificates/scheduler" });
    const run = await app.inject({ method: "POST", url: "/certificates/scheduler/run" });
    assert.equal(preview.statusCode, 403);
    assert.equal(run.statusCode, 403);
    assert.deepEqual(calls.runs, []);
  } finally {
    await app.close();
  }
});

test("preview is a dry run and never writes", async () => {
  const { app, calls } = await build(true);
  try {
    const response = await app.inject({ method: "GET", url: "/certificates/scheduler" });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(calls.runs, [true]);
    assert.equal(calls.recorded, 0);
    assert.equal(response.json().data.preview.dryRun, true);
  } finally {
    await app.close();
  }
});

test("manual run executes one real pass and is audited", async () => {
  const { app, calls } = await build(true);
  try {
    const response = await app.inject({ method: "POST", url: "/certificates/scheduler/run" });
    assert.equal(response.statusCode, 202);
    assert.deepEqual(calls.runs, [false]);
    assert.equal(calls.recorded, 1);
    assert.equal(response.json().data.queued[0].hostname, "tg.example.test");
  } finally {
    await app.close();
  }
});

test("a concurrent manual run is rejected instead of doubling work", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { app, calls } = await build(true, {
    runScheduler: async (dryRun) => {
      calls.runs.push(dryRun);
      await gate;
      return summary(dryRun);
    },
  });
  try {
    const first = app.inject({ method: "POST", url: "/certificates/scheduler/run" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await app.inject({ method: "POST", url: "/certificates/scheduler/run" });
    assert.equal(second.statusCode, 409);
    release();
    assert.equal((await first).statusCode, 202);
    assert.equal(calls.runs.length, 1);
  } finally {
    await app.close();
  }
});

test("an audit failure does not hide a completed run", async () => {
  const { app } = await build(true, {
    recordRun: async () => {
      throw new Error("db down");
    },
  });
  try {
    const response = await app.inject({ method: "POST", url: "/certificates/scheduler/run" });
    assert.equal(response.statusCode, 202);
  } finally {
    await app.close();
  }
});

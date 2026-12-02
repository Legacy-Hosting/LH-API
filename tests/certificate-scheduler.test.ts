import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGENT_ONLINE_WINDOW_MS,
  planCertificateWork,
  type CertificateCandidate,
} from "../src/workers/certificate-scheduler.js";
import { REAUTHORIZATION_MESSAGE } from "../src/shared/modules/integrations/cloudflare-errors.js";

const NOW = Date.parse("2026-12-02T10:00:00.000Z");

function candidate(overrides: Partial<CertificateCandidate> = {}): CertificateCandidate {
  return {
    applicationId: "00000000-0000-4000-8000-000000000001",
    domainId: "00000000-0000-4000-8000-000000000002",
    nodeId: "00000000-0000-4000-8000-000000000003",
    teamId: "00000000-0000-4000-8000-000000000004",
    hostname: "app.example.test",
    rootDomain: "example.test",
    proxyStatus: "configuring",
    certificateExpiresAt: null,
    nodeAgentMode: "hosting-node",
    nodeLastHeartbeatAt: new Date(NOW - 30_000),
    integrationAuthStatus: "connected",
    routes: [{ prefix: "/", port: 3000, processName: "web" }],
    ...overrides,
  };
}

test("a domain without a certificate gets configure_proxy", () => {
  assert.deepEqual(planCertificateWork(candidate(), NOW), {
    action: "queue",
    commandType: "configure_proxy",
    markConfiguring: true,
  });
});

test("a normal renewal keeps a working domain active", () => {
  assert.deepEqual(
    planCertificateWork(
      candidate({ proxyStatus: "active", certificateExpiresAt: new Date(NOW + 5 * 86_400_000) }),
      NOW,
    ),
    { action: "queue", commandType: "renew_certificate", markConfiguring: false },
  );
});

test("revoked Cloudflare OAuth is recorded as user action, not queued", () => {
  const plan = planCertificateWork(candidate({ integrationAuthStatus: "reauthorization_required" }), NOW);
  assert.equal(plan.action, "skip");
  if (plan.action === "skip") {
    assert.equal(plan.reason, "cloudflare_reauthorization_required");
    assert.equal(plan.failure?.reauthorizationRequired, true);
    assert.equal(plan.failure?.message, REAUTHORIZATION_MESSAGE);
  }
});

test("a zone that is no longer connected is recorded as an error", () => {
  const plan = planCertificateWork(candidate({ integrationAuthStatus: null }), NOW);
  assert.equal(plan.action === "skip" && plan.failure?.code, "cloudflare_zone_not_connected");
});

test("an offline or monitor-only agent is skipped without touching the domain", () => {
  for (const overrides of [
    { nodeLastHeartbeatAt: new Date(NOW - AGENT_ONLINE_WINDOW_MS - 1) },
    { nodeLastHeartbeatAt: null },
    { nodeAgentMode: "monitor-only" },
  ]) {
    assert.deepEqual(planCertificateWork(candidate(overrides), NOW), {
      action: "skip",
      reason: "agent_offline",
      failure: null,
    });
  }
});

test("a domain without a public route is not queued (the agent could not install it)", () => {
  assert.deepEqual(planCertificateWork(candidate({ routes: [] }), NOW), {
    action: "skip",
    reason: "no_public_routes",
    failure: null,
  });
});

test("OAuth problems are reported before transient agent problems", () => {
  const plan = planCertificateWork(
    candidate({ integrationAuthStatus: "reauthorization_required", nodeLastHeartbeatAt: null }),
    NOW,
  );
  assert.equal(plan.action === "skip" && plan.reason, "cloudflare_reauthorization_required");
});

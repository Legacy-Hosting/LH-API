import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyCertificateFailureOutput,
  classifyPreparationError,
  CommandPreparationError,
  leaseExpiryDecision,
  MAX_DELIVERY_ATTEMPTS,
  MAX_PREPARATION_ATTEMPTS,
  preparationFailureDecision,
  retryDelaySeconds,
} from "../src/products/panel/modules/agent/command-lifecycle.js";
import { CloudflareIntegrationError } from "../src/shared/modules/integrations/cloudflare-errors.js";
import { certificateRetryDelaySeconds } from "../src/products/panel/modules/domains/certificate-state.js";

test("retry backoff grows exponentially and is capped", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 20].map(retryDelaySeconds),
    [60, 120, 240, 480, 960, 1920, 3600, 3600],
  );
  assert.deepEqual(
    [0, 1, 2, 3, 10].map(certificateRetryDelaySeconds),
    [900, 1800, 3600, 7200, 86400],
  );
});

test("revoked Cloudflare authorization fails preparation permanently with a clear message", () => {
  const failure = classifyPreparationError(
    new CloudflareIntegrationError("reauthorization_required", "invalid_grant", "Reconnect Cloudflare"),
  );
  assert.equal(failure.code, "cloudflare_reauthorization_required");
  assert.equal(failure.permanent, true);
  assert.equal(failure.reauthorizationRequired, true);
  assert.deepEqual(preparationFailureDecision(failure, 0), { status: "failed" });
});

test("temporary preparation failures are re-queued with backoff until the limit", () => {
  const temporary = classifyPreparationError(
    new CloudflareIntegrationError("temporary", "http_503", "unavailable"),
  );
  assert.equal(temporary.permanent, false);
  assert.deepEqual(preparationFailureDecision(temporary, 0), { status: "queued", retryInSeconds: 60 });
  assert.deepEqual(preparationFailureDecision(temporary, 2), { status: "queued", retryInSeconds: 240 });
  assert.deepEqual(
    preparationFailureDecision(temporary, MAX_PREPARATION_ATTEMPTS - 1),
    { status: "failed" },
  );
  const unknown = classifyPreparationError(new Error("connect ETIMEDOUT"));
  assert.equal(unknown.permanent, false);
  assert.equal(unknown.code, "preparation_failed");
});

test("configuration and payload problems are permanent", () => {
  for (const error of [
    new CommandPreparationError("acme_email_missing", "ACME_EMAIL is not configured"),
    new CloudflareIntegrationError("zone_not_connected", "cloudflare_zone_not_connected", "x"),
    new CloudflareIntegrationError("configuration", "invalid_client", "x"),
    new CloudflareIntegrationError("credentials_unreadable", "credentials_unreadable", "x"),
  ]) {
    const failure = classifyPreparationError(error);
    assert.equal(failure.permanent, true, failure.code);
    assert.equal(failure.reauthorizationRequired, false, failure.code);
  }
});

test("an expired preparation lease returns to the queue without using a delivery attempt", () => {
  const decision = leaseExpiryDecision({ delivered: false, attempts: 0, preparationAttempts: 0 });
  assert.deepEqual(decision, { status: "queued", retryInSeconds: 60, reason: "preparation_lease_expired" });
  assert.equal(
    leaseExpiryDecision({ delivered: false, attempts: 0, preparationAttempts: MAX_PREPARATION_ATTEMPTS - 1 }).status,
    "failed",
  );
});

test("an expired delivery lease is retried with backoff and fails after the maximum", () => {
  assert.deepEqual(leaseExpiryDecision({ delivered: true, attempts: 1, preparationAttempts: 0 }), {
    status: "queued",
    retryInSeconds: 60,
    reason: "delivery_lease_expired",
  });
  assert.deepEqual(leaseExpiryDecision({ delivered: true, attempts: 2, preparationAttempts: 0 }), {
    status: "queued",
    retryInSeconds: 120,
    reason: "delivery_lease_expired",
  });
  assert.deepEqual(
    leaseExpiryDecision({ delivered: true, attempts: MAX_DELIVERY_ATTEMPTS, preparationAttempts: 0 }),
    { status: "failed", reason: "Command lease expired too many times" },
  );
});

test("agent certificate failures are classified as DNS, ACME, proxy or payload errors", () => {
  assert.equal(
    classifyCertificateFailureOutput("Error determining zone_id: 9109 Invalid access token. Please confirm that you have supplied valid Cloudflare API credentials."),
    "cloudflare_dns_failed",
  );
  assert.equal(
    classifyCertificateFailureOutput("certbot failed: urn:ietf:params:acme:error:rateLimited too many certificates"),
    "acme_failed",
  );
  assert.equal(classifyCertificateFailureOutput("nginx: [emerg] invalid port"), "proxy_configuration_failed");
  assert.equal(classifyCertificateFailureOutput("Proxy command is missing TLS credentials"), "command_payload_invalid");
  assert.equal(classifyCertificateFailureOutput(undefined), "certificate_command_failed");
});

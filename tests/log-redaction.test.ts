import assert from "node:assert/strict";
import { test } from "node:test";
import { logEvent, redactLogValue, setLogSink } from "../src/shared/observability/log.js";

test("credential-like keys are dropped and opaque values masked", () => {
  const value = redactLogValue({
    hostname: "a-very-long-hostname-that-is-still-just-a-name.legacyh.dev",
    accessToken: "abc",
    refresh_token: "def",
    client_secret: "ghi",
    code: "authcode",
    authorization: "Bearer xyz",
    message: "failed with Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature and abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH",
    nested: { privateKey: "-----BEGIN", status: 400 },
  }) as Record<string, unknown>;
  assert.equal(value.hostname, "a-very-long-hostname-that-is-still-just-a-name.legacyh.dev");
  for (const key of ["accessToken", "refresh_token", "client_secret", "code", "authorization"])
    assert.equal(key in value, false, key);
  assert.equal(String(value.message).includes("eyJhbGci"), false);
  assert.equal(String(value.message).includes("abcdefghijklmnopqrstuvwxyz0123456789"), false);
  assert.deepEqual(value.nested, { status: 400 });
});

test("logEvent writes one JSON line with the required correlation fields", () => {
  const lines: string[] = [];
  setLogSink((_level, line) => lines.push(line));
  try {
    logEvent("info", "agent.command.claimed", {
      commandId: "c",
      domainId: "d",
      hostname: "h.example.test",
      nodeId: "n",
      teamId: "t",
      correlationId: "r",
    });
  } finally {
    setLogSink(null);
  }
  assert.equal(lines.length, 1);
  const record = JSON.parse(lines[0]!);
  assert.equal(record.event, "agent.command.claimed");
  assert.equal(record.level, "info");
  assert.ok(Date.parse(record.time));
  for (const key of ["commandId", "domainId", "hostname", "nodeId", "teamId", "correlationId"])
    assert.ok(key in record, key);
});

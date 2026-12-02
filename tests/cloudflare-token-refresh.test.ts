import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  CloudflareIntegrationError,
  CloudflareTokenEndpointError,
  classifyTokenEndpointFailure,
} from "../src/shared/modules/integrations/cloudflare-errors.js";
import {
  getCloudflareAccessToken,
  LOCK_UNAVAILABLE,
  needsRefresh,
  type CloudflareCredentialStore,
  type StoredCloudflareCredentials,
  type TokenRefreshDependencies,
} from "../src/shared/modules/integrations/cloudflare-token-refresh.js";
import { setLogSink } from "../src/shared/observability/log.js";
import type { CloudflareTokenSet } from "../src/shared/modules/integrations/cloudflare-oauth.js";

// All Cloudflare and database interaction is replaced by in-memory fakes.
// "Encryption" is a reversible marker so tests can see what was stored.
const INTEGRATION = "00000000-0000-4000-8000-0000000000c1";
const TEAM = "00000000-0000-4000-8000-0000000000a1";
const NOW = Date.parse("2026-12-02T10:00:00.000Z");

const encrypt = (value: string) => Buffer.from(`enc:${value}`);
const decrypt = (value: Buffer) => {
  const text = value.toString();
  if (!text.startsWith("enc:")) throw new Error("bad auth tag");
  return text.slice(4);
};

class MemoryStore implements CloudflareCredentialStore {
  row: StoredCloudflareCredentials;
  saves = 0;
  failSaves = 0;
  notifications = 0;
  temporaryFailures: string[] = [];
  private locked = false;
  private waiters: Array<() => void> = [];
  lockTimeout = false;

  constructor(tokens: Partial<CloudflareTokenSet>, expiresAt: Date | null) {
    this.row = {
      integrationId: INTEGRATION,
      teamId: TEAM,
      version: 1,
      encryptedCredentials: encrypt(
        JSON.stringify({ token_type: "bearer", ...tokens }),
      ),
      tokenExpiresAt: expiresAt,
      authStatus: "connected",
      authErrorCode: null,
      disconnected: false,
    };
  }

  tokens() {
    return JSON.parse(decrypt(this.row.encryptedCredentials)) as CloudflareTokenSet;
  }

  async read(_id: string) {
    return { ...this.row };
  }

  async withRefreshLock<T>(_id: string, action: () => Promise<T>) {
    if (this.lockTimeout) return LOCK_UNAVAILABLE;
    while (this.locked) await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.locked = true;
    try {
      return await action();
    } finally {
      this.locked = false;
      this.waiters.shift()?.();
    }
  }

  async saveRefreshed(
    _id: string,
    expectedVersion: number,
    encryptedCredentials: Buffer,
    tokenExpiresAt: Date | null,
  ) {
    if (this.failSaves > 0) {
      this.failSaves -= 1;
      throw new Error("ER_LOCK_WAIT_TIMEOUT");
    }
    if (this.row.version !== expectedVersion) return false;
    this.saves += 1;
    this.row = {
      ...this.row,
      version: this.row.version + 1,
      encryptedCredentials,
      tokenExpiresAt,
      authStatus: "connected",
      authErrorCode: null,
    };
    return true;
  }

  async markReauthorizationRequired(_id: string, expectedVersion: number, code: string) {
    if (this.row.version !== expectedVersion) return false;
    if (this.row.authStatus === "reauthorization_required") return false;
    this.row = { ...this.row, authStatus: "reauthorization_required", authErrorCode: code };
    this.notifications += 1;
    return true;
  }

  async recordTemporaryFailure(_id: string, code: string) {
    this.temporaryFailures.push(code);
  }

  /** Simulates an administrator completing the OAuth flow again. */
  reconnect(tokens: Partial<CloudflareTokenSet>, expiresAt: Date) {
    this.row = {
      ...this.row,
      version: this.row.version + 1,
      encryptedCredentials: encrypt(JSON.stringify({ token_type: "bearer", ...tokens })),
      tokenExpiresAt: expiresAt,
      authStatus: "connected",
      authErrorCode: null,
    };
  }
}

function dependencies(
  store: MemoryStore,
  refresh: TokenRefreshDependencies["refresh"],
): TokenRefreshDependencies {
  return {
    store,
    refresh,
    encrypt,
    decrypt,
    now: () => NOW,
    sleep: async () => undefined,
  };
}

const expired = new Date(NOW - 1_000);
const fresh = new Date(NOW + 60 * 60 * 1000);
let logs: string[] = [];

beforeEach(() => {
  logs = [];
  setLogSink((_level, line) => logs.push(line));
});
afterEach(() => setLogSink(null));

test("a token that is not near expiry is returned without refreshing", async () => {
  const store = new MemoryStore({ access_token: "AT-1", refresh_token: "RT-1" }, fresh);
  let calls = 0;
  const token = await getCloudflareAccessToken(INTEGRATION, {}, dependencies(store, async () => {
    calls += 1;
    throw new Error("must not be called");
  }));
  assert.equal(token, "AT-1");
  assert.equal(calls, 0);
  assert.equal(needsRefresh(new Date(NOW + 60_000), NOW), true);
  assert.equal(needsRefresh(null, NOW), false);
});

test("a valid refresh token is exchanged and stored atomically with a new version", async () => {
  const store = new MemoryStore({ access_token: "AT-1", refresh_token: "RT-1" }, expired);
  const seen: string[] = [];
  const token = await getCloudflareAccessToken(INTEGRATION, {}, dependencies(store, async (refreshToken) => {
    seen.push(refreshToken);
    return { access_token: "AT-2", refresh_token: "RT-2", expires_in: 3600, token_type: "bearer" };
  }));
  assert.equal(token, "AT-2");
  assert.deepEqual(seen, ["RT-1"]);
  assert.equal(store.row.version, 2);
  assert.equal(store.tokens().refresh_token, "RT-2");
  assert.equal(store.row.tokenExpiresAt?.toISOString(), new Date(NOW + 3_600_000).toISOString());
  assert.ok(logs.some((line) => line.includes("cloudflare.oauth.refresh_succeeded")));
});

test("token rotation: a rotated refresh token replaces the old one, a missing one keeps it", async () => {
  const rotated = new MemoryStore({ access_token: "AT-1", refresh_token: "RT-1" }, expired);
  await getCloudflareAccessToken(INTEGRATION, {}, dependencies(rotated, async () => ({
    access_token: "AT-2", refresh_token: "RT-2", expires_in: 3600, token_type: "bearer",
  })));
  assert.equal(rotated.tokens().refresh_token, "RT-2");

  const notRotated = new MemoryStore({ access_token: "AT-1", refresh_token: "RT-1" }, expired);
  await getCloudflareAccessToken(INTEGRATION, {}, dependencies(notRotated, async () => ({
    access_token: "AT-2", expires_in: 3600, token_type: "bearer",
  })));
  assert.equal(notRotated.tokens().refresh_token, "RT-1");
});

function rotatingRefresh(used: string[]): TokenRefreshDependencies["refresh"] {
  return async (refreshToken) => {
    used.push(refreshToken);
    // Cloudflare rotates: reusing RT-1 after it was exchanged is invalid_grant.
    if (refreshToken !== "RT-1" || used.length > 1)
      throw new CloudflareTokenEndpointError("refresh", 400, "invalid_grant", "invalid_grant");
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { access_token: "AT-2", refresh_token: "RT-2", expires_in: 3600, token_type: "bearer" };
  };
}

test("two concurrent refresh attempts in one process share a single request", async () => {
  const store = new MemoryStore({ access_token: "AT-1", refresh_token: "RT-1" }, expired);
  const used: string[] = [];
  const deps = dependencies(store, rotatingRefresh(used));
  const [first, second] = await Promise.all([
    getCloudflareAccessToken(INTEGRATION, {}, deps),
    getCloudflareAccessToken(INTEGRATION, {}, deps),
  ]);
  assert.equal(first, "AT-2");
  assert.equal(second, "AT-2");
  assert.deepEqual(used, ["RT-1"]);
  assert.equal(store.saves, 1);
  assert.equal(store.row.authStatus, "connected");
});

test("two concurrent refresh attempts from different processes are serialized by the lock", async () => {
  const store = new MemoryStore({ access_token: "AT-1", refresh_token: "RT-1" }, expired);
  // A second "process": its own store object over the same database row/lock.
  const otherProcess: CloudflareCredentialStore = {
    read: (id) => store.read(id),
    withRefreshLock: (id, action) => store.withRefreshLock(id, action),
    saveRefreshed: (...args) => store.saveRefreshed(...args),
    markReauthorizationRequired: (...args) => store.markReauthorizationRequired(...args),
    recordTemporaryFailure: (...args) => store.recordTemporaryFailure(...args),
  };
  const used: string[] = [];
  const refresh = rotatingRefresh(used);
  const [first, second] = await Promise.all([
    getCloudflareAccessToken(INTEGRATION, {}, dependencies(store, refresh)),
    getCloudflareAccessToken(INTEGRATION, {}, { ...dependencies(store, refresh), store: otherProcess }),
  ]);
  assert.equal(first, "AT-2");
  assert.equal(second, "AT-2");
  assert.deepEqual(used, ["RT-1"]);
  assert.equal(store.saves, 1);
  assert.equal(store.row.authStatus, "connected");
  assert.ok(logs.some((line) => line.includes("cloudflare.oauth.refresh_skipped")));
});

test("invalid_grant marks the integration for reauthorization and is never retried", async () => {
  const store = new MemoryStore({ access_token: "AT-1", refresh_token: "RT-1" }, expired);
  let calls = 0;
  const deps = dependencies(store, async () => {
    calls += 1;
    throw new CloudflareTokenEndpointError("refresh", 400, "invalid_grant", "Cloudflare token refresh failed with status 400 (invalid_grant)");
  });
  await assert.rejects(getCloudflareAccessToken(INTEGRATION, {}, deps), (error: unknown) => {
    assert.ok(error instanceof CloudflareIntegrationError);
    assert.equal(error.kind, "reauthorization_required");
    assert.equal(error.code, "invalid_grant");
    return true;
  });
  assert.equal(store.row.authStatus, "reauthorization_required");
  assert.equal(store.notifications, 1);
  // Second call: no network request, same typed error.
  await assert.rejects(getCloudflareAccessToken(INTEGRATION, {}, deps), CloudflareIntegrationError);
  assert.equal(calls, 1);
  assert.equal(store.notifications, 1);
  assert.ok(logs.some((line) => line.includes("cloudflare.oauth.reauthorization_required")));
});

test("an expired refresh token (invalid_grant) and a missing refresh token both require reauthorization", async () => {
  const expiredGrant = classifyTokenEndpointFailure(
    new CloudflareTokenEndpointError("refresh", 400, "invalid_grant", "expired"),
  );
  assert.equal(expiredGrant.kind, "reauthorization_required");

  const store = new MemoryStore({ access_token: "AT-1" }, expired);
  await assert.rejects(
    getCloudflareAccessToken(INTEGRATION, {}, dependencies(store, async () => {
      throw new Error("must not be called");
    })),
    (error: unknown) => error instanceof CloudflareIntegrationError && error.code === "missing_refresh_token",
  );
  assert.equal(store.row.authStatus, "reauthorization_required");
});

test("Cloudflare API errors are temporary and leave the grant intact", async () => {
  for (const [status, providerError] of [[500, null], [503, null], [429, null], [0, "timeout"], [400, "invalid_request"]] as const) {
    const store = new MemoryStore({ access_token: "AT-1", refresh_token: "RT-1" }, expired);
    await assert.rejects(
      getCloudflareAccessToken(INTEGRATION, {}, dependencies(store, async () => {
        throw new CloudflareTokenEndpointError("refresh", status, providerError, `status ${status}`);
      })),
      (error: unknown) => error instanceof CloudflareIntegrationError && error.kind === "temporary",
    );
    assert.equal(store.row.authStatus, "connected", `status ${status}`);
    assert.equal(store.tokens().refresh_token, "RT-1");
    assert.equal(store.temporaryFailures.length, 1);
  }
  const client = classifyTokenEndpointFailure(
    new CloudflareTokenEndpointError("refresh", 401, "invalid_client", "bad client"),
  );
  assert.equal(client.kind, "configuration");
});

test("a database failure while storing is retried, and reported when it persists", async () => {
  const transient = new MemoryStore({ access_token: "AT-1", refresh_token: "RT-1" }, expired);
  transient.failSaves = 2;
  const token = await getCloudflareAccessToken(INTEGRATION, {}, dependencies(transient, async () => ({
    access_token: "AT-2", refresh_token: "RT-2", expires_in: 3600, token_type: "bearer",
  })));
  assert.equal(token, "AT-2");
  assert.equal(transient.tokens().refresh_token, "RT-2");

  const broken = new MemoryStore({ access_token: "AT-1", refresh_token: "RT-1" }, expired);
  broken.failSaves = 10;
  await assert.rejects(
    getCloudflareAccessToken(INTEGRATION, {}, dependencies(broken, async () => ({
      access_token: "AT-2", refresh_token: "RT-2", expires_in: 3600, token_type: "bearer",
    }))),
    (error: unknown) => error instanceof CloudflareIntegrationError && error.code === "refresh_persist_failed",
  );
  assert.equal(broken.tokens().refresh_token, "RT-1");
  assert.ok(logs.some((line) => line.includes("cloudflare.oauth.refresh_persist_failed")));
});

test("an older token set never overwrites a newer stored version", async () => {
  const store = new MemoryStore({ access_token: "AT-1", refresh_token: "RT-1" }, expired);
  const deps = dependencies(store, async () => {
    // Another writer stores a newer version while this refresh is in flight.
    store.reconnect({ access_token: "AT-NEW", refresh_token: "RT-NEW" }, fresh);
    return { access_token: "AT-OLD", refresh_token: "RT-OLD", expires_in: 3600, token_type: "bearer" };
  });
  const token = await getCloudflareAccessToken(INTEGRATION, {}, deps);
  assert.equal(token, "AT-NEW");
  assert.equal(store.tokens().refresh_token, "RT-NEW");
  assert.equal(store.saves, 0);
});

test("reconnecting after a permanent failure restores refreshing", async () => {
  const store = new MemoryStore({ access_token: "AT-1", refresh_token: "RT-1" }, expired);
  let mode: "revoked" | "ok" = "revoked";
  const deps = dependencies(store, async () => {
    if (mode === "revoked")
      throw new CloudflareTokenEndpointError("refresh", 400, "invalid_grant", "invalid_grant");
    return { access_token: "AT-3", refresh_token: "RT-3", expires_in: 3600, token_type: "bearer" };
  });
  await assert.rejects(getCloudflareAccessToken(INTEGRATION, {}, deps));
  assert.equal(store.row.authStatus, "reauthorization_required");
  store.reconnect({ access_token: "AT-2", refresh_token: "RT-2" }, expired);
  mode = "ok";
  assert.equal(await getCloudflareAccessToken(INTEGRATION, {}, deps), "AT-3");
  assert.equal(store.tokens().refresh_token, "RT-3");
});

test("unreadable credentials and lock timeouts are reported with typed errors", async () => {
  const unreadable = new MemoryStore({ access_token: "AT-1", refresh_token: "RT-1" }, expired);
  unreadable.row.encryptedCredentials = Buffer.from("garbage");
  await assert.rejects(
    getCloudflareAccessToken(INTEGRATION, {}, dependencies(unreadable, async () => {
      throw new Error("must not be called");
    })),
    (error: unknown) => error instanceof CloudflareIntegrationError && error.kind === "credentials_unreadable",
  );
  assert.equal(unreadable.row.authStatus, "connected");

  const contended = new MemoryStore({ access_token: "AT-1", refresh_token: "RT-1" }, expired);
  contended.lockTimeout = true;
  await assert.rejects(
    getCloudflareAccessToken(INTEGRATION, {}, dependencies(contended, async () => {
      throw new Error("must not be called");
    })),
    (error: unknown) => error instanceof CloudflareIntegrationError && error.code === "refresh_lock_timeout",
  );
});

test("logs never contain tokens", async () => {
  const store = new MemoryStore({ access_token: "AT-SECRET-VALUE", refresh_token: "RT-SECRET-VALUE" }, expired);
  await getCloudflareAccessToken(INTEGRATION, {}, dependencies(store, async () => ({
    access_token: "AT-ROTATED-SECRET", refresh_token: "RT-ROTATED-SECRET", expires_in: 3600, token_type: "bearer",
  })));
  const output = logs.join("\n");
  assert.ok(output.length > 0);
  for (const secret of ["AT-SECRET-VALUE", "RT-SECRET-VALUE", "AT-ROTATED-SECRET", "RT-ROTATED-SECRET"])
    assert.equal(output.includes(secret), false, secret);
});

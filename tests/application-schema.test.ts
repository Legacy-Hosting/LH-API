import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createApplicationSchema,
  persistentFileWriteSchema,
  updateApplicationSchema,
} from "../src/products/panel/modules/applications/application.schema.js";
import { allocateApplicationPorts } from "../src/products/panel/modules/applications/application.service.js";

const base = {
  name: "bifrost",
  domain: "tg.legacyh.dev",
  rootDomain: "legacyh.dev",
  nodeId: "11111111-1111-4111-8111-111111111111",
  repository: "NextarchStudio/Bifrost",
  branch: "main",
};

const web = {
  name: "web",
  type: "web" as const,
  workingDirectory: "V2/Bifrost-Web",
  executable: "node" as const,
  args: ["server.mjs"],
  primary: true,
  public: true,
  routes: ["/"],
  enabled: true,
  startOrder: 0,
  instances: 1,
  restartDelayMs: 1000,
  inheritEnvironment: false,
  environment: {},
};

test("multi-process applications accept path routing, workers, aliases, and scoped variables", () => {
  const parsed = createApplicationSchema.safeParse({
    ...base,
    additionalHostnames: ["bifrost.tg.no"],
    processes: [
      web,
      {
        ...web,
        name: "api",
        type: "api",
        workingDirectory: "V2/Bifrost-API",
        args: ["--env-file-if-exists=.env", "dist/server.js"],
        primary: false,
        routes: ["/api/*", "/health", "/ready"],
        inheritEnvironment: true,
        portVariable: "BIFROST_API_PORT",
        environment: { DATABASE_HOST: "db.internal" },
      },
      {
        ...web,
        name: "discord-bot",
        type: "bot",
        workingDirectory: "V2/Bifrost-Bot",
        args: ["dist/bot.js"],
        primary: false,
        public: false,
        routes: [],
        inheritEnvironment: true,
      },
    ],
    persistentPaths: [
      { path: "V2/var/secrets/settings.key", type: "file" },
      { path: "V2/var/uploads", type: "directory" },
    ],
  });
  assert.equal(parsed.success, true);
});

test("customers cannot supply PORT or expose a worker through HTTP", () => {
  assert.equal(
    createApplicationSchema.safeParse({
      ...base,
      environment: { PORT: "3000" },
      processes: [web],
    }).success,
    false,
  );
  assert.equal(
    createApplicationSchema.safeParse({
      ...base,
      processes: [{ ...web, type: "bot" }],
    }).success,
    false,
  );
  assert.equal(
    createApplicationSchema.safeParse({
      ...base,
      processes: [{ ...web, type: "worker" }],
    }).success,
    false,
  );
});

test("background applications accept a private bot without a hostname or port", () => {
  const bot = {
    ...web,
    name: "discord",
    type: "bot" as const,
    workingDirectory: ".",
    executable: "pnpm" as const,
    args: ["start"],
    primary: false,
    public: false,
    routes: [],
    environment: { NODE_ENV: "production" },
  };
  const parsed = createApplicationSchema.safeParse({
    name: "lh-discord",
    nodeId: base.nodeId,
    repository: "Legacy-Hosting/LH-Discord",
    branch: "main",
    processes: [bot],
    persistentPaths: [{ path: "var", type: "directory" }],
  });
  assert.equal(parsed.success, true);
  assert.equal(updateApplicationSchema.safeParse({
    name: "lh-discord",
    branch: "main",
    autoDeploy: true,
    buildCommand: { command: "pnpm", args: ["build"] },
    checkCommands: [],
    persistentPaths: [{ path: "var", type: "directory" }],
    processes: [bot],
  }).success, true);
});

test("ports are assigned only to web and API processes without reusing occupied ports", () => {
  assert.deepEqual(
    allocateApplicationPorts(
      ["web", "worker", "api", "bot", "custom", "web"],
      [3000, 3001, 3004],
    ),
    [3002, null, 3003, null, null, 3005],
  );
});

test("application settings accept deployment commands and persistent paths", () => {
  const parsed = updateApplicationSchema.safeParse({
    name: "bifrost-renamed",
    branch: "production",
    autoDeploy: false,
    installCommand: { command: "pnpm", args: ["--dir", "V2", "install"] },
    buildCommand: { command: "pnpm", args: ["--dir", "V2", "build"] },
    checkCommands: [{ command: "pnpm", args: ["--dir", "V2", "test"] }],
    persistentPaths: [
      { path: "V2/var/secrets/settings.key", type: "file" },
      { path: "V2/var/uploads", type: "directory" },
    ],
    processes: [web],
  });

  assert.equal(parsed.success, true);
});

test("persistent file writes require a safe configured-style path and bounded content", () => {
  assert.equal(
    persistentFileWriteSchema.safeParse({
      path: "V2/var/secrets/settings.key",
      content: "base64-key-material",
      restartProcesses: true,
    }).success,
    true,
  );
  assert.equal(
    persistentFileWriteSchema.safeParse({
      path: "../../etc/shadow",
      content: "secret",
    }).success,
    false,
  );
  assert.equal(
    persistentFileWriteSchema.safeParse({
      path: "V2/var/secrets/settings.key",
      content: "",
    }).success,
    false,
  );
});

test(".NET applications can use dotnet for install, build, and the process", () => {
  const parsed = createApplicationSchema.safeParse({
    ...base,
    installCommand: {
      command: "dotnet",
      args: ["restore", "src/Legacy.Api/Legacy.Api.csproj"],
    },
    buildCommand: {
      command: "dotnet",
      args: ["publish", "src/Legacy.Api/Legacy.Api.csproj", "-c", "Release", "-o", ".build/app", "--no-restore"],
    },
    processes: [
      {
        ...web,
        workingDirectory: ".",
        executable: "dotnet",
        args: [".build/app/Legacy.Api.dll"],
        healthPath: "/health",
        portVariable: "ASPNETCORE_HTTP_PORTS",
      },
    ],
  });
  assert.equal(parsed.success, true, parsed.success ? "" : parsed.error.message);
  assert.equal(
    createApplicationSchema.safeParse({
      ...base,
      processes: [{ ...web, executable: "bash", args: ["-c", "id"] }],
    }).success,
    false,
  );
});

test("new applications can connect an existing or a new database", () => {
  const existing = createApplicationSchema.safeParse({
    ...base,
    database: {
      mode: "existing",
      databaseId: "22222222-2222-4222-8222-222222222222",
    },
  });
  assert.equal(existing.success, true);
  assert.equal(
    existing.success && existing.data.database?.environmentNames.host,
    "DB_HOST",
  );
  const created = createApplicationSchema.safeParse({
    ...base,
    database: {
      mode: "new",
      clusterId: "33333333-3333-4333-8333-333333333333",
      name: "bifrost-db",
      environmentNames: { host: "MYSQL_HOST" },
    },
  });
  assert.equal(created.success, true);
  assert.equal(
    created.success && created.data.database?.environmentNames.host,
    "MYSQL_HOST",
  );
  assert.equal(
    createApplicationSchema.safeParse({
      ...base,
      database: { mode: "new", clusterId: "33333333-3333-4333-8333-333333333333", name: "1bad" },
    }).success,
    false,
  );
  assert.equal(
    createApplicationSchema.safeParse({
      ...base,
      database: {
        mode: "existing",
        databaseId: "22222222-2222-4222-8222-222222222222",
        environmentNames: { port: "PORT" },
      },
    }).success,
    false,
  );
});

import {
  assertLinkableDatabase,
  createDatabase,
  DatabaseServiceError,
  deleteDatabase,
} from "../databases/database.service.js";
import { effectiveUserId } from "../../../../shared/modules/auth/support-context.js";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import {
  createApplicationSchema,
  persistentFileWriteSchema,
  updateApplicationSchema,
} from "./application.schema.js";
import {
  createApplication,
  deleteApplicationEnvironmentVariable,
  listApplications,
  queueApplicationCommand,
  replaceApplicationEnvironment,
  updateApplication,
  upsertApplicationEnvironmentVariable,
} from "./application.service.js";
import { teamFrom } from "../../../../shared/modules/teams/team.context.js";
import type { SessionUser } from "../../../../shared/modules/auth/auth.types.js";
import { GitHubIntegrationError } from "../../../../shared/modules/integrations/github-user.service.js";
import { z } from "zod";
import {
  getApplicationCommand,
  getApplicationDetails,
  queuePersistentFileWrite,
  queueApplicationLogSnapshot,
  queueRollback,
} from "./application-operations.service.js";

const applicationParams = z.object({ applicationId: z.string().uuid() });
const actionParams = applicationParams.extend({
  action: z.enum(["deploy", "start", "stop", "restart"]),
});
const environmentBody = z
  .object({
    environment: z.record(
      z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
      z.string().max(65535),
    ),
  })
  .refine((value) => !("PORT" in value.environment), {
    path: ["environment", "PORT"],
    message: "PORT is managed by Legacy Hosting",
  });
const commandParams = applicationParams.extend({
  commandId: z.string().uuid(),
});
const rollbackParams = applicationParams.extend({
  deploymentId: z.string().uuid(),
});
const logsBody = z
  .object({ lines: z.number().int().min(10).max(500).default(200) });
const environmentVariableParams = applicationParams.extend({
  key: z
    .string()
    .max(191)
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
    .refine((key) => key !== "PORT"),
});
const environmentVariableBody = z.object({ value: z.string().max(65535) });

function canMutate(role: string) {
  return role === "owner" || role === "administrator" || role === "developer";
}


// Only name and hostname collisions are the customer's to fix; a port or
// process-name collision on the node is an allocation fault on our side.
export function duplicateEntryError(error: unknown) {
  if (
    typeof error !== "object" ||
    error === null ||
    !("code" in error) ||
    error.code !== "ER_DUP_ENTRY"
  )
    return null;
  const detail = "sqlMessage" in error ? String(error.sqlMessage) : "";
  return /uq_application_node_port|uq_process_node_port/.test(detail)
    ? "node_port_conflict"
    : "application_or_domain_exists";
}

export const applicationRoutes: FastifyPluginAsync = async (app) => {
  app.get("/applications", async (request) => {
    const team = teamFrom(request);
    return { data: await listApplications(team.id), meta: { team } };
  });

  app.get("/applications/:applicationId", async (request, reply) => {
    const params = applicationParams.safeParse(request.params);
    if (!params.success)
      return reply.status(400).send({ error: "validation_error" });
    try {
      const team = teamFrom(request);
      const data = await getApplicationDetails(
        params.data.applicationId,
        team.id,
      );
      const user = (request as FastifyRequest & { sessionUser: SessionUser })
        .sessionUser;
      if (!user.isPlatformAdmin) {
        const customerData: Record<string, unknown> = { ...data };
        delete customerData.nodeId;
        delete customerData.nodeName;
        delete customerData.nodeStatus;
        delete customerData.internalPort;
        customerData.processes = data.processes.map((process) => {
          const customerProcess: Record<string, unknown> = { ...process };
          delete customerProcess.internalPort;
          return customerProcess;
        });
        return { data: customerData, meta: { team } };
      }
      return {
        data,
        meta: { team },
      };
    } catch (error) {
      if (error instanceof Error && error.message === "application_not_found")
        return reply.status(404).send({ error: error.message });
      throw error;
    }
  });

  app.post("/applications", async (request, reply) => {
    const result = createApplicationSchema.safeParse(request.body);
    if (!result.success)
      return reply
        .status(400)
        .send({ error: "validation_error", details: result.error.flatten() });

    try {
      const team = teamFrom(request);
      if (!canMutate(team.role))
        return reply.status(403).send({ error: "team_write_required" });
      const user = (request as FastifyRequest & { sessionUser: SessionUser })
        .sessionUser;
      // A new database is created first; it is removed again if the
      // application cannot be created.
      let databaseLink: {
        databaseId: string;
        environmentNames: Record<string, string>;
      } | null = null;
      let createdDatabaseId: string | null = null;
      const databaseActor = { teamId: team.id, userId: effectiveUserId(user) };
      if (result.data.database) {
        try {
          if (result.data.database.mode === "new") {
            const createdDatabase = await createDatabase(databaseActor, {
              clusterId: result.data.database.clusterId,
              name: result.data.database.name,
            });
            createdDatabaseId = createdDatabase.id;
          } else {
            await assertLinkableDatabase(team.id, result.data.database.databaseId);
          }
        } catch (error) {
          if (error instanceof DatabaseServiceError)
            return reply
              .status(error.status)
              .send({ error: error.code, message: error.message });
          throw error;
        }
        databaseLink = {
          databaseId:
            createdDatabaseId ??
            (result.data.database.mode === "existing"
              ? result.data.database.databaseId
              : ""),
          environmentNames: result.data.database.environmentNames,
        };
      }
      let created: Awaited<ReturnType<typeof createApplication>>;
      try {
        created = await createApplication(result.data, team, user, databaseLink);
      } catch (error) {
        if (createdDatabaseId)
          await deleteDatabase(databaseActor, createdDatabaseId).catch(
            (cleanupError: unknown) =>
              request.log.error(
                { err: cleanupError, databaseId: createdDatabaseId },
                "could not remove the database created for a failed application",
              ),
          );
        throw error;
      }
      if (user.isPlatformAdmin)
        return reply.status(201).send({ data: created });
      const customerData: Record<string, unknown> = { ...created };
      delete customerData.nodeId;
      delete customerData.internalPort;
      customerData.processes = created.processes.map(
        ({ internalPort: _internalPort, ...process }) => process,
      );
      return reply.status(201).send({ data: customerData });
    } catch (error) {
      if (error instanceof GitHubIntegrationError)
        return reply
          .status(409)
          .send({ error: error.code, message: error.message });
      const message =
        error instanceof Error ? error.message : "application_creation_failed";
      const conflict = duplicateEntryError(error);
      if (conflict) request.log.warn({ err: error }, "application write hit a unique key");
      return reply
        .status(conflict ? 409 : 400)
        .send({ error: conflict ?? message });
    }
  });

  app.patch("/applications/:applicationId", async (request, reply) => {
    const params = applicationParams.safeParse(request.params);
    const body = updateApplicationSchema.safeParse(request.body);
    if (!params.success || !body.success)
      return reply.status(400).send({
        error: "validation_error",
        details: body.success ? undefined : body.error.flatten(),
      });
    const team = teamFrom(request);
    if (!canMutate(team.role))
      return reply.status(403).send({ error: "team_write_required" });
    const user = (request as FastifyRequest & { sessionUser: SessionUser })
      .sessionUser;
    try {
      const data = await updateApplication(
        params.data.applicationId,
        team.id,
        user,
        body.data,
      );
      const failedDomainCount = data.domains.filter((domain) => domain.status === "error").length;
      if (failedDomainCount) request.log.warn(
        { applicationId: params.data.applicationId, failedDomainCount },
        "Application settings saved with incomplete hostname provisioning",
      );
      return { data };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "application_update_failed";
      if (message === "application_not_found")
        return reply.status(404).send({ error: message });
      if (message === "application_or_domain_exists")
        return reply.status(409).send({ error: message });
      const conflict = duplicateEntryError(error);
      if (conflict) request.log.warn({ err: error }, "application write hit a unique key");
      return reply
        .status(conflict ? 409 : 400)
        .send({ error: conflict ?? message });
    }
  });

  app.post(
    "/applications/:applicationId/persistent-files",
    async (request, reply) => {
      const params = applicationParams.safeParse(request.params);
      const body = persistentFileWriteSchema.safeParse(request.body);
      if (!params.success || !body.success)
        return reply.status(400).send({
          error: "validation_error",
          details: body.success ? undefined : body.error.flatten(),
        });
      const team = teamFrom(request);
      if (!canMutate(team.role))
        return reply.status(403).send({ error: "team_write_required" });
      const user = (request as FastifyRequest & { sessionUser: SessionUser })
        .sessionUser;
      try {
        return reply.status(202).send({
          data: await queuePersistentFileWrite(
            params.data.applicationId,
            team.id,
            user,
            body.data,
          ),
        });
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "persistent_file_queue_failed";
        if (message === "application_not_found")
          return reply.status(404).send({ error: message });
        if (message === "persistent_file_not_configured")
          return reply.status(400).send({ error: message });
        if (message === "persistent_file_write_in_progress")
          return reply.status(409).send({ error: message });
        throw error;
      }
    },
  );

  app.put(
    "/applications/:applicationId/environment",
    async (request, reply) => {
      const params = applicationParams.safeParse(request.params);
      const body = environmentBody.safeParse(request.body);
      if (!params.success || !body.success)
        return reply.status(400).send({ error: "validation_error" });
      const team = teamFrom(request);
      if (!canMutate(team.role))
        return reply.status(403).send({ error: "team_write_required" });
      try {
        await replaceApplicationEnvironment(
          params.data.applicationId,
          team.id,
          body.data.environment,
        );
        return {
          data: {
            updated: true,
            keys: Object.keys(body.data.environment).sort(),
          },
        };
      } catch (error) {
        if (error instanceof Error && error.message === "application_not_found")
          return reply.status(404).send({ error: error.message });
        throw error;
      }
    },
  );

  app.put(
    "/applications/:applicationId/environment/:key",
    async (request, reply) => {
      const params = environmentVariableParams.safeParse(request.params);
      const body = environmentVariableBody.safeParse(request.body);
      if (!params.success || !body.success)
        return reply.status(400).send({ error: "validation_error" });
      const team = teamFrom(request);
      if (!canMutate(team.role))
        return reply.status(403).send({ error: "team_write_required" });
      try {
        await upsertApplicationEnvironmentVariable(
          params.data.applicationId,
          team.id,
          params.data.key,
          body.data.value,
        );
        return { data: { updated: true, key: params.data.key } };
      } catch (error) {
        if (error instanceof Error && error.message === "application_not_found")
          return reply.status(404).send({ error: error.message });
        throw error;
      }
    },
  );

  app.delete(
    "/applications/:applicationId/environment/:key",
    async (request, reply) => {
      const params = environmentVariableParams.safeParse(request.params);
      if (!params.success)
        return reply.status(400).send({ error: "validation_error" });
      const team = teamFrom(request);
      if (!canMutate(team.role))
        return reply.status(403).send({ error: "team_write_required" });
      const removed = await deleteApplicationEnvironmentVariable(
        params.data.applicationId,
        team.id,
        params.data.key,
      );
      if (!removed)
        return reply.status(404).send({ error: "environment_variable_not_found" });
      return reply.status(204).send();
    },
  );

  app.post(
    "/applications/:applicationId/actions/:action",
    async (request, reply) => {
      const params = actionParams.safeParse(request.params);
      if (!params.success)
        return reply.status(400).send({ error: "validation_error" });
      const team = teamFrom(request);
      if (!canMutate(team.role))
        return reply.status(403).send({ error: "team_write_required" });
      try {
        return reply
          .status(202)
          .send({
            data: await queueApplicationCommand(
              params.data.applicationId,
              team.id,
              params.data.action,
            ),
          });
      } catch (error) {
        if (error instanceof Error) {
          if (error.message === "application_not_found")
            return reply.status(404).send({ error: error.message });
          if (error.message === "deployment_already_in_progress")
            return reply.status(409).send({ error: error.message });
          if (error.message === "application_deletion_in_progress")
            return reply.status(409).send({ error: error.message });
          if (error.message === "application_not_deployable")
            return reply.status(400).send({ error: error.message });
        }
        throw error;
      }
    },
  );

  app.post(
    "/applications/:applicationId/logs",
    async (request, reply) => {
      const params = applicationParams.safeParse(request.params);
      const body = logsBody.safeParse(request.body ?? {});
      if (!params.success || !body.success)
        return reply.status(400).send({ error: "validation_error" });
      try {
        const team = teamFrom(request);
        return reply.status(202).send({
          data: await queueApplicationLogSnapshot(
            params.data.applicationId,
            team.id,
            body.data.lines,
          ),
        });
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "application_not_found"
        )
          return reply.status(404).send({ error: error.message });
        throw error;
      }
    },
  );

  app.get(
    "/applications/:applicationId/commands/:commandId",
    async (request, reply) => {
      const params = commandParams.safeParse(request.params);
      if (!params.success)
        return reply.status(400).send({ error: "validation_error" });
      try {
        const team = teamFrom(request);
        return {
          data: await getApplicationCommand(
            params.data.applicationId,
            params.data.commandId,
            team.id,
          ),
        };
      } catch (error) {
        if (error instanceof Error && error.message === "command_not_found")
          return reply.status(404).send({ error: error.message });
        throw error;
      }
    },
  );

  app.get(
    "/applications/:applicationId/commands/:commandId/events",
    async (request, reply) => {
      const params = commandParams.safeParse(request.params);
      if (!params.success)
        return reply.status(400).send({ error: "validation_error" });
      const team = teamFrom(request);
      let command;
      try {
        command = await getApplicationCommand(
          params.data.applicationId,
          params.data.commandId,
          team.id,
        );
      } catch (error) {
        if (error instanceof Error && error.message === "command_not_found")
          return reply.status(404).send({ error: error.message });
        throw error;
      }

      reply.hijack();
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      reply.raw.write("retry: 1500\n\n");
      let closed = false;
      let lastSnapshot = "";
      let iteration = 0;
      request.raw.on("close", () => {
        closed = true;
      });

      while (!closed) {
        const snapshot = JSON.stringify({
          status: command.status,
          output: command.output ?? "",
          startedAt: command.startedAt,
          finishedAt: command.finishedAt,
          cancelRequestedAt: command.cancelRequestedAt,
        });
        if (snapshot !== lastSnapshot) {
          reply.raw.write(`event: command\ndata: ${snapshot}\n\n`);
          lastSnapshot = snapshot;
        } else if (iteration % 15 === 0) {
          reply.raw.write(": keepalive\n\n");
        }
        if (["succeeded", "failed", "cancelled"].includes(command.status))
          break;
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        if (closed) break;
        try {
          command = await getApplicationCommand(
            params.data.applicationId,
            params.data.commandId,
            team.id,
          );
        } catch {
          break;
        }
        iteration += 1;
      }
      if (!closed) reply.raw.end();
    },
  );

  app.post(
    "/applications/:applicationId/deployments/:deploymentId/rollback",
    async (request, reply) => {
      const params = rollbackParams.safeParse(request.params);
      if (!params.success)
        return reply.status(400).send({ error: "validation_error" });
      const team = teamFrom(request);
      if (!canMutate(team.role))
        return reply.status(403).send({ error: "team_write_required" });
      const user = (request as FastifyRequest & { sessionUser: SessionUser })
        .sessionUser;
      try {
        return reply.status(202).send({
          data: await queueRollback(
            params.data.applicationId,
            params.data.deploymentId,
            team.id,
            user,
          ),
        });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "rollback_queue_failed";
        if (message === "rollback_target_not_found")
          return reply.status(404).send({ error: message });
        if (message === "deployment_already_in_progress")
          return reply.status(409).send({ error: message });
        return reply.status(400).send({ error: message });
      }
    },
  );

  app.delete("/applications/:applicationId", async (request, reply) => {
    const params = applicationParams.safeParse(request.params);
    if (!params.success)
      return reply.status(400).send({ error: "validation_error" });
    const team = teamFrom(request);
    if (!canMutate(team.role))
      return reply.status(403).send({ error: "team_write_required" });
    try {
      return reply
        .status(202)
        .send({
          data: await queueApplicationCommand(
            params.data.applicationId,
            team.id,
            "delete",
          ),
        });
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === "application_not_found")
          return reply.status(404).send({ error: error.message });
        if (error.message === "application_deletion_in_progress")
          return reply.status(409).send({ error: error.message });
      }
      throw error;
    }
  });
};

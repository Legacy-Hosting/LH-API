import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { SessionUser } from "../../../../shared/modules/auth/auth.types.js";
import { effectiveUserId } from "../../../../shared/modules/auth/support-context.js";
import { teamFrom } from "../../../../shared/modules/teams/team.context.js";
import { DigitalOceanError } from "../../../../shared/modules/integrations/digitalocean.js";
import { errorMessage, logEvent } from "../../../../shared/observability/log.js";
import {
  databaseNameInput,
  DEFAULT_DATABASE_ENVIRONMENT_NAMES,
  environmentNamesSchema,
} from "./database-environment.js";
import {
  createDatabase,
  createDigitalOceanCluster,
  databaseCredentials,
  DatabaseServiceError,
  deleteDatabase,
  deleteDigitalOceanCluster,
  digitalOceanDatabaseOptions,
  linkDatabase,
  listAvailableClusters,
  listDatabases,
  listDigitalOceanResources,
  registerCluster,
  rotateDatabasePassword,
  setClusterSharing,
  unlinkDatabase,
  unregisterCluster,
  updateLink,
} from "./database.service.js";

const idParams = z.object({ id: z.string().uuid() });
const integrationParams = z.object({ integrationId: z.string().uuid() });
const doClusterParams = integrationParams.extend({
  clusterId: z.string().min(1).max(64).regex(/^[A-Za-z0-9-]+$/),
});
const createDatabaseBody = z.object({
  clusterId: z.string().uuid(),
  name: databaseNameInput,
});
const linkBody = z.object({
  applicationId: z.string().uuid(),
  environmentNames: environmentNamesSchema.default(DEFAULT_DATABASE_ENVIRONMENT_NAMES),
});
const updateLinkBody = z.object({ environmentNames: environmentNamesSchema });
const registerBody = z.object({
  integrationId: z.string().uuid(),
  externalClusterId: z.string().min(1).max(64).regex(/^[A-Za-z0-9-]+$/),
});
const sharingBody = z.object({ shared: z.boolean() });
const createClusterBody = z.object({
  name: z
    .string()
    .trim()
    .min(3)
    .max(63)
    .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/, "Use lowercase letters, digits and -"),
  region: z.string().min(2).max(16).regex(/^[a-z0-9]+$/),
  size: z.string().min(2).max(64).regex(/^[a-z0-9-]+$/),
  numNodes: z.number().int().min(1).max(3).default(1),
  version: z.string().max(16).regex(/^[0-9.]+$/).optional(),
});

function userFrom(request: FastifyRequest) {
  return (request as FastifyRequest & { sessionUser: SessionUser }).sessionUser;
}

function canMutate(role: string) {
  return role === "owner" || role === "administrator" || role === "developer";
}

function canAdminister(role: string) {
  return role === "owner" || role === "administrator";
}

function actor(request: FastifyRequest) {
  const team = teamFrom(request);
  return { teamId: team.id, userId: effectiveUserId(userFrom(request)) };
}

function validationError(reply: FastifyReply, error: z.ZodError) {
  return reply
    .status(400)
    .send({ error: "validation_error", details: error.flatten() });
}

function failure(request: FastifyRequest, reply: FastifyReply, error: unknown) {
  if (error instanceof DatabaseServiceError)
    return reply.status(error.status).send({ error: error.code, message: error.message });
  if (error instanceof DigitalOceanError) {
    const status =
      error.code === "digitalocean_reauthorization_required" ||
      error.code === "digitalocean_not_connected"
        ? 409
        : error.code === "digitalocean_not_found"
          ? 404
          : error.code === "digitalocean_invalid_request" ||
              error.code === "digitalocean_forbidden"
            ? 400
            : 502;
    return reply.status(status).send({ error: error.code, message: error.message });
  }
  logEvent("error", "databases.request_failed", {
    correlationId: request.id,
    message: errorMessage(error),
  });
  throw error;
}

export const databaseRoutes: FastifyPluginAsync = async (app) => {
  app.get("/databases", async (request) => {
    const team = teamFrom(request);
    const [databases, clusters] = await Promise.all([
      listDatabases(team.id),
      listAvailableClusters(team.id),
    ]);
    return {
      data: databases,
      meta: {
        team,
        clusters,
        defaultEnvironmentNames: DEFAULT_DATABASE_ENVIRONMENT_NAMES,
      },
    };
  });

  app.post("/databases", async (request, reply) => {
    const body = createDatabaseBody.safeParse(request.body);
    if (!body.success) return validationError(reply, body.error);
    if (!canMutate(teamFrom(request).role))
      return reply.status(403).send({ error: "team_write_required" });
    try {
      return reply.status(201).send({ data: await createDatabase(actor(request), body.data) });
    } catch (error) {
      return failure(request, reply, error);
    }
  });

  app.delete("/databases/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.status(400).send({ error: "validation_error" });
    if (!canMutate(teamFrom(request).role))
      return reply.status(403).send({ error: "team_write_required" });
    try {
      await deleteDatabase(actor(request), params.data.id);
      return reply.status(204).send();
    } catch (error) {
      return failure(request, reply, error);
    }
  });

  app.get("/databases/:id/credentials", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.status(400).send({ error: "validation_error" });
    if (!canMutate(teamFrom(request).role))
      return reply.status(403).send({ error: "team_write_required" });
    try {
      reply.header("Cache-Control", "no-store");
      return { data: await databaseCredentials(actor(request), params.data.id) };
    } catch (error) {
      return failure(request, reply, error);
    }
  });

  app.post("/databases/:id/rotate-password", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.status(400).send({ error: "validation_error" });
    if (!canMutate(teamFrom(request).role))
      return reply.status(403).send({ error: "team_write_required" });
    try {
      await rotateDatabasePassword(actor(request), params.data.id);
      return { data: { rotated: true } };
    } catch (error) {
      return failure(request, reply, error);
    }
  });

  app.post("/databases/:id/links", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = linkBody.safeParse(request.body ?? {});
    if (!params.success) return reply.status(400).send({ error: "validation_error" });
    if (!body.success) return validationError(reply, body.error);
    if (!canMutate(teamFrom(request).role))
      return reply.status(403).send({ error: "team_write_required" });
    try {
      return reply.status(201).send({
        data: await linkDatabase(actor(request), {
          applicationId: body.data.applicationId,
          databaseId: params.data.id,
          environmentNames: body.data.environmentNames,
        }),
      });
    } catch (error) {
      return failure(request, reply, error);
    }
  });

  app.patch("/database-links/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = updateLinkBody.safeParse(request.body ?? {});
    if (!params.success) return reply.status(400).send({ error: "validation_error" });
    if (!body.success) return validationError(reply, body.error);
    if (!canMutate(teamFrom(request).role))
      return reply.status(403).send({ error: "team_write_required" });
    try {
      return { data: await updateLink(actor(request), params.data.id, body.data.environmentNames) };
    } catch (error) {
      return failure(request, reply, error);
    }
  });

  app.delete("/database-links/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.status(400).send({ error: "validation_error" });
    if (!canMutate(teamFrom(request).role))
      return reply.status(403).send({ error: "team_write_required" });
    try {
      return { data: await unlinkDatabase(actor(request), params.data.id) };
    } catch (error) {
      return failure(request, reply, error);
    }
  });

  /* Clusters registered for provisioning */

  app.post("/database-clusters", async (request, reply) => {
    const body = registerBody.safeParse(request.body);
    if (!body.success) return validationError(reply, body.error);
    if (!canAdminister(teamFrom(request).role))
      return reply.status(403).send({ error: "team_admin_required" });
    try {
      return reply.status(201).send({
        data: await registerCluster(actor(request), body.data.integrationId, body.data.externalClusterId),
      });
    } catch (error) {
      return failure(request, reply, error);
    }
  });

  app.delete("/database-clusters/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.status(400).send({ error: "validation_error" });
    if (!canAdminister(teamFrom(request).role))
      return reply.status(403).send({ error: "team_admin_required" });
    try {
      await unregisterCluster(actor(request), params.data.id);
      return reply.status(204).send();
    } catch (error) {
      return failure(request, reply, error);
    }
  });

  app.put("/database-clusters/:id/sharing", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = sharingBody.safeParse(request.body);
    if (!params.success || !body.success)
      return reply.status(400).send({ error: "validation_error" });
    const user = userFrom(request);
    if (!user.isPlatformAdmin || user.supportUserId)
      return reply.status(403).send({ error: "platform_admin_required" });
    if (!canAdminister(teamFrom(request).role))
      return reply.status(403).send({ error: "team_admin_required" });
    try {
      await setClusterSharing(actor(request), params.data.id, body.data.shared);
      return { data: { shared: body.data.shared } };
    } catch (error) {
      return failure(request, reply, error);
    }
  });

  /* DigitalOcean account management */

  app.get("/digitalocean/resources", async (request, reply) => {
    if (!canAdminister(teamFrom(request).role))
      return reply.status(403).send({ error: "team_admin_required" });
    reply.header("Cache-Control", "no-store");
    return { data: await listDigitalOceanResources(teamFrom(request).id) };
  });

  app.get("/digitalocean/:integrationId/database-options", async (request, reply) => {
    const params = integrationParams.safeParse(request.params);
    if (!params.success) return reply.status(400).send({ error: "validation_error" });
    if (!canAdminister(teamFrom(request).role))
      return reply.status(403).send({ error: "team_admin_required" });
    try {
      return {
        data: await digitalOceanDatabaseOptions(teamFrom(request).id, params.data.integrationId),
      };
    } catch (error) {
      return failure(request, reply, error);
    }
  });

  app.post("/digitalocean/:integrationId/clusters", async (request, reply) => {
    const params = integrationParams.safeParse(request.params);
    const body = createClusterBody.safeParse(request.body);
    if (!params.success) return reply.status(400).send({ error: "validation_error" });
    if (!body.success) return validationError(reply, body.error);
    if (!canAdminister(teamFrom(request).role))
      return reply.status(403).send({ error: "team_admin_required" });
    if (userFrom(request).supportUserId)
      return reply.status(403).send({ error: "support_action_not_allowed" });
    try {
      return reply.status(201).send({
        data: await createDigitalOceanCluster(actor(request), params.data.integrationId, body.data),
      });
    } catch (error) {
      return failure(request, reply, error);
    }
  });

  app.delete("/digitalocean/:integrationId/clusters/:clusterId", async (request, reply) => {
    const params = doClusterParams.safeParse(request.params);
    if (!params.success) return reply.status(400).send({ error: "validation_error" });
    if (!canAdminister(teamFrom(request).role))
      return reply.status(403).send({ error: "team_admin_required" });
    if (userFrom(request).supportUserId)
      return reply.status(403).send({ error: "support_action_not_allowed" });
    try {
      await deleteDigitalOceanCluster(actor(request), params.data.integrationId, params.data.clusterId);
      return reply.status(204).send();
    } catch (error) {
      return failure(request, reply, error);
    }
  });
};

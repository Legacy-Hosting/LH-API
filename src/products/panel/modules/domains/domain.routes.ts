import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import type { RowDataPacket } from "mysql2";
import { z } from "zod";
import {
  DomainRetryError,
  retryDomainProvisioning,
} from "./domain-provisioning.service.js";
import { database } from "../../../../core/database/mysql.js";
import type { SessionUser } from "../../../../shared/modules/auth/auth.types.js";
import { teamFrom } from "../../../../shared/modules/teams/team.context.js";

export const domainRoutes: FastifyPluginAsync = async (app) => {
  app.get("/domains", async (request) => {
    const team = teamFrom(request);
    const [domains] = await database().query<
      (RowDataPacket & {
        id: string;
        hostname: string;
        rootDomain: string;
        recordType: string;
        dnsTarget: string;
        proxied: number;
        status: string;
        proxyStatus: string;
        certificateRenewedAt: Date | null;
        certificateExpiresAt: Date | null;
        lastError: string | null;
        certificateErrorCode: string | null;
        certificateRetryAt: Date | null;
        nodeName: string | null;
      })[]
    >(
      `SELECT BIN_TO_UUID(d.id) AS id,d.hostname,d.root_domain AS rootDomain,d.record_type AS recordType,
              d.dns_target AS dnsTarget,d.proxied,d.status,d.proxy_status AS proxyStatus,
              d.certificate_renewed_at AS certificateRenewedAt,d.certificate_expires_at AS certificateExpiresAt,
              d.last_error AS lastError,d.certificate_error_code AS certificateErrorCode,
              d.certificate_retry_at AS certificateRetryAt,n.name AS nodeName
       FROM domains d
       LEFT JOIN application_domains ad ON ad.domain_id=d.id
       LEFT JOIN applications a ON a.id=ad.application_id
       LEFT JOIN nodes n ON n.id=a.node_id
       WHERE d.team_id=UUID_TO_BIN(?) ORDER BY d.hostname`,
      [team.id],
    );
    const user = (request as FastifyRequest & { sessionUser: SessionUser })
      .sessionUser;
    return {
      data: domains.map((domain) => ({
        ...domain,
        dnsTarget: user.isPlatformAdmin ? domain.dnsTarget : undefined,
        nodeName: user.isPlatformAdmin ? domain.nodeName : undefined,
        proxied: Boolean(domain.proxied),
        reauthorizationRequired:
          domain.certificateErrorCode === "cloudflare_reauthorization_required",
      })),
      meta: { team, cnameTargetManagedByNode: true },
    };
  });

  app.post("/domains/:domainId/retry-provisioning", async (request, reply) => {
    const params = z
      .object({ domainId: z.string().uuid() })
      .safeParse(request.params);
    if (!params.success)
      return reply.status(400).send({ error: "validation_error" });
    const team = teamFrom(request);
    if (!["owner", "administrator", "developer"].includes(team.role))
      return reply.status(403).send({ error: "team_write_required" });
    const user = (request as FastifyRequest & { sessionUser: SessionUser })
      .sessionUser;
    try {
      const result = await retryDomainProvisioning({
        domainId: params.data.domainId,
        teamId: team.id,
        userId: user.id,
        correlationId: request.id,
      });
      return reply.status(202).send({ data: result });
    } catch (error) {
      if (error instanceof DomainRetryError)
        return reply
          .status(error.status)
          .send({ error: error.code, message: error.message });
      throw error;
    }
  });
};

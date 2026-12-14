import "dotenv/config";
import { z } from "zod";

const booleanFromString = z
  .enum(["true", "false"])
  .default("false")
  .transform((value) => value === "true");

const schema = z
  .object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(8080),
  PANEL_ORIGIN: z.string().url().default("http://localhost:5173"),
  TRUST_PROXY: booleanFromString,
  BODY_LIMIT_BYTES: z.coerce.number().int().min(65536).max(10485760).default(1048576),
  RATE_LIMIT_MAX: z.coerce.number().int().min(10).max(10000).default(300),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(3600000).default(60000),
  ALLOW_LEGACY_AGENT_SIGNATURES: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  AGENT_DISTRIBUTION_DIRECTORY: z.string().min(1).optional(),
  DATABASE_URL: z.string().min(1).optional(),
  DATABASE_SSL_CA: z.string().min(1).optional(),
  DATABASE_CONNECT_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(30_000)
    .default(5_000),
  DATABASE_HEALTH_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(500)
    .max(10_000)
    .default(3_000),
  DATABASE_HEALTH_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(60_000)
    .default(5_000),
  SESSION_COOKIE_DOMAIN: z.string().optional(),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  SSO_INTERNAL_URL: z.string().url().optional(),
  SSO_ISSUER: z.string().url().optional(),
  SSO_JWKS_URL: z.string().url().optional(),
  HUB_SSO_AUDIENCE: z.string().min(1).max(200).default("lh-hub"),
  HUB_INTERNAL_TOKEN: z.string().min(32).optional(),
  HUB_INTERNAL_URL: z.string().url().default("https://hub.legacyhosting.xyz"),
  SSO_IDENTITY_BRIDGE_TOKEN: z.string().min(32).optional(),
  SSO_CLIENT_ID: z.string().regex(/^[a-z0-9][a-z0-9_-]{2,63}$/).optional(),
  SSO_CLIENT_SECRET: z.string().min(32).optional(),
  SSO_REDIRECT_URI: z.string().url().optional(),
  SSO_RESOURCE: z.string().url().optional(),
  SSO_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(15_000).default(5_000),
  WEBAUTHN_RP_NAME: z.string().default("Legacy Hosting"),
  WEBAUTHN_RP_ID: z.string().default("localhost"),
  WEBAUTHN_ORIGIN: z.string().url().default("http://localhost:5173"),
  INITIAL_ADMIN_TOKEN: z.string().min(32).optional(),
  CREDENTIAL_ENCRYPTION_KEY: z.string().min(1).optional(),
  CSRF_SECRET: z.string().min(32).optional(),
  CLOUDFLARE_OAUTH_CLIENT_ID: z.string().min(1).optional(),
  CLOUDFLARE_OAUTH_CLIENT_SECRET: z.string().min(1).optional(),
  CLOUDFLARE_OAUTH_REDIRECT_URI: z.string().url().optional(),
  CLOUDFLARE_OAUTH_API_ORIGIN: z
    .string()
    .url()
    .default("https://api.cloudflare.com"),
  CLOUDFLARE_OAUTH_TOKEN_AUTH_METHOD: z
    .enum(["client_secret_basic", "client_secret_post"])
    .default("client_secret_basic"),
  CLOUDFLARE_OAUTH_SCOPES: z
    .string()
    .default("dns.read dns.write zone.read user-details.read offline_access"),
  DIGITALOCEAN_OAUTH_CLIENT_ID: z.string().min(1).optional(),
  DIGITALOCEAN_OAUTH_CLIENT_SECRET: z.string().min(1).optional(),
  DIGITALOCEAN_OAUTH_REDIRECT_URI: z.string().url().optional(),
  DIGITALOCEAN_OAUTH_SCOPES: z.string().default("read write"),
  DIGITALOCEAN_API_ORIGIN: z
    .string()
    .url()
    .default("https://api.digitalocean.com"),
  ACME_EMAIL: z.string().email().optional(),
  CERTIFICATE_RENEWAL_DAYS: z.coerce.number().int().min(7).max(60).default(30),
  CERTIFICATE_SCHEDULER_INTERVAL_MINUTES: z.coerce
    .number()
    .int()
    .min(5)
    .max(1440)
    .default(30),
  CERTIFICATE_SCHEDULER_BATCH_SIZE: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20),
  GITHUB_APP_ID: z.string().min(1).optional(),
  GITHUB_APP_SLUG: z.string().min(1).optional(),
  GITHUB_CLIENT_ID: z.string().min(1).optional(),
  GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
  GITHUB_OAUTH_REDIRECT_URI: z.string().url().optional(),
  GITHUB_APP_PRIVATE_KEY_BASE64: z.string().min(1).optional(),
  GITHUB_WEBHOOK_SECRET: z.string().min(32).optional(),
  GITHUB_API_VERSION: z.string().default("2026-03-10"),
  GITHUB_HUB_FORWARD_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(15_000).default(5_000),
  MONITORING_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(10_000)
    .max(300_000)
    .default(30_000),
  RESEND_API_KEY: z.string().min(1).optional(),
  ALERT_EMAIL_FROM: z.string().email().optional(),
  })
  .superRefine((value, context) => {
    if (value.NODE_ENV === "production" && !value.CSRF_SECRET) {
      context.addIssue({
        code: "custom",
        path: ["CSRF_SECRET"],
        message: "CSRF_SECRET is required in production",
      });
    }
    if (value.NODE_ENV === "production") {
      for (const key of [
        "HUB_INTERNAL_TOKEN",
        "SSO_INTERNAL_URL",
        "SSO_ISSUER",
        "SSO_JWKS_URL",
        "SSO_IDENTITY_BRIDGE_TOKEN",
        "SSO_CLIENT_ID",
        "SSO_CLIENT_SECRET",
        "SSO_REDIRECT_URI",
        "SSO_RESOURCE",
      ] as const) {
        if (!value[key]) {
          context.addIssue({
            code: "custom",
            path: [key],
            message: `${key} is required in production`,
          });
        }
      }
      for (const key of [
        "SSO_INTERNAL_URL",
        "SSO_ISSUER",
        "SSO_JWKS_URL",
        "SSO_REDIRECT_URI",
        "SSO_RESOURCE",
      ] as const) {
        const configured = value[key];
        if (configured && new URL(configured).protocol !== "https:") {
          context.addIssue({
            code: "custom",
            path: [key],
            message: `${key} must use HTTPS in production`,
          });
        }
      }
      if (
        value.SSO_ISSUER &&
        value.SSO_JWKS_URL &&
        new URL(value.SSO_ISSUER).origin !== new URL(value.SSO_JWKS_URL).origin
      ) {
        context.addIssue({
          code: "custom",
          path: ["SSO_JWKS_URL"],
          message: "SSO_JWKS_URL must use the configured issuer origin",
        });
      }
    }
    if (value.NODE_ENV === "production" && !value.CREDENTIAL_ENCRYPTION_KEY) {
      context.addIssue({
        code: "custom",
        path: ["CREDENTIAL_ENCRYPTION_KEY"],
        message: "CREDENTIAL_ENCRYPTION_KEY is required in production",
      });
    }
    if (value.NODE_ENV === "production" && !value.DATABASE_SSL_CA) {
      context.addIssue({
        code: "custom",
        path: ["DATABASE_SSL_CA"],
        message: "DATABASE_SSL_CA is required in production",
      });
    }
    if (
      value.NODE_ENV === "production" &&
      !value.AGENT_DISTRIBUTION_DIRECTORY
    ) {
      context.addIssue({
        code: "custom",
        path: ["AGENT_DISTRIBUTION_DIRECTORY"],
        message: "AGENT_DISTRIBUTION_DIRECTORY is required in production",
      });
    }
  });

export const env = schema.parse(process.env);

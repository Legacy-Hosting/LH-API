-- Reliable Cloudflare OAuth refresh, agent command lifecycle and certificate retries.
--
-- Additive and backwards compatible: only new nullable/defaulted columns and
-- secondary indexes. No existing row is modified, so code from the previous
-- release keeps working against this schema (it ignores the new columns).
-- On MySQL 8.0 every statement below is executed as INSTANT (columns) or as an
-- online INPLACE index build, so production reads and writes continue. See docs/certificate-recovery.md
-- for the rollback statements.

-- Cloudflare integrations: optimistic version for compare-and-swap token writes,
-- and an explicit authorization state so a revoked grant is not retried forever.
ALTER TABLE integrations
  ADD COLUMN credentials_version INT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN auth_status ENUM('connected','reauthorization_required') NOT NULL DEFAULT 'connected',
  ADD COLUMN auth_error_code VARCHAR(80) NULL,
  ADD COLUMN auth_error_at TIMESTAMP(3) NULL,
  ADD COLUMN last_refreshed_at TIMESTAMP(3) NULL,
  ADD COLUMN refresh_failure_count INT UNSIGNED NOT NULL DEFAULT 0;

-- Agent command queue: delivery is separated from preparation.
--   available_at          earliest time the command may be claimed (retry backoff)
--   delivered_at          set only when a prepared command is handed to the agent
--   preparation_attempts  failed server-side preparations (not agent attempts)
--   last_error_code       machine readable reason of the last failure
--   correlation_id        ties a command to the scheduler run / request that queued it
--   domain_ref            virtual column for indexed per-domain de-duplication
ALTER TABLE node_commands
  ADD COLUMN available_at TIMESTAMP(3) NULL,
  ADD COLUMN delivered_at TIMESTAMP(3) NULL,
  ADD COLUMN preparation_attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN last_error_code VARCHAR(80) NULL,
  ADD COLUMN correlation_id VARCHAR(64) NULL,
  ADD COLUMN domain_ref VARCHAR(36)
    GENERATED ALWAYS AS (LEFT(JSON_UNQUOTE(JSON_EXTRACT(payload,'$.domainId')),36)) VIRTUAL;

ALTER TABLE node_commands
  ADD KEY ix_node_command_claim_ready (node_id, status, available_at, created_at),
  ADD KEY ix_node_command_lease_expiry (status, lease_expires_at),
  ADD KEY ix_node_command_domain_active (domain_ref, status);

-- Domains: per-domain certificate retry state so failures back off instead of
-- being re-queued on every scheduler run.
ALTER TABLE domains
  ADD COLUMN certificate_retry_at TIMESTAMP(3) NULL,
  ADD COLUMN certificate_failure_count SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN certificate_error_code VARCHAR(80) NULL;

ALTER TABLE domains
  ADD KEY ix_domain_certificate_retry (certificate_retry_at);

-- DigitalOcean OAuth connections and customer databases on DigitalOcean
-- managed MySQL clusters, attachable to applications as generated environment.

ALTER TABLE integrations
  MODIFY COLUMN provider ENUM('github','cloudflare','digitalocean') NOT NULL;

ALTER TABLE oauth_authorization_states
  MODIFY COLUMN provider ENUM('cloudflare','github','digitalocean') NOT NULL;

-- A DigitalOcean cluster registered for database provisioning. The owning team
-- reaches it through its own DigitalOcean integration. A platform admin may
-- share a cluster so every workspace can create databases on it.
CREATE TABLE database_clusters (
  id BINARY(16) PRIMARY KEY,
  team_id BINARY(16) NOT NULL,
  integration_id BINARY(16) NOT NULL,
  external_cluster_id VARCHAR(64) NOT NULL,
  name VARCHAR(191) NOT NULL,
  engine VARCHAR(32) NOT NULL,
  region VARCHAR(32) NULL,
  host VARCHAR(253) NOT NULL,
  port INT UNSIGNED NOT NULL,
  encrypted_ca MEDIUMBLOB NULL,
  shared_with_customers BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  deleted_at TIMESTAMP(3) NULL,
  UNIQUE KEY uq_database_cluster_external (integration_id, external_cluster_id),
  KEY ix_database_cluster_team (team_id, deleted_at),
  KEY ix_database_cluster_shared (shared_with_customers, deleted_at),
  CONSTRAINT fk_database_cluster_team FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE,
  CONSTRAINT fk_database_cluster_integration FOREIGN KEY (integration_id) REFERENCES integrations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE managed_databases (
  id BINARY(16) PRIMARY KEY,
  team_id BINARY(16) NOT NULL,
  cluster_id BINARY(16) NOT NULL,
  display_name VARCHAR(80) NOT NULL,
  database_name VARCHAR(64) NOT NULL,
  username VARCHAR(32) NOT NULL,
  encrypted_password MEDIUMBLOB NULL,
  status ENUM('provisioning','ready','error','deleting') NOT NULL DEFAULT 'provisioning',
  last_error VARCHAR(500) NULL,
  created_by BINARY(16) NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  deleted_at TIMESTAMP(3) NULL,
  -- Generated column so names stay unique among live rows only.
  live_marker TINYINT AS (IF(deleted_at IS NULL, 1, NULL)) STORED,
  UNIQUE KEY uq_managed_database_name (cluster_id, database_name, live_marker),
  UNIQUE KEY uq_managed_database_user (cluster_id, username, live_marker),
  KEY ix_managed_database_team (team_id, deleted_at),
  CONSTRAINT fk_managed_database_team FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE,
  CONSTRAINT fk_managed_database_cluster FOREIGN KEY (cluster_id) REFERENCES database_clusters(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE application_database_links (
  id BINARY(16) PRIMARY KEY,
  application_id BINARY(16) NOT NULL,
  managed_database_id BINARY(16) NOT NULL,
  environment_names JSON NOT NULL,
  created_by BINARY(16) NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_application_database (application_id, managed_database_id),
  KEY ix_application_database_database (managed_database_id),
  CONSTRAINT fk_application_database_application FOREIGN KEY (application_id) REFERENCES applications(id) ON DELETE CASCADE,
  CONSTRAINT fk_application_database_database FOREIGN KEY (managed_database_id) REFERENCES managed_databases(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

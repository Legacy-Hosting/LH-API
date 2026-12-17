# Changelog

## 1.5.2 — 2026-12-17

- A node agent can run several commands at once (LH-Agent 1.0.39). The claim now leases at most one command per application at a time (log snapshots excepted) and one certificate command (`configure_proxy`, `renew_certificate`) per node; otherwise the queue stays first in, first out. Claims for one node are serialized with a named MySQL lock, so two concurrent claims can never lease two commands of the same application.

## 1.5.1 — 2026-12-17

- Same as 1.5.0 without the agent command-claim changes, which were included by mistake and are not finished.

## 1.5.0 — 2026-12-17 (not deployed)

- Creating an application can connect a database: an existing one of the workspace, or a new one created on an available cluster. The link is saved in the same transaction as the application, so the first deploy already gets the database variables, with default or custom names. A new database is removed again if the application cannot be created.

## 1.4.5 — 2026-12-14

- Fix push auto-deploy for repositories that also have an org or repository webhook: GitHub sends both copies with the same delivery id, and when the copy without an installation id arrived first the GitHub App copy was dropped as a duplicate. The App copy now takes over that row and queues the deploys, without forwarding the push to Hub twice.

## 1.4.4 — 2026-12-14

- Fix new database users being denied access to their own database on DigitalOcean MySQL 8.4: with `partial_revokes` on, database names in grants are literal, so the name is no longer escaped there.
- Before a database is offered, connect as its new user and create and drop a table; on failure everything is removed and the error is shown.

## 1.4.3 — 2026-12-14

- Fix the GitHub App install return: GitHub sends the user back to the callback without our state after installing the App or changing its repository access, which failed with `invalid_github_callback`. The API now sends the user to Settings → Integrations, where the panel finishes the connection with a fresh authorization.

## 1.4.2 — 2026-12-14

- Fix database creation on DigitalOcean clusters: the grant check now reads identifiers quoted with double quotes (the clusters run with `ANSI_QUOTES`), so a correctly isolated user is no longer rejected.
- Report database and DigitalOcean failures as 422 with their message, instead of 502, which the panel showed as "API temporarily unavailable".

## 1.4.1 — 2026-12-14

- The DigitalOcean connection, cluster management and cluster registration are for platform admins only. Clusters added to the panel are offered to every workspace for new databases.

## 1.4.0 — 2026-12-14

- Connect DigitalOcean through OAuth (Settings → Integrations). Tokens are encrypted, refreshed before expiry under a row lock, and revoked on disconnect.
- Manage DigitalOcean managed database clusters from the panel: list, create and delete MySQL clusters, and register a cluster for customer databases. Platform admins can share a registered cluster with every workspace.
- Customer databases: create a MySQL database with its own user on an available cluster. The user is granted only its own database (wildcards escaped) and the grants are verified before the database is offered; anything created is removed on failure. Show connection details, rotate the password and delete the database.
- Connect a database to an application. Deploy, start and restart commands receive host, port, username, password, database name and the cluster CA as base64, under default names (`DB_HOST`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD`, `DB_DATABASE`, `DB_CA_BASE64`) or names chosen per application.
- Migration 031 adds `database_clusters`, `managed_databases` and `application_database_links`, and the `digitalocean` provider.

## 1.3.8 — 2026-12-12

- Allow `dotnet` as the executable for application processes and for install, build and check commands, so .NET applications can be deployed.

## 1.3.7 — 2026-12-04

- Hold a deploy while its application still has a queued or running proxy/certificate command, so a new application is not built before its hostname has a certificate. The first deploy of a new application is also held until its DNS record and proxy command are queued (the hold lapses after 10 minutes as a safety net).

## 1.3.6 — 2026-12-04

- Delete an application's domains when its delete command succeeds: remove the Cloudflare record and the domain row so the hostname can be claimed again. Domains still linked to a live application are kept, and a failed DNS removal leaves the domain in the error state.

## 1.3.5 — 2026-12-04

- Set the runtime version constant and read it in the readiness test; the 1.3.3 and 1.3.4 release builds were blocked before signing or deployment.
- Fix application creation failing with "name or hostname already in use": port allocation now counts soft-deleted applications that still hold a port, and ports are released when a delete command succeeds.
- Report node port collisions as `node_port_conflict` and log the underlying unique-key error.
- Include the unreleased Cloudflare OAuth refresh, agent command queue and certificate renewal reliability changes (migration 030).
- Update zod to 4.6.7 (GHSA-mrhx-c7xc-m3w5).

## 1.3.2 — 2026-10-06

- Allow application edits to add public Web/API processes with separate hostnames in workspace-connected Cloudflare zones.
- Save dedicated domains and process settings atomically; preserve existing process IDs, assigned ports and encrypted environment values.
- Provision CNAME and hostname-specific HTTPS routes after saving, with retryable warnings for partial provisioning failures.
- Reject hostname ownership conflicts and shared-alias misuse; defer provisioning for disabled processes.
- Add isolated MySQL and service-level regression tests. No new production database migrations.

# Changelog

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

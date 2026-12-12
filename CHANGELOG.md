# Changelog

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

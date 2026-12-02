# Cloudflare OAuth, sertifikater og agent-kommandokø – rotårsaker, løsning og drift

Gjelder LH-API (neste versjon etter 1.3.2), LH-Agent og LH-Panel.
Produksjon ved feilsøkingstidspunktet: LH-API 1.0.31 og `lh-certificate-worker`
1.0.31 fra `/opt/legacy-hosting/releases/1.0.31/LH-API`, LH-Agent 1.0.35 på
`ams3-web-01`, Node.js 24.21.0.

Ingen produksjonsdata, DNS-poster, sertifikater eller Cloudflare-integrasjoner er
endret i dette arbeidet. Alt under «Operasjonelle steg» utføres manuelt av en
operatør.

---

## 0. Funn fra produksjon (lesende kontroll 2026-12-02)

Kun `SELECT`/`SHOW` i en `READ ONLY`-transaksjon, samt `pm2 list` og filnavn. Ingenting er endret.

- **Databasen er på migrasjon 029**, ikke 020. 021–029 ble kjørt 2026-09-27 av en annen
  API-installasjon. MySQL viser at brukeren `legacy-hosting` er koblet til fra **både**
  `ams3-web-01` og `ams3-api-01`.
- **ams3-web-01 kjører fortsatt gamle 1.0.31-prosesser** (`lh-api`, `lh-certificate-worker`,
  `lh-monitoring-worker`) fra `/opt/legacy-hosting/releases/1.0.31`, med `api.env` fra
  2026-09-24. `lh-api` der ser ikke ut til å få trafikk (ingen tilkoblinger på :8080, loggen
  sist skrevet 27.11.), men **sertifikat-workeren der er aktiv** og legger 6 kommandoer i kø
  hver 6. time.
- **To schedulere kjører mot samme database**: 40–42 feilede `renew_certificate` per døgn for
  5–6 domener, mens workeren på web-01 alene står for 24. Resten kommer mest sannsynlig fra
  en worker på ams3-api-01. 480 feilede kommandoer siden 2026-11-17.
- **Cloudflare-integrasjonen for teamet med `legacyh.dev`/`legacyhosting.xyz`**
  (21 soner) ble sist fornyet 2026-10-02 18:15. Integrasjonen for `vangbilpleie.no` sist
  2026-09-25. Integrasjonen for `nxp.team`/`norskonlinerollespill.no` fungerer (fornyet 23.11.).
  Feilene startet 17.11. fordi det var da de første sertifikatene kom innenfor 30-dagersvinduet.
- To API-installasjoner som deler database og Cloudflare-credentials er nøyaktig scenariet i
  R2.1 (samtidig refresh med roterende refresh-token). Det er den mest sannsynlige årsaken til
  `invalid_grant`, men det kan ikke bevises i ettertid.
- **Frist:** `tg.legacyh.dev` og `vaktleder.legacyh.dev` utløper 2026-12-17, `nrk` 12-18,
  `angel` og `vangbilpleie.no` 12-23, `laettis` 12-31.

**Bekreftet på ams3-api-01 samme dag:** der kjører `lh-api`, `lh-certificate-worker` og
`lh-monitoring-worker` **1.3.2** fra `/opt/legacy-hosting/api/current -> releases/1.3.2`, med
fullstendig `api.env` (SSO-*, `HUB_INTERNAL_TOKEN`, `AGENT_DISTRIBUTION_DIRECTORY` m.fl.) og
backup-verktøyene i `/usr/local/lib/legacy-hosting-ops`. Workeren der legger også 6 kommandoer i
kø hver 6. time (00:14, 06:14 …), mens web-01 gjør det 02:05, 08:05 …. Agent-claims og
`invalid_grant` (1506 linjer siden 2026-11-17) skjer i `lh-api` 1.3.2 på api-01.

Det betyr at **den faktiske produksjons-API-en er 1.3.2**, ikke 1.0.31. Utrullingen er derfor
1.3.2 → 1.3.3 med bare migrasjon 030, via `deploy-release.sh` på api-01. Bekymringen i 5.1 om
oppgraderingshopp fra 1.0.31 og manglende miljøvariabler gjelder ikke.

**Konsekvens for utrullingen:** rettelsen skal deployes der den aktive API-en kjører
(ams3-api-01, ny katalogstruktur), og de gamle 1.0.31-prosessene på ams3-web-01
(`lh-api`, `lh-certificate-worker`, `lh-monitoring-worker`, **ikke** `lh-agent`) bør stoppes
etter godkjenning, slik at bare én scheduler og én refresh-kilde finnes. Avsnitt 5.1 under
beskriver den generelle prosedyren; dette funnet går foran der de er i konflikt.

---

## 1. Rotårsaker

Kodene i de berørte filene er funksjonelt uendret fra 1.0.31 til 1.3.2, så alle
punktene gjelder produksjon.

### R1 – Kommandoer ble stående `leased` når klargjøring feilet (bekreftet i koden)

`claimAgentCommand()` committet `status='leased'`, `attempts+1` og en 30-minutters
lease **før** den hentet Cloudflare-token og ACME-konfigurasjon. Når
`cloudflareAccessForZone()` kastet (`invalid_grant`), fikk agenten HTTP 500 og
ingen kommando, men raden ble stående `leased` med `output=NULL`. Etter 30 min
ble den lagt tilbake i køen, og etter tre runder satt til `failed` med
«Command lease expired too many times». Lease ble brukt som feilhåndtering, og
`attempts` talte klargjøringsfeil som om agenten hadde kjørt kommandoen. Det er
nøyaktig mønsteret for de seks domenene (`attempts=3`, `output=NULL`, samme node).
Domenet ble i tillegg stående `configuring` fordi ingenting oppdaterte det.

### R2 – Cloudflare OAuth-refresh var ikke trygg ved samtidighet

`cloudflareAccessForZone()` gjorde refresh uten låsing, i alle prosesser og
samtidige requester. Svakheter:

1. To samtidige kall (panel-request + agent-claim, eller to API-prosesser under
   en deploy) kunne refreshe med samme refresh-token. Ved roterende refresh-token
   gir det andre kallet `invalid_grant`, og ved gjenbruksdeteksjon kan hele
   grantet bli tilbakekalt.
2. Lagringen var en ubetinget `UPDATE`: et eldre token-sett kunne overskrive et
   nyere.
3. Hvis Cloudflare svarte, men lagringen feilet (eller requesten timet ut etter
   at Cloudflare hadde behandlet den), gikk det nye refresh-tokenet tapt. Neste
   forsøk brukte det gamle → `invalid_grant`.
4. `invalid_grant` ble behandlet som en vanlig feil og forsøkt på nytt ved hvert
   kall, uten status i panelet. Det eneste sporet var `domains.last_error`.

Hvilken av 1–3 (eller en tilbakekalling/utløp hos Cloudflare) som utløste
`invalid_grant` i produksjon kan ikke avgjøres fra koden alene. Uansett er
grantet nå permanent ugyldig, og **Cloudflare må autoriseres på nytt** (se 5.2).
Kryptering/dekryptering (AES-256-GCM, `secrets.ts`) er korrekt; dekrypteringsfeil
gir nå en egen feiltype og blir ikke forvekslet med tilbakekalt grant.

### R3 – Hvorfor `jul.legacyh.dev` ikke var blant de seks

Scheduleren tar bare med domener med `domains.status='active'` (DNS-posten er
opprettet). `jul.legacyh.dev` fikk `status='error'` og `proxy_status='error'` fra
`provisionCloudflareCname()` i application-tjenesten: CNAME-opprettelsen feilet
fordi den samme refreshen feilet med `invalid_grant`. DNS-posten ble altså aldri
laget, og det fantes ingen automatisk ny DNS-provisjonering for et primærdomene.
Det skyldes altså `status`, ikke `application_domains`, sertifikatmetadata eller
manglende applikasjon. Riktig oppførsel er å ikke utstede sertifikat før DNS
finnes. Løsningen er et kontrollert «Retry» per domene (se 5.3).

### R4 – Andre feil i sertifikatflyten

- Scheduleren satte `proxy_status='configuring'` før det var sjekket at
  kommandoen kunne leveres (OAuth, agent online, ruter).
- Ingen backoff per domene: feilede domener ble lagt i kø igjen ved hver kjøring.
- Domener uten offentlige ruter ble lagt i kø med `routes: []`. Agenten feiler
  da alltid («At least one proxy route is required»).
- `certificate_renewed_at` ble satt ved enhver vellykket kommando, også når
  certbot (`--keep-until-expiring`) beholdt det gamle sertifikatet.
- Fornyelse av et fungerende sertifikat satte domenet til `configuring`.
- Lease-utløp for sertifikatkommandoer oppdaterte aldri domenet.
- `/commands/progress` kunne forkorte en 30-minutters lease til 5 minutter.
- `completeAgentCommand()` validerte lease i én spørring og oppdaterte i en
  annen uten lease-betingelse (race mot lease-utløp).

### R5 – Versjonsforskjellen (API 1.0.31 / agent 1.0.35)

Ikke en årsak. Mellom 1.0.31 og 1.0.35 la agenten til `mode` og `firewallBans`
i heartbeat (API 1.0.31 ignorerer ukjente felter via zod), `firewallPolicy` i
svaret er valgfritt, og signatur-v2-headerne støttes av 1.0.31. Payload for
claim/progress/result og `application.tls = { cloudflareToken, acmeEmail }` er
identisk. Se kompatibilitetstabellen i 4.

---

## 2. Hva er endret

### LH-API

| Fil | Endring |
| --- | --- |
| `database/migrations/030_certificate_command_reliability.sql` | Ny, kun additiv: kolonner på `integrations`, `node_commands` (inkl. virtuell `domain_ref`) og `domains` + indekser |
| `src/shared/modules/integrations/cloudflare-token-refresh.ts` | Ny: refresh-koordinator (single-flight i prosess + MySQL `GET_LOCK` på tvers av prosesser, dobbeltsjekk, compare-and-swap på `credentials_version`, eksplisitt `invalid_grant`) |
| `src/shared/modules/integrations/cloudflare-errors.ts` | Ny: typede feil (`reauthorization_required`, `temporary`, `configuration`, `zone_not_connected`, `credentials_unreadable`) |
| `src/shared/modules/integrations/cloudflare-oauth.ts` | Typede token-endepunktfeil, validering av token-svar, nettverk/timeout skilt ut |
| `src/shared/modules/integrations/cloudflare-api.ts` | Bruker koordinatoren; `cloudflareZoneConnection()` uten nettverkskall; robust feilhåndtering |
| `src/shared/modules/integrations/integration.routes.ts` | Reconnect nullstiller auth-status og frigjør parkerte domener; `GET /integrations/cloudflare` viser `reauthorizationRequired`; sikker logging |
| `src/products/panel/modules/agent/command-lifecycle.ts` | Ny: ren livssykluspolicy (backoff, maks forsøk, klassifisering) |
| `src/products/panel/modules/agent/agent-command.service.ts` | Ny claim-livssyklus: kort preparation-lease → klargjøring → atomisk levering; kontrollert feil/retry; lease-betinget complete |
| `src/products/panel/modules/domains/certificate-state.ts` | Ny: eneste sted som skriver sertifikatstatus på domener (backoff, metadata kun ved bekreftet suksess) |
| `src/products/panel/modules/domains/domain-provisioning.service.ts`, `domain.routes.ts` | Nytt `POST /panel/domains/:id/retry-provisioning` |
| `src/workers/certificate-scheduler.ts`, `certificate-renewal.ts` | Ny scheduler med leveringssjekk, backoff, dedupe, `--dry-run` |
| `src/shared/observability/log.ts` | Ny: strukturert JSON-logging med redigering av hemmeligheter |
| `src/core/config/env.ts` | `CERTIFICATE_SCHEDULER_INTERVAL_MINUTES` (30), `CERTIFICATE_SCHEDULER_BATCH_SIZE` (20) |
| `tests/*` | 5 nye testfiler (se 3) |

### LH-Agent

`src/core/commands.ts`: strukturerte logglinjer for sertifikatstegene
(`certificate.issuance_started`, `certificate.dns_challenge_requested`,
`certificate.acme_challenge_completed`, `certificate.acme_failed`,
`certificate.issued`). Ingen protokollendring. Valgfri oppgradering.

### LH-Panel

Integrasjoner: «Reauthorization required» med Reconnect-knapp i stedet for
«Connected». Domener: viser `last_error`, og en Retry-knapp for domener med feil.

### Kommando-livssyklus (ny)

```
queued ─claim─▶ leased (klargjøring, delivered_at NULL, lease 2 min)
   ▲              │ ok        → delivered_at=nå, attempts+1, lease 30 min → agent
   │              │ midlertidig feil → queued + backoff (1,2,4… min, maks 1 t), preparation_attempts+1
   │              │ permanent feil   → failed med output + domene/deploy oppdatert
   └─ lease-utløp ┘ levert: retry med backoff, failed etter 3 leveringer
                    ikke levert: tilbake i køen uten å bruke et leveringsforsøk
```

- `attempts` = faktiske leveringer til agenten. `preparation_attempts` = feilede
  klargjøringer (maks 5).
- `SELECT … FOR UPDATE OF c SKIP LOCKED` + betinget `UPDATE … WHERE status='queued'`
  gjør at to agentprosesser aldri får samme kommando.
- Levering skjer bare hvis lease-tokenet fortsatt eies (`markDelivered` er
  betinget). Resultat aksepteres bare med gyldig, ikke-utløpt lease-token.
- En kommando med feil blokkerer aldri køen: claim prøver neste (maks 5 per kall).

---

## 3. Test- og build-resultater (kjørt lokalt 2026-12-02)

Kjørt med Node 26.14.0 og pnpm 12.25 (prosjektet spesifiserer Node 24.21; CI bruker 24.21.0).

| Steg | Resultat |
| --- | --- |
| LH-API `tsc --noEmit` (src) | OK |
| LH-API `tsc` over src + nye testfiler | OK |
| LH-API `tsx --test tests/*.test.ts` | 113 tester: **102 bestått, 0 feilet, 11 hoppet over** |
| LH-API `tsc` (build) | OK |
| LH-Agent `tsc --noEmit` | OK |
| LH-Agent tester | 12: **9 bestått, 0 feilet, 3 hoppet over** (krever Linux/root) |
| LH-Panel `vite build` | OK |

De 11 som hoppes over krever MySQL (`DATABASE_URL`). Det gjelder blant annet
den nye `agent-command-queue.integration.test.ts` (normal claim, samtidige claims,
klargjøringsfeil, retry/backoff, lease-utløp og maks forsøk, complete med
gyldig/ugyldig token, ingen duplisering, OAuth-feil og agent offline i
scheduleren, ACME-feil). De kjører i CI (`API CI`, MySQL 8-service) og ble **ikke**
kjørt lokalt fordi maskinen ikke har MySQL/Docker. Prosjektet har ingen
lint-konfigurasjon; typecheck er eneste statiske kontroll.

Dekning mot kravlisten:

- OAuth: gyldig refresh, `invalid_grant`, utløpt/manglende refresh-token,
  rotasjon, samtidige forsøk i én prosess og på tvers av prosesser,
  databasefeil ved lagring, API-feil (429/5xx/timeout/400), eldre token
  overskriver aldri nyere, reautorisering etter permanent feil, ingen tokens i logg.
- Kø: alle punktene (MySQL-testen + policytester).
- Sertifikater: nytt sertifikat, fornyelse, DNS-/ACME-klassifisering, OAuth-feil,
  agent offline, retry etter midlertidig feil, permanent feil som krever brukerhandling.

---

## 4. Versjonskompatibilitet

| API | Agent | Status |
| --- | --- | --- |
| 1.0.31 | 1.0.31–1.0.35 | Kompatibel (dagens produksjon) |
| 1.3.2 | 1.0.33–1.0.35 | Kompatibel (krever `nodes.agent_mode`, migrasjon 021) |
| ny (1.3.3) | 1.0.31–1.0.35 | Kompatibel. Ingen endring i claim/progress/result-skjema. Eldre agenter mangler bare de nye sertifikatloggene |
| ny (1.3.3) | agent med endringene over | Kompatibel |

---

## 5. Operasjonelle steg

> Alle SQL-spørringer her er **kun lesende** med mindre det står noe annet.
> Ikke skriv tokens, `api.env` eller databasepassord til terminalhistorikk eller chat.

### 5.1 Produksjonsutrulling

**Viktig forutsetning.** Produksjon kjører 1.0.31 fra en eldre katalogstruktur
(`/opt/legacy-hosting/releases/1.0.31/LH-API`). Denne rettelsen er bygget på
1.3.2, som også inneholder migrasjon 021–029 og krever flere miljøvariabler
(SSO-*, `HUB_INTERNAL_TOKEN`, `SSO_IDENTITY_BRIDGE_TOKEN`,
`AGENT_DISTRIBUTION_DIRECTORY`, `DATABASE_SSL_CA`) og strukturen
`/opt/legacy-hosting/api/releases/VERSION` som `deploy-release.sh` bruker. Det er
derfor en oppgradering 1.0.31 → 1.3.3, ikke bare en hotfix. Alternativet er en
backport til 1.0.31-grenen. Det er mulig, men da må scheduleren tilpasses fordi
`nodes.agent_mode` ikke finnes der.

1. **Release:** bump versjon til 1.3.3 i `package.json` og `src/version.ts`, oppdater
   CHANGELOG, la CI (inkl. MySQL-testene) gå grønt, tag `v1.3.3`, og la
   release-workflowen signere arkivet til LH-Releases.
2. **Forhåndssjekk på `ams3-web-01`:**
   - `ops/scripts/validate-production-env.sh /etc/legacy-hosting/api.env` fra den
     nye releasen må passere (den skriver ikke ut hemmeligheter).
   - Bekreft at backup-jobben finnes: `/usr/local/lib/legacy-hosting-ops/backup-mysql.sh`
     og `/etc/legacy-hosting/backups/api.env`.
   - Les nåværende migrasjoner: `SELECT migration FROM schema_migrations ORDER BY migration;`
     (forventet til og med `020_…` på 1.0.31).
3. **Stopp sertifikat-workeren først** slik at ingenting legges i kø under
   overgangen: `pm2 stop lh-certificate-worker`.
4. **Deploy:** `deploy-release.sh ARKIV SHA256 SIGNATUR 1.3.3` (tar backup, kjører
   migrasjon 021–030, bytter release, starter PM2-prosessene og helsesjekker).
   Migrasjon 030 er additiv (INSTANT-kolonner + online-indekser) og endrer ingen rader.
5. **Rett etter deploy, før workeren går fritt:**
   - Tørrkjør: `cd /opt/legacy-hosting/api/current && node dist/workers/certificate-renewal.js --dry-run`
     viser hvilke domener én kjøring ville lagt i kø, uten å skrive noe.
   - Hvis listen er som forventet, la den startede `lh-certificate-worker` kjøre (eller
     `pm2 restart lh-certificate-worker`). Maks 20 domener per kjøring
     (`CERTIFICATE_SCHEDULER_BATCH_SIZE`), hver 30. minutt.
6. **Verifiser:**
   - `curl -fsS http://127.0.0.1:8080/health`
   - `pm2 logs lh-api --lines 200 | grep '"event":"agent.command'`
   - `pm2 logs lh-certificate-worker --lines 200 | grep certificate.scheduler_run`
7. **Agent (valgfritt):** ny agent-release med sertifikatloggene kan rulles ut når
   som helst etterpå; den er ikke nødvendig for rettelsen.

**Rollback**

- Applikasjon: `rollback-release.sh <forrige versjon>` (eller start 1.0.31-prosessene
  på nytt fra den gamle katalogen). Migrasjon 030 kan bli liggende: forrige
  kode ignorerer de nye kolonnene, og `INSERT` i `node_commands` fungerer fordi
  alle nye kolonner har default/NULL eller er virtuelle.
- Bare hvis skjemaet må tilbake (ikke nødvendig for rollback av koden), kjør
  manuelt etter backup:

  ```sql
  ALTER TABLE domains DROP INDEX ix_domain_certificate_retry,
    DROP COLUMN certificate_retry_at, DROP COLUMN certificate_failure_count, DROP COLUMN certificate_error_code;
  ALTER TABLE node_commands DROP INDEX ix_node_command_claim_ready, DROP INDEX ix_node_command_lease_expiry,
    DROP INDEX ix_node_command_domain_active, DROP COLUMN domain_ref, DROP COLUMN correlation_id,
    DROP COLUMN last_error_code, DROP COLUMN preparation_attempts, DROP COLUMN delivered_at, DROP COLUMN available_at;
  ALTER TABLE integrations DROP COLUMN refresh_failure_count, DROP COLUMN last_refreshed_at,
    DROP COLUMN auth_error_at, DROP COLUMN auth_error_code, DROP COLUMN auth_status, DROP COLUMN credentials_version;
  DELETE FROM schema_migrations WHERE migration='030_certificate_command_reliability.sql';
  ```

  Dette er destruktivt for de nye kolonnene og krever eksplisitt godkjenning.

### 5.2 Reautorisere Cloudflare

Gjøres etter deploy (ellers vil gammel kode fortsatt prøve det døde tokenet, men
selve reautoriseringen virker også på 1.0.31).

1. Logg inn i panelet som **owner/administrator** i workspacet som eier
   `legacyh.dev`, `legacyhosting.xyz` og `vangbilpleie.no`.
2. **Settings → Integrations → Cloudflare.** Integrasjonen viser «Reauthorization
   required» (ny versjon). Klikk **Reconnect** (eller «Connect Cloudflare»).
   **Ikke** klikk Disconnect: det sletter credentials og deaktiverer sonene.
3. Godkjenn i Cloudflare med **samme Cloudflare-konto** som før, og velg alle
   kontoer/soner som trengs. Samme konto gir samme `external_account_id`, så den
   eksisterende integrasjonsraden oppdateres. Domener, DNS-poster og sertifikater
   røres ikke.
4. Panelet viser «Cloudflare was connected successfully».
5. Kontroller (kun lesing):

   ```sql
   SELECT BIN_TO_UUID(id) id, display_name, auth_status, auth_error_code,
          token_expires_at, last_refreshed_at, credentials_version, disconnected_at
   FROM integrations WHERE provider='cloudflare';
   SELECT r.display_name zone, r.enabled FROM integration_resources r
   JOIN integrations i ON i.id=r.integration_id
   WHERE i.provider='cloudflare' AND r.resource_type='zone' ORDER BY zone;
   ```

   Forventet: `auth_status='connected'`, ny `token_expires_at`, og alle tre sonene
   `enabled=1`. Mangler en sone, kjør reconnect igjen og velg den.
6. I `pm2 logs lh-api` skal `cloudflare.oauth.connected` vises. Ved feil:
   `cloudflare.oauth.connect_failed` med `errorType` (aldri token-verdier).

Hvis `invalid_grant` kommer tilbake etter en vellykket reconnect, se etter
`cloudflare.oauth.refresh_persist_failed` eller `refresh_lock_timeout` i loggen.
Det skal ikke lenger kunne skje gjennom samtidige refresh.

### 5.3 Få sertifikatene til å fungere igjen for berørte domener

Forutsetter 5.1 og 5.2. Ingen massefornyelse: scheduleren tar maks 20 per kjøring,
og bare domener som faktisk trenger sertifikat.

1. **Status før (kun lesing):**

   ```sql
   SELECT d.hostname, d.status, d.proxy_status, d.certificate_expires_at,
          d.certificate_error_code, d.certificate_retry_at, LEFT(d.last_error,120) last_error
   FROM domains d
   WHERE d.hostname IN ('jul.legacyh.dev','laettis.legacyh.dev','vangbilpleie.no',
     'angel.legacyhosting.xyz','nrk.legacyh.dev','vaktleder.legacyh.dev','tg.legacyh.dev');

   SELECT BIN_TO_UUID(id) id, command_type, status, attempts, preparation_attempts,
          last_error_code, available_at, created_at
   FROM node_commands
   WHERE command_type IN ('configure_proxy','renew_certificate') AND status IN ('queued','leased')
   ORDER BY created_at;
   ```

   Gamle kommandoer som ble `failed` («Command lease expired too many times») er
   historikk og skal **ikke** slettes.

   **Manuell kjøring (ny versjon):** Admin → **Certificates** viser hva neste kjøring ville
   lagt i kø (tørrkjøring), alle domener med utløpsdato, feilkode og neste retry, og en knapp
   **Run check now**. Knappen kjører nøyaktig samme scheduler-runde som workeren (samme utvalg,
   backoff, dedupe og maks `CERTIFICATE_SCHEDULER_BATCH_SIZE`), krever platform admin, logges som
   `certificate.scheduler_manual_run` og auditeres som `certificate.scheduler_run`. API:
   `GET /api/v1/panel/certificates/scheduler`, `POST /api/v1/panel/certificates/scheduler/run`.

2. **De seks domenene** (`status='active'`): ingen handling nødvendig. Etter reconnect
   tar scheduleren dem ved neste kjøring (hver 30. min). Reconnect nullstiller backoff
   for domener parkert med `cloudflare_reauthorization_required`. Vil du ha dem
   umiddelbart, klikk **Retry** på hvert domene under **Domains** i panelet; det legger
   én kommando i kø for det ene domenet.
3. **`jul.legacyh.dev`** (`status='error'`, ingen CNAME): klikk **Retry** under
   **Domains**. Det oppretter CNAME for akkurat dette hostnavnet mot nodens
   `cname_target` (samme som ved opprinnelig opprettelse) og legger én
   `configure_proxy` i kø. Alternativt: lagre applikasjonen på nytt (gjelder bare
   ekstra prosess-hostnavn).
4. **Følg med** (kommando for kommando):

   ```bash
   pm2 logs lh-api --lines 0 | grep -E 'agent.command.(claimed|delivered|preparation_failed|retry_scheduled|permanently_failed|completed)|certificate\.'
   pm2 logs lh-agent --lines 0 | grep -E 'certificate\.'
   ```

   Forventet per domene: `agent.command.claimed` → `preparation_started` →
   `delivered` → (agent) `issuance_started` → `dns_challenge_requested` →
   `acme_challenge_completed` → `issued` → (API) `certificate.issued`.
5. **Status etter:** samme SQL som i steg 1. Forventet `proxy_status='active'`,
   `certificate_expires_at` ca. 90 dager frem, `last_error` NULL.
6. **Feilsøking per feiltype** (`domains.certificate_error_code`):
   - `cloudflare_reauthorization_required`: 5.2 er ikke fullført for den sonens konto.
   - `cloudflare_zone_not_connected`: sonen ble ikke valgt ved reconnect.
   - `cloudflare_dns_failed`: certbot fikk ikke laget TXT-posten. Sjekk at grantet har
     `dns.write` for sonen. Se `/var/log/letsencrypt/letsencrypt.log` på noden.
   - `acme_failed`: Let's Encrypt avviste (rate limit e.l.). Backoff 15 min → 24 t skjer
     automatisk. Ikke tving gjentatte forsøk (rate limits).
   - `proxy_configuration_failed`: nginx-test feilet; se agentens output i kommandoen.
   - `lease_expired`: agenten rapporterte ikke resultat. Sjekk at `lh-agent` kjører.

---

## 6. Gjenværende risiko

- **MySQL-integrasjonstestene er ikke kjørt lokalt.** De må gå grønt i CI før release.
- **Oppgraderingshoppet 1.0.31 → 1.3.3** tar med alt mellom (migrasjon 021–029, SSO,
  ny katalogstruktur). Det er den største risikoen i utrullingen, ikke selve rettelsen.
- **`GET_LOCK` forutsetter én MySQL-primær.** Ved failover mellom replikaer kan en
  lås gå tapt; compare-and-swap på `credentials_version` hindrer fortsatt
  overskriving, men to samtidige refresh er da teoretisk mulig.
- **Timeout mot Cloudflare token-endepunktet** kan bety at Cloudflare roterte tokenet
  uten at vi fikk svaret. Det kan ikke oppdages; det logges
  (`refresh_failed` med `timeout`), og neste forsøk gir eventuelt
  `invalid_grant` → reautorisering i panelet.
- **certbot `--keep-until-expiring`:** er `CERTIFICATE_RENEWAL_DAYS` større enn
  certbots egen terskel, beholder certbot sertifikatet. Det håndteres nå med 24 t
  utsettelse i stedet for re-kø hver kjøring; anbefalt verdi er 30 (standard).
- **Duplikat fra application-tjenesten:** lagring av en applikasjon legger fortsatt
  `configure_proxy` i kø uten dedupe. Scheduleren og Retry dedupliserer, men en
  bruker som lagrer to ganger raskt kan få to kommandoer for samme domene
  (begge er idempotente på agenten).

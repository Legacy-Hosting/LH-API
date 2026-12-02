import { env } from "../core/config/env.js";
import { closeDatabase, database } from "../core/database/mysql.js";
import { errorMessage, logEvent } from "../shared/observability/log.js";
import { queueCertificateWork } from "./certificate-scheduler.js";

/**
 * PM2 process `lh-certificate-worker`.
 *
 *   node dist/workers/certificate-renewal.js            run continuously
 *   node dist/workers/certificate-renewal.js --dry-run  print what one run
 *                                                       would queue, then exit
 *                                                       (no database writes)
 */

const dryRun = process.argv.includes("--dry-run");
const options = {
  renewalDays: env.CERTIFICATE_RENEWAL_DAYS,
  batchSize: env.CERTIFICATE_SCHEDULER_BATCH_SIZE,
  dryRun,
};

if (dryRun) {
  try {
    const summary = await queueCertificateWork(database(), options);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } finally {
    await closeDatabase();
  }
  process.exit(0);
}

let running = false;
async function scan() {
  if (running) return;
  running = true;
  try {
    await queueCertificateWork(database(), options);
  } catch (error) {
    // Already logged with context by the scheduler; keep a plain line too so
    // the failure is visible even if JSON logs are filtered.
    console.error(
      `${new Date().toISOString()} certificate scheduler failed`,
      errorMessage(error),
    );
  } finally {
    running = false;
  }
}

logEvent("info", "certificate.worker_started", {
  intervalMinutes: env.CERTIFICATE_SCHEDULER_INTERVAL_MINUTES,
  renewalDays: env.CERTIFICATE_RENEWAL_DAYS,
  batchSize: env.CERTIFICATE_SCHEDULER_BATCH_SIZE,
});
await scan();
const timer = setInterval(
  scan,
  env.CERTIFICATE_SCHEDULER_INTERVAL_MINUTES * 60 * 1000,
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    clearInterval(timer);
    await closeDatabase();
    process.exit(0);
  });
}

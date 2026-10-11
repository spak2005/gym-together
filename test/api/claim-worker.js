// Worker used by outbox.test.js: opens its own SQLite connection and claims
// jobs in a loop, reporting every job id it claimed.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { claimJobs } from '../../server/outbox.js';

const db = new DatabaseSync(workerData.dbPath);
db.exec('PRAGMA busy_timeout = 5000');
const claimed = [];
for (;;) {
  const jobs = claimJobs(db, workerData.now, 3);
  if (!jobs.length) break;
  for (const j of jobs) {
    claimed.push(j.id);
    db.prepare("UPDATE outbox SET status = 'sent', claim_token = NULL WHERE id = ? AND claim_token = ?").run(j.id, j.claim_token);
  }
}
db.close();
parentPort.postMessage(claimed);

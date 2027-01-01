// Child process for retention VACUUM. The parent passes the database path in
// SWARM_VACUUM_DB and does not wait. No other environment is read.
import { DatabaseSync } from "node:sqlite";

const file = process.env.SWARM_VACUUM_DB;
if (!file) process.exit(2);
const db = new DatabaseSync(file);
try {
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.exec("PRAGMA optimize");
  db.exec("VACUUM");
} finally {
  db.close();
}

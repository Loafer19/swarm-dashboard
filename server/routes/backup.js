// Authenticated snapshot of every sqlite table. Artifact rows are metadata and
// relative paths; the bytes stay in SWARM_DATA_DIR/artifacts.
import { exportBackup } from "../store/db.js";
import { markBackupDownloaded } from "../store/onboarding.js";

export function mountBackup(app) {
  app.get("/api/backup", (_req, res) => {
    try {
      const backup = exportBackup();
      markBackupDownloaded();
      res.json(backup);
    } catch (e) {
      res.status(e.status || 500).json({ error: String(e.message || e) });
    }
  });
}

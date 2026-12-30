// Storage stats and manual retention run (authenticated, behind the /api gate).
import { storageStats, runRetention } from "../store/retention.js";
import { getRegistry } from "../adapters/registry.js";

export function mountStorage(app, { missions, playbooks }) {
  const local = () => { try { return getRegistry().local || null; } catch { return null; } };
  app.get("/api/storage", (_req, res) => {
    try { res.json(storageStats()); }
    catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });
  app.post("/api/storage/prune", (_req, res) => {
    try {
      const result = runRetention({ missions, playbooks, local: local() });
      res.json({ ok: true, result, stats: storageStats() });
    } catch (e) {
      res.status(500).json({ error: String(e.message || e) });
    }
  });
}

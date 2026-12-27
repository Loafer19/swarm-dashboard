// 1h–7d replay payload for the scrubber.
import { pool, liveHistory } from "../adapters/paperclip.js";
import { demoHistory } from "../adapters/demo.js";

export function mountHistory(app, { memory, demoStore }) {
  app.get("/api/history", async (req, res) => {
    try {
      const hours = Math.min(168, Math.max(1, Number(req.query.hours || 24) || 24));
      const key = (pool ? "live:" : "demo:") + hours + ":" + memory.stateHash;
      if (memory.historyCache.key === key && Date.now() - memory.historyCache.at < 4000) return res.json(memory.historyCache.body);
      const body = pool ? await liveHistory(memory.state, hours) : demoHistory(demoStore, hours);
      memory.historyCache = { key, at: Date.now(), body };
      res.json(body);
    } catch (e) {
      res.status(500).json({ error: String(e.message || e) });
    }
  });
}

// 1h–7d replay payload for the scrubber.
import { liveHistory } from "../adapters/paperclip.js";
import { demoHistory } from "../adapters/demo.js";
import { getActiveAdapter } from "../adapters/registry.js";

export function mountHistory(app, { memory, demoStore }) {
  app.get("/api/history", async (req, res) => {
    try {
      const hours = Math.min(168, Math.max(1, Number(req.query.hours || 24) || 24));
      const adapter = getActiveAdapter();
      const key = adapter.id + ":" + hours + ":" + memory.stateHash;
      if (memory.historyCache.key === key && Date.now() - memory.historyCache.at < 4000) return res.json(memory.historyCache.body);
      const body = adapter.id === "paperclip"
        ? await liveHistory(memory.state, hours)
        : adapter.id === "local"
          ? adapter.history(hours)
          : demoHistory(demoStore, hours);
      memory.historyCache = { key, at: Date.now(), body };
      res.json(body);
    } catch (e) {
      res.status(500).json({ error: String(e.message || e) });
    }
  });
}

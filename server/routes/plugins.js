import { getPlugins, putPlugins } from "../store/plugins.js";

export function mountPlugins(app) {
  app.get("/api/plugins", (_req, res) => res.json(getPlugins()));
  app.put("/api/plugins", (req, res) => {
    try {
      res.json(putPlugins(req.body || {}));
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message });
    }
  });
}

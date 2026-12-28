// GET /api/workers. Mounted behind the same /api auth gate as the other routes.
// The token is never read from the environment into this response.
import { connectCommandFor, inventoryForList, listNodes, removeNode } from "../store/workers.js";

export function mountWorkers(app) {
  app.get("/api/workers", async (req, res) => {
    try { await inventoryForList(); }
    catch { /* an empty CLI or repo list is valid */ }
    res.json({ nodes: listNodes(), connectCommand: connectCommandFor(req) });
  });
  app.delete("/api/workers/:id", (req, res) => {
    try {
      res.json({ ok: true, ...removeNode(req.params.id) });
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: String(e.message || e) });
    }
  });
}

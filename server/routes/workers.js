// GET /api/workers. Mounted behind the same /api auth gate as the other routes.
// The token is never read from the environment into this response.
import { connectCommandFor, inventoryForList, listNodes, refreshNodeRepos, removeNode, setNodeDraining } from "../store/workers.js";

export function mountWorkers(app) {
  app.get("/api/workers", async (req, res) => {
    try { await inventoryForList(); }
    catch { /* an empty CLI or repo list is valid */ }
    res.json({ nodes: listNodes(), connectCommand: connectCommandFor(req) });
  });
  app.post("/api/workers/:id/refresh-repos", async (req, res) => {
    try {
      const out = await refreshNodeRepos(req.params.id);
      res.json({ ok: true, id: out.id, repos: out.repos });
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: String(e.message || e) });
    }
  });
  app.post("/api/workers/:id/drain", (req, res) => {
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.draining !== "boolean") {
      return res.status(400).json({ ok: false, error: "draining must be a boolean" });
    }
    try {
      const out = setNodeDraining(req.params.id, body.draining);
      res.json({ ok: true, id: out.id, draining: out.draining });
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: String(e.message || e) });
    }
  });
  app.delete("/api/workers/:id", (req, res) => {
    try {
      res.json({ ok: true, ...removeNode(req.params.id) });
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: String(e.message || e) });
    }
  });
}

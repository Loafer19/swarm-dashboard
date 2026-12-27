// Local CLI agents, host CLI detection, and per-run worktree diffs.
// Mounted behind the same /api auth gate as the other control routes.
import { adapterMeta, configuredMode, getRegistry, setAdapterMode } from "../adapters/registry.js";
import { FORCE_DEMO } from "../config.js";

function local() {
  return getRegistry().local;
}

export function mountLocal(app) {
  app.get("/api/local/status", async (_req, res) => {
    try {
      const detected = await local().detectClis();
      res.json({
        adapter: adapterMeta(),
        configured: configuredMode(),
        detected,
        agentCount: local().listAgents().length,
        forceDemo: FORCE_DEMO,
      });
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message || "status failed" });
    }
  });

  app.put("/api/local/adapter", (req, res) => {
    try {
      const out = setAdapterMode(req.body?.mode || req.body?.id);
      res.json({ ok: true, ...out, adapter: adapterMeta() });
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  });

  app.get("/api/local/agents", (_req, res) => {
    try { res.json({ agents: local().listAgents() }); }
    catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  });

  app.post("/api/local/agents", (req, res) => {
    try {
      const agent = local().createAgent(req.body || {});
      res.status(201).json({ ok: true, agent });
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  });

  app.patch("/api/local/agents/:id", (req, res) => {
    try {
      const agent = local().updateAgent(req.params.id, req.body || {});
      res.json({ ok: true, agent });
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  });

  app.delete("/api/local/agents/:id", async (req, res) => {
    try {
      const out = await local().deleteAgent(req.params.id);
      res.json({ ok: true, ...out });
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  });

  app.get("/api/local/runs/:runId/diff", async (req, res) => {
    try {
      res.json(await local().getRunDiff(req.params.runId));
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message });
    }
  });
}

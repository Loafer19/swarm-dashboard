// Playbooks CRUD, runs, and gate decisions.
export function mountPlaybooks(app, engine) {
  const wrap = (fn, status = 200) => (req, res) => {
    try {
      res.status(status).json(fn(req));
    } catch (e) {
      res.status(e.status || 500).json({ error: String(e.message || e) });
    }
  };
  app.get("/api/playbooks", wrap(() => engine.list()));
  app.post("/api/playbooks", wrap((req) => ({ ok: true, playbook: engine.create(req.body || {}) }), 201));
  app.get("/api/playbooks/:id", wrap((req) => ({ playbook: engine.get(req.params.id) })));
  app.put("/api/playbooks/:id", wrap((req) => ({ ok: true, playbook: engine.update(req.params.id, req.body || {}) })));
  app.delete("/api/playbooks/:id", wrap((req) => ({ ok: true, ...engine.remove(req.params.id) })));
  app.post("/api/playbooks/restore-hidden", wrap(() => ({ ok: true, ...engine.restoreAll() })));
  app.post("/api/playbooks/:id/restore", wrap((req) => ({ ok: true, ...engine.restore(req.params.id) })));
  app.post("/api/playbooks/:id/duplicate", wrap((req) => ({ ok: true, playbook: engine.duplicate(req.params.id) }), 201));
  app.post("/api/playbooks/:id/run", wrap((req) => ({ ok: true, run: engine.start(req.params.id, req.body || {}) }), 201));
  app.get("/api/playbook-runs", wrap((req) => engine.listRuns(Math.min(200, Number(req.query.limit) || 50))));
  app.delete("/api/playbook-runs", wrap(() => ({ ok: true, ...engine.clearFinishedRuns() })));
  app.delete("/api/playbook-runs/:runId", wrap((req) => ({ ok: true, ...engine.removeRun(req.params.runId) })));
  app.get("/api/playbook-runs/:runId/steps/:stepIndex/logs", async (req, res) => {
    try {
      res.json(await engine.stepLogs(req.params.runId, req.params.stepIndex));
    } catch (e) {
      res.status(e.status || 500).json({ error: String(e.message || e) });
    }
  });
  const stepOf = (req) => req.body?.stepId || req.body?.nodeId || null;
  app.post("/api/playbook-runs/:runId/approve", wrap((req) => ({ ok: true, run: engine.approve(req.params.runId, "ui", stepOf(req), { note: req.body?.note, selectedItems: req.body?.selectedItems }) })));
  app.post("/api/playbook-runs/:runId/reject", wrap((req) => ({ ok: true, run: engine.reject(req.params.runId, "ui", stepOf(req)) })));
  app.post("/api/playbook-runs/:runId/stop", wrap((req) => ({ ok: true, run: engine.stop(req.params.runId) })));
}

// Memory scope REST: list, create, update, delete, and promote from a mission blackboard.
export function mountMemoryScopes(app, store) {
  const wrap = (fn, status = 200) => (req, res) => {
    try {
      res.status(status).json(fn(req));
    } catch (e) {
      res.status(e.status || 500).json({ error: String(e.message || e) });
    }
  };
  app.get("/api/memory-scopes", wrap(() => ({ scopes: store.list() })));
  app.post("/api/memory-scopes", wrap((req) => ({ ok: true, scope: store.create(req.body || {}) }), 201));
  app.post("/api/memory-scopes/promote", wrap((req) => store.promoteFromMission(req.body || {})));
  app.patch("/api/memory-scopes/:id", wrap((req) => ({ ok: true, scope: store.update(req.params.id, req.body || {}) })));
  app.delete("/api/memory-scopes/:id", wrap((req) => ({ ok: true, ...store.remove(req.params.id) })));
}

// Topology graph REST: presets, custom graphs, and clone.
export function mountTopologies(app, store) {
  const wrap = (fn, status = 200) => (req, res) => {
    try {
      res.status(status).json(fn(req));
    } catch (e) {
      res.status(e.status || 500).json({ error: String(e.message || e) });
    }
  };
  app.get("/api/topologies", wrap(() => ({ topologies: store.list() })));
  app.post("/api/topologies", wrap((req) => ({ ok: true, topology: store.create(req.body || {}) }), 201));
  app.patch("/api/topologies/:id", wrap((req) => ({ ok: true, topology: store.update(req.params.id, req.body || {}) })));
  app.delete("/api/topologies/:id", wrap((req) => ({ ok: true, ...store.remove(req.params.id) })));
  app.post("/api/topologies/:id/clone", wrap((req) => ({ ok: true, topology: store.clone(req.params.id) }), 201));
}

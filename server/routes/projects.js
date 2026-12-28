// REST routes for Projects CRUD and server-side environment health checks.
const wrap = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (e) {
    const body = { error: String(e.message || e) };
    if (e.code) body.code = e.code;
    if (e.missionCount != null) body.missionCount = e.missionCount;
    if (e.missionIds) body.missionIds = e.missionIds;
    res.status(e.status || 500).json(body);
  }
};

export function mountProjects(app, projects) {
  app.get("/api/projects", wrap(() => ({ projects: projects.list() })));
  app.post("/api/projects", wrap((req) => ({ ok: true, project: projects.create(req.body || {}) })));
  app.get("/api/projects/:id", wrap((req) => ({ project: projects.get(req.params.id) })));
  app.put("/api/projects/:id", wrap((req) => ({ ok: true, project: projects.update(req.params.id, req.body || {}) })));
  app.delete("/api/projects/:id", wrap((req) => ({ ok: true, ...projects.remove(req.params.id) })));
  app.post("/api/projects/:id/merge", wrap((req) => ({ ok: true, ...projects.merge(req.params.id, req.body?.targetId) })));
  app.get("/api/projects/:id/health", wrap((req) => projects.checkHealth(req.params.id, { force: req.query?.force === "1" || req.query?.force === "true" })));
}

// Unified roles registry REST endpoints.
import { BASE_TYPES, ROLE_ICONS, ROLE_COLORS } from "../store/roles.js";

const wrap = (fn) => (req, res) => {
  try {
    res.json(fn(req));
  } catch (e) {
    res.status(e.status || 500).json({ error: String(e.message || e) });
  }
};

export function mountRoles(app, roles) {
  app.get("/api/roles", wrap(() => ({
    roles: roles.list(),
    baseTypes: BASE_TYPES,
    icons: ROLE_ICONS,
    colors: ROLE_COLORS,
    modelTiers: ["fast", "balanced", "reasoning"],
  })));

  app.get("/api/roles/:id", wrap((req) => {
    const role = roles.get(req.params.id);
    return { role, handbook: roles.handbookFor(role.id) };
  }));

  app.post("/api/roles", wrap((req) => ({
    ok: true,
    role: roles.create(req.body || {}),
  })));

  app.patch("/api/roles/:id", wrap((req) => ({
    ok: true,
    role: roles.update(req.params.id, req.body || {}),
  })));

  app.delete("/api/roles/:id", wrap((req) => ({
    ok: true,
    ...roles.remove(req.params.id),
  })));

  app.post("/api/roles/:id/handbook", wrap((req) => ({
    ok: true,
    handbook: roles.ensureHandbook(req.params.id),
    role: roles.get(req.params.id),
  })));
}

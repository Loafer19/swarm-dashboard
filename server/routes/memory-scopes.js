// Memory scope REST (Memory v1): scopes, entries, BM25 search, memory_read, events, retro queue, and promote.
import { resolveChecks, CHECK_SOFT_CAP } from "../store/memory-checks.js";

export function mountMemoryScopes(app, store, { retro = null, missions = null, checkSuggestions = null, projects = null } = {}) {
  const wrap = (fn, status = 200) => (req, res) => {
    try {
      res.status(status).json(fn(req));
    } catch (e) {
      res.status(e.status || 500).json({ error: String(e.message || e) });
    }
  };

  function resolveAllowedScopes(req) {
    // Worker memory token: mission and role come from the signed token, query params cannot widen access.
    if (req.memoryGrant) {
      const g = req.memoryGrant;
      if (!missions?.allowedScopeIdsForActor) return [];
      const ids = missions.allowedScopeIdsForActor(g.missionId, { kind: g.kind, role: g.role, label: g.role || null });
      return Array.isArray(ids) ? ids : [];
    }
    const missionId = req.query.missionId ? String(req.query.missionId).trim() : null;
    if (!missionId || !missions?.allowedScopeIdsForActor) return null;
    const role = req.query.role ? String(req.query.role).trim() : null;
    const kind = role === "supervisor" ? "supervisor" : "worker";
    return missions.allowedScopeIdsForActor(missionId, { kind, role, label: req.query.label || role || null });
  }

  // Static paths BEFORE /:id
  app.get("/api/memory-scopes", wrap(() => ({ scopes: store.list() })));
  app.post("/api/memory-scopes", wrap((req) => ({ ok: true, scope: store.create(req.body || {}) }), 201));

  // BM25 search (tool: memory_search, plus UI search)
  app.get("/api/memory-scopes/search", wrap((req) => {
    const allowedScopeIds = resolveAllowedScopes(req);
    const includeMeta = !req.memoryGrant && (req.query.includeMeta === "1" || req.query.includeMeta === "true");
    return store.search({
      query: req.query.q || req.query.query || "",
      allowedScopeIds,
      layer: req.query.layer || "all",
      type: req.query.type || "all",
      status: req.query.status || "active",
      limit: req.query.limit ? Number(req.query.limit) : 12,
      includeMeta,
    });
  }));

  // Single entry read (tool: memory_read — enforces topology access & records useCount)
  app.get("/api/memory-scopes/entries/:entryId", wrap((req) => {
    const allowedScopeIds = resolveAllowedScopes(req);
    const includeMeta = !req.memoryGrant && (req.query.includeMeta === "1" || req.query.includeMeta === "true");
    const trackUse = req.query.trackUse !== "0";
    return store.readEntry(req.params.entryId, {
      allowedScopeIds,
      includeMeta,
      trackUse,
      missionId: req.memoryGrant ? req.memoryGrant.missionId : (req.query.missionId || null),
      actor: req.memoryGrant ? (req.memoryGrant.role || "worker") : (req.query.role || req.query.actor || (includeMeta ? "ui" : "agent")),
    });
  }));

  // Append-only event log
  app.get("/api/memory-scopes/events", wrap((req) => ({
    events: store.getEvents({
      scopeId: req.query.scopeId || null,
      entryId: req.query.entryId || null,
      event: req.query.event || null,
      limit: req.query.limit ? Number(req.query.limit) : 100,
    }),
  })));

  // Self-check items stored in memory: overview + resolved list for a project / files.
  app.get("/api/memory-checks", wrap((req) => {
    const scopes = store.list();
    const checks = [];
    for (const sc of scopes) for (const it of sc.items || []) {
      if (it.type !== "check") continue;
      checks.push({
        ...it,
        scopeId: sc.id,
        scopeName: sc.name,
        scopeType: sc.scopeType,
        scopeRole: sc.role || null,
        fileGlobs: sc.scopeType === "domain" ? (sc.fileGlobs || []) : [],
      });
    }
    const projectId = req.query.projectId ? String(req.query.projectId) : null;
    let projectScopeIds = [];
    if (projectId) {
      try { const p = projects?.get(projectId); if (p?.memoryScopeId) projectScopeIds.push(p.memoryScopeId); } catch {}
      for (const sc of scopes) if (sc.scopeType === "project" && String(sc.projectId || "") === projectId) projectScopeIds.push(sc.id);
    }
    const files = req.query.files != null ? String(req.query.files).split(/[\n,]+/).map((x) => x.trim()).filter(Boolean) : null;
    // Without a project: worst case across projects (handbook + global + that project's checks).
    const candidates = [projectScopeIds];
    let resolved = resolveChecks({ scopes, projectScopeIds: candidates[0], files, hints: [] });
    if (!projectId) {
      for (const sc of scopes.filter((x) => x.scopeType === "project")) {
        const r = resolveChecks({ scopes, projectScopeIds: [sc.id], files, hints: [] });
        if (r.total > resolved.total) resolved = r;
      }
      const base = resolveChecks({ scopes, projectScopeIds: [], files, hints: [] });
      if (base.total > resolved.total) resolved = base;
    }
    return {
      checks,
      cap: CHECK_SOFT_CAP,
      resolved: {
        applied: resolved.applied,
        overCap: resolved.overCap,
        conditional: resolved.conditional,
        total: resolved.total,
        filesKnown: resolved.filesKnown,
      },
      suggestions: checkSuggestions ? checkSuggestions.list({ status: "pending" }) : [],
    };
  }));
  app.post("/api/memory-checks/suggestions/:id/accept", wrap((req) => {
    if (!checkSuggestions) { const e = new Error("suggestions unavailable"); e.status = 503; throw e; }
    return { ok: true, ...checkSuggestions.accept(req.params.id, { actor: req.body?.actor || "owner", targetScopeId: req.body?.targetScopeId || null, text: req.body?.text || null }) };
  }));
  app.post("/api/memory-checks/suggestions/:id/reject", wrap((req) => {
    if (!checkSuggestions) { const e = new Error("suggestions unavailable"); e.status = 503; throw e; }
    return { ok: true, ...checkSuggestions.reject(req.params.id, { actor: req.body?.actor || "owner" }) };
  }));

  // Post-mission retro queue
  app.get("/api/memory-scopes/retro", wrap((req) => ({
    proposals: retro ? retro.list({
      status: req.query.status || "pending",
      projectId: req.query.projectId || null,
      missionId: req.query.missionId || null,
    }) : [],
  })));
  app.post("/api/memory-scopes/retro/generate", wrap((req) => {
    if (!retro || !missions) { const e = new Error("retro unavailable"); e.status = 503; throw e; }
    const missionId = String(req.body?.missionId || "").trim();
    if (!missionId) { const e = new Error("missionId is required"); e.status = 400; throw e; }
    const m = missions.get(missionId);
    const proposals = retro.generateForMission(m);
    return { ok: true, proposals };
  }, 201));
  app.post("/api/memory-scopes/retro/:id/approve", wrap((req) => {
    if (!retro) { const e = new Error("retro unavailable"); e.status = 503; throw e; }
    return { ok: true, ...retro.approve(req.params.id, { actor: req.body?.actor || "owner" }) };
  }));
  app.post("/api/memory-scopes/retro/:id/reject", wrap((req) => {
    if (!retro) { const e = new Error("retro unavailable"); e.status = 503; throw e; }
    return { ok: true, ...retro.reject(req.params.id, { reason: req.body?.reason || null, actor: req.body?.actor || "owner" }) };
  }));

  app.post("/api/memory-scopes/promote", wrap((req) => store.promoteFromMission(req.body || {})));

  // Scope CRUD & item-level operations
  app.get("/api/memory-scopes/:id", wrap((req) => ({ scope: store.get(req.params.id) })));
  app.patch("/api/memory-scopes/:id", wrap((req) => ({ ok: true, scope: store.update(req.params.id, req.body || {}) })));
  app.delete("/api/memory-scopes/:id", wrap((req) => ({ ok: true, ...store.remove(req.params.id) })));

  app.post("/api/memory-scopes/:id/items", wrap((req) => {
    const item = store.appendItem(req.params.id, req.body || {});
    return { ok: true, item, scope: store.get(req.params.id) };
  }, 201));
  app.patch("/api/memory-scopes/:id/items/:itemId", wrap((req) => {
    const item = store.updateItem(req.params.id, req.params.itemId, req.body || {});
    return { ok: true, item, scope: store.get(req.params.id) };
  }));
  app.post("/api/memory-scopes/:id/items/:itemId/supersede", wrap((req) => {
    const res = store.supersedeItem(req.params.id, req.params.itemId, req.body || {});
    return { ok: true, ...res, scope: store.get(req.params.id) };
  }, 201));
  app.delete("/api/memory-scopes/:id/items/:itemId", wrap((req) => ({
    ok: true,
    ...store.removeItem(req.params.id, req.params.itemId),
  })));
}

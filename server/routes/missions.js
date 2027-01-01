// Supervisor Missions REST endpoints.
import { getActiveAdapter } from "../adapters/registry.js";
import { supervisorApiConfigured } from "../config.js";
import { commandExecAllowed } from "../security/control-plane.js";
import { authed } from "./auth.js";

function assertBuildCmd(req, body) {
  const cmd = body?.buildCmd;
  if (cmd == null || !String(cmd).trim()) return;
  if (!commandExecAllowed()) {
    const err = new Error("command execution is disabled");
    err.status = 403;
    throw err;
  }
  if (!authed(req)) {
    const err = new Error("auth_required");
    err.status = 401;
    throw err;
  }
}

const wrap = (fn) => async (req, res) => {
  try {
    const result = fn(req);
    // Synchronous reads respond in the same turn, so X-Sync-Seq matches the data.
    res.json(result && typeof result.then === "function" ? await result : result);
  } catch (e) {
    res.status(e.status || 500).json({ error: String(e.message || e), ...(e.code ? { code: e.code } : {}), ...(e.gate ? { ciGate: e.gate } : {}) });
  }
};

export function mountMissions(app, engine, { ciGate = null } = {}) {
  app.get("/api/missions", wrap((req) => {
    const archParam = String(req.query?.archived || "").toLowerCase();
    const archivedOnly = archParam === "only" || archParam === "1" || archParam === "true";
    const includeArchived = String(req.query?.includeArchived || "").toLowerCase() === "1" || String(req.query?.includeArchived || "").toLowerCase() === "true" || archParam === "all";
    const q = typeof req.query?.q === "string" ? req.query.q : "";
    // Default is the lightweight summary projection. ?full=1 keeps the old full payload.
    const fullParam = String(req.query?.full || "").toLowerCase();
    const full = fullParam === "1" || fullParam === "true";
    // Callers that do not ask for a page (the dashboard list, analytics, the
    // command palette) still get the whole filtered set. Paging is opt-in.
    const rawLimit = req.query?.limit;
    const limit = rawLimit == null || String(rawLimit).trim() === "" ? undefined : rawLimit;
    const offset = req.query?.offset;
    const pageOpts = { includeArchived, archivedOnly, q, limit, offset, withMeta: true };
    const page = full || typeof engine.listSummary !== "function"
      ? engine.list(pageOpts)
      : engine.listSummary(pageOpts);
    const missions = Array.isArray(page) ? page : page.missions;
    const activeCount = page && typeof page.activeCount === "number"
      ? page.activeCount
      : (archivedOnly ? 0 : missions.filter((m) => m.status === "running" || m.status === "waiting_human").length);
    const archivedCount = typeof engine.archivedCount === "function" ? engine.archivedCount() : 0;
    return {
      missions,
      activeCount,
      archivedCount,
      adapterMode: getActiveAdapter().id,
      supervisorApiConfigured: supervisorApiConfigured(),
      limit: page?.limit ?? missions.length,
      offset: page?.offset ?? 0,
      total: page?.total ?? missions.length,
    };
  }));
  app.post("/api/missions", wrap((req) => {
    assertBuildCmd(req, req.body || {});
    return { ok: true, mission: engine.create(req.body || {}) };
  }));
  app.delete("/api/missions", wrap(() => ({ ok: true, ...engine.clearFinished() })));
  app.get("/api/missions/:id", wrap((req) => ({ mission: engine.get(req.params.id) })));
  app.delete("/api/missions/:id", wrap((req) => ({ ok: true, ...engine.remove(req.params.id) })));
  app.post("/api/missions/:id/approve", wrap(async (req) => {
    // CI gate: "block" projects refuse approval while PR checks fail or are pending.
    const gate = ciGate ? await ciGate.assertApprovable(req.params.id) : null;
    return { ok: true, mission: engine.approve(req.params.id, req.body?.note || "", "ui"), ...(gate ? { ciGate: gate } : {}) };
  }));
  app.post("/api/missions/:id/reject", wrap((req) => ({ ok: true, mission: engine.reject(req.params.id, req.body?.reason || "", "ui") })));
  app.post("/api/missions/:id/nudge", wrap((req) => ({ ok: true, mission: engine.nudge(req.params.id, req.body?.message || "", "ui") })));
  app.post("/api/missions/:id/blackboard", wrap((req) => ({ ok: true, mission: engine.updateBlackboard(req.params.id, req.body || {}, "ui") })));
  app.get("/api/missions/:id/locks", wrap((req) => ({ locks: engine.listFileLocks(req.params.id) })));
  app.post("/api/missions/:id/locks", wrap((req) => engine.acquireFileLock(req.params.id, req.body || {})));
  app.delete("/api/missions/:id/locks", wrap((req) => engine.releaseFileLock(req.params.id, req.body || {})));
  app.post("/api/missions/:id/integration-gate", wrap((req) => {
    assertBuildCmd(req, req.body || {});
    return engine.runGate(req.params.id, req.body || {});
  }));
  app.post("/api/missions/:id/mailbox", wrap((req) => engine.postMailbox(req.params.id, req.body || {}, "ui")));
  app.post("/api/missions/:id/stop", wrap((req) => ({ ok: true, mission: engine.stop(req.params.id, "ui") })));
  app.post("/api/missions/:id/resume", wrap((req) => ({ ok: true, mission: engine.resume(req.params.id, req.body || {}, "ui") })));
  app.patch("/api/missions/:id/workers/:workerId", wrap((req) => ({
    ok: true,
    mission: engine.assignWorkerNode(req.params.id, req.params.workerId, req.body?.topologyNodeId ?? req.body?.nodeId ?? null),
  })));
}

// Triggers REST API + public HMAC-authenticated webhook receiver.
import express from "express";
import { validateCron, DEFAULT_TZ } from "../store/cron.js";

export const WEBHOOK_MAX_BYTES = Math.max(
  1024,
  Math.min(2 * 1024 * 1024, Number(process.env.SWARM_WEBHOOK_MAX_BYTES || 131072))
);

// Public webhook endpoint — mounted BEFORE the /api session auth gate.
export function mountTriggerWebhooks(app, triggers) {
  const rawParser = express.raw({ type: "*/*", limit: WEBHOOK_MAX_BYTES });
  app.post("/api/hooks/:triggerId", (req, res, next) => {
    rawParser(req, res, (err) => {
      if (err) {
        const status = err.status || (err.type === "entity.too.large" ? 413 : 400);
        return res.status(status).json({ error: err.type === "entity.too.large" ? "webhook body too large" : String(err.message || err) });
      }
      next();
    });
  }, (req, res) => {
    try {
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === "string" ? req.body : "", "utf8");
      const out = triggers.handleWebhook(req.params.triggerId, { rawBody, headers: req.headers || {} });
      res.status(out.status === "fired" ? 201 : 200).json(out);
    } catch (e) {
      if (e.retryAfter) res.setHeader("Retry-After", String(e.retryAfter));
      res.status(e.status || 500).json({ error: String(e.message || e) });
    }
  });
}

// Authenticated management API — mounted AFTER the /api session auth gate.
export function mountTriggersApi(app, triggers) {
  const wrap = (fn, status = 200) => (req, res) => {
    try {
      res.status(status).json(fn(req));
    } catch (e) {
      res.status(e.status || 500).json({ error: String(e.message || e) });
    }
  };

  app.get("/api/triggers", wrap((req) => {
    const publicUrl = triggers.publicBaseUrl() || (req.protocol + "://" + req.get("host"));
    return {
      triggers: triggers.list(),
      paused: triggers.isPaused(),
      envPaused: triggers.envPaused(),
      publicUrl,
      recentRuns: triggers.listRuns(null, 25),
    };
  }));

  app.put("/api/triggers/settings", wrap((req) => ({
    ok: true,
    ...triggers.setPaused(Boolean(req.body?.paused)),
  })));

  app.post("/api/triggers/cron-preview", wrap((req) => {
    const expr = String(req.body?.expr || "");
    const tz = String(req.body?.tz || DEFAULT_TZ).trim() || DEFAULT_TZ;
    return validateCron(expr, tz);
  }));

  app.get("/api/triggers/pending-approvals", wrap(() => ({ runs: triggers.listPendingApprovals() })));
  app.post("/api/triggers", wrap((req) => ({ ok: true, trigger: triggers.create(req.body || {}) }), 201));
  app.get("/api/triggers/:id", wrap((req) => ({
    trigger: triggers.get(req.params.id),
    runs: triggers.listRuns(req.params.id, 50),
  })));
  app.put("/api/triggers/:id", wrap((req) => ({ ok: true, trigger: triggers.update(req.params.id, req.body || {}) })));
  app.delete("/api/triggers/:id", wrap((req) => ({ ok: true, ...triggers.remove(req.params.id) })));
  app.post("/api/triggers/:id/rotate-secret", wrap((req) => ({ ok: true, trigger: triggers.rotateSecret(req.params.id) })));
  app.post("/api/triggers/:id/fire", wrap((req) => ({ ok: true, ...triggers.fireManual(req.params.id, req.body || {}) })));
  app.post("/api/triggers/:id/runs/:runId/approve", wrap((req) => ({ ok: true, ...triggers.approveRun(req.params.id, req.params.runId, { actor: "dashboard" }) })));
  app.post("/api/triggers/:id/runs/:runId/reject", wrap((req) => ({ ok: true, ...triggers.rejectRun(req.params.id, req.params.runId, { actor: "dashboard" }) })));
  app.get("/api/triggers/:id/runs", wrap((req) => ({
    runs: triggers.listRuns(req.params.id, req.query?.limit),
  })));
}

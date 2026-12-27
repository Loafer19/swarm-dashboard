// Sandbox-only triggers. Hidden when a Paperclip database is attached.
import { pool } from "../adapters/paperclip.js";
import { triggerDemoHandoff, triggerDemoStuck } from "../adapters/demo.js";

export function mountDemo(app, { demoStore, refresh }) {
  app.post("/api/demo/handoff", (req, res) => {
    if (pool) return res.status(404).json({ error: "not_found" });
    const row = triggerDemoHandoff(demoStore);
    res.json({ ok: true, result: row });
    setTimeout(() => refresh(true), 30);
  });

  app.post("/api/demo/stuck", (req, res) => {
    if (pool) return res.status(404).json({ error: "not_found" });
    const row = triggerDemoStuck(demoStore);
    res.json({ ok: true, result: row });
    setTimeout(() => refresh(true), 30);
  });
}

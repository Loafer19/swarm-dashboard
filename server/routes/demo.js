// Sandbox-only triggers. Hidden unless the demo adapter is the one serving state.
import { getActiveAdapter } from "../adapters/registry.js";
import { triggerDemoHandoff, triggerDemoStuck } from "../adapters/demo.js";

export function mountDemo(app, { demoStore, refresh }) {
  app.post("/api/demo/handoff", (req, res) => {
    if (getActiveAdapter().id !== "demo") return res.status(404).json({ error: "not_found" });
    const row = triggerDemoHandoff(demoStore);
    res.json({ ok: true, result: row });
    setTimeout(() => refresh(true), 30);
  });

  app.post("/api/demo/stuck", (req, res) => {
    if (getActiveAdapter().id !== "demo") return res.status(404).json({ error: "not_found" });
    const row = triggerDemoStuck(demoStore);
    res.json({ ok: true, result: row });
    setTimeout(() => refresh(true), 30);
  });
}

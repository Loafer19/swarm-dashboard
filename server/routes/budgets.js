// Per-agent daily and monthly cap routes.
import { getBudgets, putBudget } from "../store/budgets.js";

export function mountBudgets(app, { memory, refresh }) {
  app.get("/api/budgets", (_req, res) => {
    const computed = {};
    for (const agent of memory.state?.agents || []) if (agent.budget) computed[agent.id] = agent.budget;
    res.json({ agents: getBudgets(), computed });
  });

  app.put("/api/budgets/:agentId", (req, res) => {
    try {
      const known = (memory.state?.agents || []).some((a) => a.id === req.params.agentId);
      if (memory.state?.agents?.length && !known) return res.status(404).json({ error: "agent not found" });
      const saved = putBudget(req.params.agentId, { dailyUsd: req.body?.dailyUsd, monthlyUsd: req.body?.monthlyUsd });
      res.json({ ok: true, agentId: req.params.agentId, budget: saved });
      setTimeout(() => refresh(true), 30);
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message });
    }
  });
}

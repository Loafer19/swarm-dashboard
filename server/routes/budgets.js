// Per-agent daily and monthly cap routes + the company daily budget (persisted under /data).
import { getBudgets, putBudget, getCompanyDailyBudget, putCompanyDailyBudget, effectiveCompanyDailyBudget, enforcementEnabled, clearEnforced } from "../store/budgets.js";
import { DAILY_BUDGET_USD } from "../config.js";

export function mountBudgets(app, { memory, refresh }) {
  app.get("/api/budgets", (_req, res) => {
    const computed = {};
    for (const agent of memory.state?.agents || []) if (agent.budget) computed[agent.id] = agent.budget;
    const company = getCompanyDailyBudget();
    res.json({
      agents: getBudgets(),
      computed,
      company: { ...company, effectiveUsd: effectiveCompanyDailyBudget(DAILY_BUDGET_USD), envDefaultUsd: DAILY_BUDGET_USD },
      enforcement: { enabled: enforcementEnabled() },
    });
  });

  app.get("/api/budgets/company", (_req, res) => {
    const company = getCompanyDailyBudget();
    res.json({ ...company, effectiveUsd: effectiveCompanyDailyBudget(DAILY_BUDGET_USD), envDefaultUsd: DAILY_BUDGET_USD });
  });

  app.put("/api/budgets/company", (req, res) => {
    try {
      const saved = putCompanyDailyBudget(req.body?.dailyUsd);
      res.json({ ok: true, company: { ...saved, effectiveUsd: effectiveCompanyDailyBudget(DAILY_BUDGET_USD) } });
      setTimeout(() => refresh(true), 30);
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message });
    }
  });

  app.put("/api/budgets/:agentId", (req, res) => {
    try {
      const known = (memory.state?.agents || []).some((a) => a.id === req.params.agentId);
      if (memory.state?.agents?.length && !known) return res.status(404).json({ error: "agent not found" });
      const saved = putBudget(req.params.agentId, { dailyUsd: req.body?.dailyUsd, monthlyUsd: req.body?.monthlyUsd });
      // A changed cap may allow the agent to run again; forget the previous auto-stop marker.
      clearEnforced("agent:" + req.params.agentId + ":");
      res.json({ ok: true, agentId: req.params.agentId, budget: saved });
      setTimeout(() => refresh(true), 30);
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message });
    }
  });
}

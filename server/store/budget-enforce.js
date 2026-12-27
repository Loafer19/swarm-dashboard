// Real enforcement of per-agent budget caps: when an agent goes over its daily or monthly
// limit, pause the agent and cancel its active runs (once per agent per period), and alert Telegram.
import { pc, uuid } from "../adapters/paperclip.js";
import { applyDemoControl } from "../adapters/demo.js";
import { getActiveAdapter } from "../adapters/registry.js";
import { ACTIVE } from "./stuck.js";
import { enforcementEnabled, getEnforced, markEnforced } from "./budgets.js";

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const usd = (cents) => "$" + (Number(cents || 0) / 100).toFixed(2);

export function createBudgetEnforcer({ memory, demoStore, refresh }) {
  let busy = false;

  async function pauseAgent(agent, activeRuns) {
    const adapter = getActiveAdapter();
    if (adapter.id === "local") {
      if (agent.rawStatus !== "paused") await adapter.pauseAgent(agent.id);
      else for (const r of activeRuns) await adapter.stopRun(r.id);
      return;
    }
    if (adapter.id !== "paperclip") {
      if (agent.rawStatus !== "paused") applyDemoControl(demoStore, { route: "/api/control/agents/" + agent.id + "/pause", id: agent.id, body: {} });
      else for (const r of activeRuns) applyDemoControl(demoStore, { route: "/api/control/runs/" + r.id + "/stop", id: r.id, body: {} });
      return;
    }
    if (!uuid(agent.id)) throw new Error("bad agent id");
    if (agent.rawStatus !== "paused") await pc("POST", "/agents/" + agent.id + "/pause", {});
    for (const r of activeRuns) {
      if (!uuid(r.id)) continue;
      try { await pc("POST", "/heartbeat-runs/" + r.id + "/cancel", {}); } catch (e) { console.warn("budget enforce cancel: " + (e.message || e)); }
    }
  }

  async function check(state) {
    if (busy || !state || !enforcementEnabled()) return;
    busy = true;
    let acted = false;
    try {
      const now = new Date();
      const day = new Date(now); day.setHours(0, 0, 0, 0);
      const dayKey = day.toISOString().slice(0, 10);
      const monthKey = day.toISOString().slice(0, 7);
      const enforced = getEnforced();
      for (const agent of state.agents || []) {
        const b = agent.budget;
        if (!b || agent.rawStatus === "terminated") continue;
        const dailyOver = b.dailyUsd > 0 && b.dailyPct != null && b.dailyPct >= 100;
        const monthlyOver = b.monthlyUsd > 0 && b.monthlyPct != null && b.monthlyPct >= 100;
        if (!dailyOver && !monthlyOver) continue;
        const which = dailyOver ? "daily" : "monthly";
        const key = "agent:" + agent.id + ":" + which + ":" + (dailyOver ? dayKey : monthKey);
        const activeRuns = (state.runs || []).filter((r) => r.agentId === agent.id && ACTIVE.has(r.status));
        const alreadyPaused = agent.rawStatus === "paused";
        if (enforced[key]) {
          // Already enforced for this period: if the agent was resumed and started new work, stop it again quietly.
          if (!activeRuns.length) continue;
        }
        if (alreadyPaused && !activeRuns.length && !enforced[key]) {
          markEnforced(key, { agentId: agent.id, which, note: "already paused" });
          continue;
        }
        if (alreadyPaused && !activeRuns.length) continue;
        try {
          await pauseAgent(agent, activeRuns);
          markEnforced(key, { agentId: agent.id, which, stoppedRuns: activeRuns.map((r) => r.id) });
          acted = true;
          const spent = which === "daily" ? b.spentTodayCents : b.spentMonthCents;
          const cap = which === "daily" ? b.dailyUsd : b.monthlyUsd;
          const text = "<b>BUDGET LIMIT · AUTO-STOPPED</b> · " + esc(agent.name)
            + "\n" + which + " spend " + usd(spent) + " / $" + Number(cap).toFixed(2)
            + "\nAgent paused" + (activeRuns.length ? ", " + activeRuns.length + " active run" + (activeRuns.length === 1 ? "" : "s") + " cancelled" : "")
            + ". Raise the cap in Analytics → Agent budgets to let it run again.";
          try {
            if (typeof memory.telegram?.notifyBudgetAutoStop === "function") {
              await memory.telegram.notifyBudgetAutoStop({ agent, which, spent, cap, activeRuns });
            } else {
              await memory.telegram?.notify?.(text, null, { category: "budget", critical: true });
            }
          } catch {}
          console.log("budget enforce: paused " + agent.name + " (" + which + ")");
        } catch (e) {
          console.warn("budget enforce: " + agent.name + ": " + (e.message || e));
        }
      }
    } finally {
      busy = false;
    }
    if (acted) setTimeout(() => refresh(true), 50);
  }

  return { check };
}

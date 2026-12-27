// Live snapshot loop: Paperclip when a database is configured, sandbox otherwise.
import crypto from "node:crypto";
import { tickDemo, materializeDemo, demoLogs } from "../adapters/demo.js";
import { pool, loadPaperclipState, fetchLogs, emptyState } from "../adapters/paperclip.js";
import { ACTIVE } from "./stuck.js";
import { DASHBOARD_PASSWORD, DAILY_BUDGET_USD } from "../config.js";
import { effectiveCompanyDailyBudget } from "./budgets.js";

export function createRuntime(memory, demoStore) {
  let playbooks = null;
  let enforcer = null;

  // Company daily budget comes from /data (saved in Analytics) and falls back to DAILY_BUDGET_USD.
  function applyCompanyBudget(s) {
    if (!s) return s;
    const v = effectiveCompanyDailyBudget(DAILY_BUDGET_USD);
    s.dailyBudgetUsd = v;
    if (s.analytics) s.analytics.dailyBudgetUsd = v;
    return s;
  }

  // Pending Playbook approval gates are part of the attention inbox (and its counter).
  function applyPlaybookGates(s) {
    if (!s || !playbooks) return s;
    let gates = [];
    try { gates = playbooks.pendingGates(); } catch { gates = []; }
    const attention = s.attention || { approvals: [], failedRuns: [], blockedIssues: [], errorAgents: [], count: 0 };
    const before = (attention.playbookGates || []).length;
    attention.playbookGates = gates;
    attention.count = (attention.count || 0) - before + gates.length;
    s.attention = attention;
    return s;
  }

  async function loadState() {
    if (!pool) {
      tickDemo(demoStore);
      return materializeDemo(demoStore, { authRequired: Boolean(DASHBOARD_PASSWORD), dailyBudgetUsd: DAILY_BUDGET_USD });
    }
    return loadPaperclipState();
  }

  function watchedRunIds() {
    const state = memory.state;
    if (!state?.runs) return [];
    const ids = [];
    ids.push(...state.runs.filter((r) => ACTIVE.has(r.status)).map((r) => r.id));
    ids.push(...state.runs.slice(0, 6).map((r) => r.id));
    const wss = memory.wss;
    if (wss) {
      for (const client of wss.clients) {
        const agentId = client.sub?.agentId;
        if (!agentId) continue;
        ids.push(...state.runs.filter((r) => r.agentId === agentId).slice(0, 6).map((r) => r.id));
      }
    }
    return [...new Set(ids)].slice(0, 24);
  }

  function pushDemoLogs() {
    const ids = watchedRunIds();
    if (!ids.length) return;
    const logs = demoLogs(demoStore, ids);
    const max = new Map();
    for (const l of logs) max.set(l.runId, Math.max(max.get(l.runId) ?? -1, l.seq));
    const fresh = [];
    const logCursors = memory.logCursors;
    for (const id of ids) {
      if (!logCursors.has(id)) {
        const recent = logs.filter((l) => l.runId === id && Date.now() - new Date(l.at).getTime() < 4000);
        const floor = recent.length ? Math.min(...recent.map((l) => l.seq)) - 1 : (max.get(id) ?? -1);
        logCursors.set(id, floor);
      }
    }
    for (const l of logs) {
      const cur = logCursors.get(l.runId);
      if (cur != null && l.seq > cur) fresh.push(l);
    }
    for (const [id, m] of max) logCursors.set(id, Math.max(logCursors.get(id) ?? -1, m));
    if (fresh.length) memory.sendAll({ type: "logs", logs: fresh });
  }

  async function pushLogs() {
    if (!pool) { pushDemoLogs(); return; }
    const ids = watchedRunIds();
    if (!ids.length) return;
    const logCursors = memory.logCursors;
    const known = ids.filter((id) => logCursors.has(id));
    for (const id of ids) if (!logCursors.has(id)) logCursors.set(id, null);
    if (!known.length) return;
    const since = {};
    for (const id of known) if (logCursors.get(id) != null) since[id] = logCursors.get(id);
    const logs = await fetchLogs(known, since);
    for (const l of logs) logCursors.set(l.runId, Math.max(logCursors.get(l.runId) ?? -1, l.seq));
    if (logs.length) memory.sendAll({ type: "logs", logs });
  }

  async function refresh(broadcast = true) {
    try {
      const s = applyPlaybookGates(applyCompanyBudget(await loadState()));
      memory.lastError = null;
      const h = crypto.createHash("sha1").update(JSON.stringify({ ...s, generatedAt: 0 })).digest("hex");
      const changed = h !== memory.stateHash;
      memory.state = s;
      memory.stateHash = h;
      if (broadcast && changed) memory.sendAll({ type: "state", state: memory.state });
      if (broadcast) await pushLogs();
      if (broadcast && changed && memory.telegram) memory.telegram.onState(memory.state).catch(() => {});
      if (enforcer) enforcer.check(memory.state).catch((e) => console.warn("budget enforce: " + (e.message || e)));
    } catch (e) {
      memory.lastError = String(e.message || e);
      if (memory.state && memory.state.source === "paperclip") memory.state = { ...memory.state, dbError: memory.lastError };
      else memory.state = { ...emptyState("error"), mode: "error", error: memory.lastError };
      if (broadcast) memory.sendAll({ type: "state", state: memory.state });
    }
  }

  return {
    loadState, refresh, pushLogs, watchedRunIds,
    setPlaybooks(p) { playbooks = p; },
    setEnforcer(e) { enforcer = e; },
  };
}

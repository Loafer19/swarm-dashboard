// Cost / token rollups and the attention inbox. Defensive: callers wrap SQL and fall back to this.

const HOUR = 3600000;
const DAY = 86400000;

export function hourKey(ms) {
  const d = new Date(ms);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

export function dayKey(ms) {
  const d = new Date(ms);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return d.getFullYear() + "-" + m + "-" + day;
}

const round = (n) => Math.round((Number(n) || 0) * 100) / 100;

export function buildAnalytics(events, { dailyBudgetUsd = null, now = Date.now() } = {}) {
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const todayMs = dayStart.getTime();
  const h0 = hourKey(now) - 23 * HOUR;
  const hourly = [];
  for (let i = 0; i < 24; i++) {
    const t = h0 + i * HOUR;
    hourly.push({ t: new Date(t).toISOString(), costCents: 0, tokens: 0 });
  }
  const hourlyMap = new Map(hourly.map((b) => [hourKey(new Date(b.t).getTime()), b]));
  const daily = [];
  const dailyMap = new Map();
  for (let i = 29; i >= 0; i--) {
    const t = todayMs - i * DAY;
    const key = dayKey(t);
    const row = { t: key, costCents: 0, tokens: 0 };
    if (!dailyMap.has(key)) {
      dailyMap.set(key, row);
      daily.push(row);
    }
  }

  const byAgent = new Map();
  const byModel = new Map();
  // Same buckets limited to the last 24 hours, so per-agent rows add up to tokens24h.
  const byAgent24h = new Map();
  const byModel24h = new Map();
  let freshTokens24h = 0;
  let cachedTokens24h = 0;
  let runs24h = 0;
  const runs24 = new Set();
  let todayCostCents = 0;
  let spend24hCents = 0;
  let tokens24h = 0;
  const runCosts = new Map();
  const since24 = now - DAY;

  for (const e of events || []) {
    const at = new Date(e.at || e.occurredAt || e.occurred_at || 0).getTime();
    if (!Number.isFinite(at)) continue;
    const cents = Number(e.costCents ?? e.cost_cents ?? 0) || 0;
    const input = Number(e.inputTokens ?? e.input_tokens ?? 0) || 0;
    const output = Number(e.outputTokens ?? e.output_tokens ?? 0) || 0;
    const cached = Number(e.cachedInputTokens ?? e.cached_input_tokens ?? e.cachedTokens ?? 0) || 0;
    const tokens = Number.isFinite(Number(e.tokens)) ? Number(e.tokens) : input + output;
    // Fresh = tokens that were not served from the prompt cache.
    const fresh = Math.max(0, tokens - cached);
    const agentId = e.agentId || e.agent_id || null;
    const model = e.model || "(unknown)";
    const runId = e.runId || e.heartbeat_run_id || null;

    if (at >= todayMs && at <= now + 5000) todayCostCents += cents;
    const in24 = at >= since24 && at <= now + 5000;
    if (in24) {
      spend24hCents += cents;
      tokens24h += tokens;
      freshTokens24h += fresh;
      cachedTokens24h += Math.min(cached, tokens);
      if (runId) runs24.add(runId);
      if (runId) runCosts.set(runId, (runCosts.get(runId) || 0) + cents);
    }
    const hb = hourlyMap.get(hourKey(at));
    if (hb) { hb.costCents += cents; hb.tokens += tokens; }
    const db = dailyMap.get(dayKey(at));
    if (db) { db.costCents += cents; db.tokens += tokens; }
    if (agentId) {
      const a = byAgent.get(agentId) || { agentId, name: e.agentName || null, costCents: 0, tokens: 0 };
      a.costCents += cents;
      a.tokens += tokens;
      byAgent.set(agentId, a);
    }
    const m = byModel.get(model) || { model, costCents: 0, tokens: 0 };
    m.costCents += cents;
    m.tokens += tokens;
    byModel.set(model, m);
    if (in24) {
      if (agentId) {
        const a = byAgent24h.get(agentId) || { agentId, name: e.agentName || null, costCents: 0, tokens: 0, freshTokens: 0, cachedTokens: 0, runs: 0 };
        a.costCents += cents;
        a.tokens += tokens;
        a.freshTokens += fresh;
        a.cachedTokens += Math.min(cached, tokens);
        a.runs += 1;
        byAgent24h.set(agentId, a);
      }
      const mm = byModel24h.get(model) || { model, costCents: 0, tokens: 0, freshTokens: 0, cachedTokens: 0, runs: 0 };
      mm.costCents += cents;
      mm.tokens += tokens;
      mm.freshTokens += fresh;
      mm.cachedTokens += Math.min(cached, tokens);
      mm.runs += 1;
      byModel24h.set(model, mm);
    }
  }
  runs24h = runs24.size;
  const tok = (rows) => rows.map((a) => ({ ...a, costCents: round(a.costCents), tokens: Math.round(a.tokens), freshTokens: Math.round(a.freshTokens), cachedTokens: Math.round(a.cachedTokens) })).sort((a, b) => b.tokens - a.tokens);

  const runCount = runCosts.size;
  const avgCostCents = runCount ? [...runCosts.values()].reduce((s, n) => s + n, 0) / runCount : 0;
  const budget = dailyBudgetUsd == null || dailyBudgetUsd === "" || Number.isNaN(Number(dailyBudgetUsd)) ? null : Number(dailyBudgetUsd);

  return {
    hourly: hourly.map((b) => ({ t: b.t, costCents: round(b.costCents), tokens: Math.round(b.tokens) })),
    daily: daily.map((b) => ({ t: b.t, costCents: round(b.costCents), tokens: Math.round(b.tokens) })),
    byAgent: [...byAgent.values()].map((a) => ({ ...a, costCents: round(a.costCents), tokens: Math.round(a.tokens) })).sort((a, b) => b.costCents - a.costCents),
    byModel: [...byModel.values()].map((a) => ({ ...a, costCents: round(a.costCents), tokens: Math.round(a.tokens) })).sort((a, b) => b.costCents - a.costCents),
    avgCostCents: round(avgCostCents),
    todayCostCents: round(todayCostCents),
    spend24hCents: round(spend24hCents),
    tokens24h: Math.round(tokens24h),
    freshTokens24h: Math.round(freshTokens24h),
    cachedTokens24h: Math.round(cachedTokens24h),
    runs24h,
    byAgent24h: tok([...byAgent24h.values()]),
    byModel24h: tok([...byModel24h.values()]),
    dailyBudgetUsd: budget,
  };
}

export function eventsFromCostRows(rows) {
  return (rows || []).map((c) => ({
    agentId: c.agent_id,
    model: c.model || null,
    inputTokens: Number(c.input_tokens || 0),
    outputTokens: Number(c.output_tokens || 0),
    costCents: Number(c.cost_cents || 0),
    at: c.occurred_at,
    runId: c.heartbeat_run_id,
  }));
}

const ACTIVE_RUN = new Set(["running", "queued", "starting"]);

export function buildAttention({ approvals, runs, issues, agents }) {
  const dayAgo = Date.now() - DAY;
  const latestFailed = new Map();
  for (const r of runs || []) {
    if (r.status !== "failed") continue;
    const t = new Date(r.finishedAt || r.createdAt || 0).getTime();
    if (!Number.isFinite(t) || t < dayAgo) continue;
    const newerOk = (runs || []).some((o) => o.agentId === r.agentId && o.id !== r.id && o.status === "succeeded" && new Date(o.finishedAt || o.createdAt || 0).getTime() > t);
    if (newerOk) continue;
    const prev = latestFailed.get(r.agentId);
    const prevT = prev ? new Date(prev.finishedAt || prev.createdAt || 0).getTime() : -1;
    if (t >= prevT) latestFailed.set(r.agentId, r);
  }
  const failedRuns = [...latestFailed.values()].sort((a, b) => new Date(b.finishedAt || b.createdAt) - new Date(a.finishedAt || a.createdAt));
  const stuckRuns = (runs || []).filter((r) => r.stuck && ACTIVE_RUN.has(r.status))
    .sort((a, b) => (b.stuckMinutes || 0) - (a.stuckMinutes || 0));
  const pending = (approvals || []).filter((a) => !a.status || a.status === "pending");
  const blockedIssues = (issues || []).filter((i) => i.status === "blocked");
  const errorAgents = (agents || []).filter((a) => a.status === "error" || a.rawStatus === "error").map((a) => ({
    id: a.id, name: a.name, status: a.status || a.rawStatus, errorReason: a.errorReason || null,
  }));
  const budgetAlerts = (agents || []).filter((a) => a.budget && (a.budget.level === "warn" || a.budget.level === "over")).map((a) => ({
    id: a.id, name: a.name, level: a.budget.level, pct: a.budget.pct,
    dailyPct: a.budget.dailyPct, monthlyPct: a.budget.monthlyPct,
    spentTodayCents: a.budget.spentTodayCents, spentMonthCents: a.budget.spentMonthCents,
    dailyUsd: a.budget.dailyUsd, monthlyUsd: a.budget.monthlyUsd,
  }));
  return {
    approvals: pending,
    failedRuns,
    stuckRuns,
    blockedIssues,
    errorAgents,
    budgetAlerts,
    count: pending.length + failedRuns.length + stuckRuns.length + blockedIssues.length + errorAgents.length + budgetAlerts.length,
  };
}

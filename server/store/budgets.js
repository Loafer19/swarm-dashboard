// Per-agent daily and monthly cost caps, persisted as JSON.
import { readJson, writeJson } from "./data-dir.js";

const FILE = "budgets.json";

function load() {
  const raw = readJson(FILE, null);
  if (raw && typeof raw === "object" && raw.agents && typeof raw.agents === "object") return raw;
  return { agents: {} };
}

function save(data) {
  writeJson(FILE, data);
}

export function parseUsd(value, name) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1e7) {
    const e = new Error("bad " + name);
    e.status = 400;
    throw e;
  }
  return Math.round(n * 100) / 100;
}

export function getBudgets() {
  return load().agents;
}

// Company-wide daily budget (USD), persisted in the same /data file.
// `stored` is false until someone saves it from the dashboard; callers then fall back to DAILY_BUDGET_USD.
export function getCompanyDailyBudget() {
  const data = load();
  if (!Object.prototype.hasOwnProperty.call(data, "companyDailyUsd")) return { dailyUsd: null, stored: false, updatedAt: null };
  const v = data.companyDailyUsd;
  return { dailyUsd: v == null ? null : Number(v), stored: true, updatedAt: data.companyDailyUpdatedAt || null };
}

export function putCompanyDailyBudget(value) {
  const dailyUsd = parseUsd(value, "dailyUsd");
  const data = load();
  data.companyDailyUsd = dailyUsd === undefined ? null : dailyUsd;
  data.companyDailyUpdatedAt = new Date().toISOString();
  save(data);
  return getCompanyDailyBudget();
}

export function effectiveCompanyDailyBudget(envDefault) {
  const c = getCompanyDailyBudget();
  if (c.stored) return c.dailyUsd;
  return envDefault == null ? null : Number(envDefault);
}

// Enforcement bookkeeping: remember which agent/period was already auto-stopped so we do it once.
export function getEnforced() {
  const data = load();
  return data.enforced && typeof data.enforced === "object" ? data.enforced : {};
}

export function markEnforced(key, info) {
  const data = load();
  const enforced = data.enforced && typeof data.enforced === "object" ? data.enforced : {};
  enforced[key] = { at: new Date().toISOString(), ...(info || {}) };
  const cutoff = Date.now() - 62 * 86400000;
  for (const [k, v] of Object.entries(enforced)) {
    const t = new Date(v?.at || 0).getTime();
    if (!Number.isFinite(t) || t < cutoff) delete enforced[k];
  }
  data.enforced = enforced;
  save(data);
}

export function clearEnforced(prefixMatch) {
  const data = load();
  const enforced = data.enforced && typeof data.enforced === "object" ? data.enforced : {};
  let changed = false;
  for (const k of Object.keys(enforced)) if (k.startsWith(prefixMatch)) { delete enforced[k]; changed = true; }
  if (changed) { data.enforced = enforced; save(data); }
}

export function putBudget(agentId, patch) {
  const id = String(agentId || "");
  if (!id) {
    const e = new Error("bad agent id");
    e.status = 400;
    throw e;
  }
  const dailyUsd = parseUsd(patch.dailyUsd, "dailyUsd");
  const monthlyUsd = parseUsd(patch.monthlyUsd, "monthlyUsd");
  const data = load();
  const prev = data.agents[id] || { dailyUsd: null, monthlyUsd: null };
  const next = {
    dailyUsd: dailyUsd === undefined ? prev.dailyUsd ?? null : dailyUsd,
    monthlyUsd: monthlyUsd === undefined ? prev.monthlyUsd ?? null : monthlyUsd,
  };
  data.agents[id] = next;
  save(data);
  return next;
}

export function enforcementEnabled() {
  return process.env.BUDGET_ENFORCE !== "0";
}

function num(v) {
  return Number(v || 0) || 0;
}

export function attachBudgets(agents, events, { now = Date.now(), hints = {} } = {}) {
  const data = load();
  let dirty = false;
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const todayMs = dayStart.getTime();
  const monthStart = new Date(dayStart);
  monthStart.setDate(1);
  const monthMs = monthStart.getTime();
  const spent = new Map();
  for (const e of events || []) {
    const at = new Date(e.at || e.occurredAt || e.occurred_at || 0).getTime();
    if (!Number.isFinite(at) || at > now + 5000) continue;
    const id = e.agentId || e.agent_id;
    if (!id) continue;
    const cents = num(e.costCents ?? e.cost_cents);
    const row = spent.get(id) || { today: 0, month: 0 };
    if (at >= todayMs) row.today += cents;
    if (at >= monthMs) row.month += cents;
    spent.set(id, row);
  }
  for (const agent of agents || []) {
    let entry = data.agents[agent.id];
    if (!entry) {
      const hint = hints[agent.id] || {};
      const fromPaperclip = agent.budgetCents == null || agent.budgetCents === "" ? null : Math.round(num(agent.budgetCents)) / 100;
      entry = {
        dailyUsd: hint.dailyUsd == null ? null : hint.dailyUsd,
        monthlyUsd: hint.monthlyUsd != null ? hint.monthlyUsd : (Number.isFinite(fromPaperclip) ? fromPaperclip : null),
      };
      data.agents[agent.id] = entry;
      dirty = true;
    }
    const s = spent.get(agent.id) || { today: 0, month: 0 };
    const dailyPct = entry.dailyUsd > 0 ? ((s.today / 100) / entry.dailyUsd) * 100 : null;
    const monthlyPct = entry.monthlyUsd > 0 ? ((s.month / 100) / entry.monthlyUsd) * 100 : null;
    const pcts = [dailyPct, monthlyPct].filter((n) => n != null);
    const pct = pcts.length ? Math.max(...pcts) : 0;
    let level = "ok";
    if (pct >= 100) level = "over";
    else if (pct >= 80) level = "warn";
    agent.budget = {
      spentTodayCents: Math.round(s.today * 100) / 100,
      spentMonthCents: Math.round(s.month * 100) / 100,
      dailyUsd: entry.dailyUsd ?? null,
      monthlyUsd: entry.monthlyUsd ?? null,
      dailyPct: dailyPct == null ? null : Math.round(dailyPct * 10) / 10,
      monthlyPct: monthlyPct == null ? null : Math.round(monthlyPct * 10) / 10,
      pct: Math.round(pct * 10) / 10,
      level,
      enforcedAt: null,
      enforceEnabled: enforcementEnabled(),
    };
    const enf = data.enforced && typeof data.enforced === "object" ? data.enforced : null;
    if (enf) {
      const dayKey = "agent:" + agent.id + ":daily:" + dayStart.toISOString().slice(0, 10);
      const monthKey = "agent:" + agent.id + ":monthly:" + dayStart.toISOString().slice(0, 7);
      const hit = enf[dayKey] || enf[monthKey];
      if (hit && level === "over") agent.budget.enforcedAt = hit.at || null;
    }
  }
  if (dirty) save(data);
  return data.agents;
}

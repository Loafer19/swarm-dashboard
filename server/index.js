// Swarm Dashboard backend: read-only live view of Paperclip (Postgres) + control proxy to Paperclip HTTP API.
import express from "express";
import { WebSocketServer } from "ws";
import pg from "pg";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { buildAnalytics, buildAttention, eventsFromCostRows, hourKey, dayKey } from "./analytics.js";
import { createDemoStore, tickDemo, materializeDemo, applyDemoControl, createDemoIssue, demoLogs, demoComments, triggerDemoHandoff, triggerDemoStuck, demoHistory } from "./demo.js";
import { annotateStuck } from "./stuck.js";
import { attachBudgets, getBudgets, putBudget } from "./budgets.js";
import { deriveHandoffs } from "./handoffs.js";
import { resolveTask } from "./tasks.js";
import { createTelegram, safeTelegramError } from "./telegram.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const COMPANY_ID = process.env.PAPERCLIP_COMPANY_ID || "";
const PAPERCLIP_API_URL = (process.env.PAPERCLIP_API_URL || "").replace(/\/$/, "");
const PAPERCLIP_API_KEY = process.env.PAPERCLIP_API_KEY || (process.env.PAPERCLIP_API_KEY_FILE ? (() => { try { return fs.readFileSync(process.env.PAPERCLIP_API_KEY_FILE, "utf8").trim(); } catch { return ""; } })() : "");
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || "";
const POLL_MS = Number(process.env.POLL_MS || 1500);
const PAPERCLIP_URL = process.env.PAPERCLIP_PUBLIC_URL || "";
const DAILY_BUDGET_USD = process.env.DAILY_BUDGET_USD != null && process.env.DAILY_BUDGET_USD !== "" && !Number.isNaN(Number(process.env.DAILY_BUDGET_USD))
  ? Number(process.env.DAILY_BUDGET_USD)
  : null;

const demoStore = createDemoStore();
const FORCE_DEMO = process.env.SWARM_FORCE_DEMO === "1";

const pool = !FORCE_DEMO && process.env.DATABASE_URL
  ? new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4, statement_timeout: 8000, application_name: "swarm-dashboard" })
  : null;

let state = null;
let stateHash = "";
let lastError = null;
let wss = null;
let telegram = null;
const logCursors = new Map();
let historyCache = { key: "", at: 0, body: null };

async function q(sql, params = []) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN READ ONLY");
    const r = await c.query(sql, params);
    await c.query("COMMIT");
    return r.rows;
  } catch (e) {
    try { await c.query("ROLLBACK"); } catch {}
    throw e;
  } finally {
    c.release();
  }
}

const iso = (d) => (d ? new Date(d).toISOString() : null);
const ACTIVE = new Set(["running", "queued", "starting"]);

function num(v) { return Number(v || 0) || 0; }

function nameAnalytics(analytics, agentsOut) {
  for (const row of analytics.byAgent) {
    row.name = agentsOut.find((a) => a.id === row.agentId)?.name || row.name || "Unknown";
  }
  return analytics;
}

async function loadAnalytics(cid, costs, agentsOut) {
  try {
    const [hourlyRows, dailyRows, agentRows, modelRows, todayRows, dayRows, avgRows] = await Promise.all([
      q(`select date_trunc('hour', occurred_at) as bucket,
                coalesce(sum(cost_cents), 0) as cost_cents,
                coalesce(sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)), 0) as tokens
         from cost_events
         where company_id = $1 and occurred_at > now() - interval '24 hours'
         group by 1 order by 1`, [cid]),
      q(`select date_trunc('day', occurred_at) as bucket,
                coalesce(sum(cost_cents), 0) as cost_cents,
                coalesce(sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)), 0) as tokens
         from cost_events
         where company_id = $1 and occurred_at > now() - interval '30 days'
         group by 1 order by 1`, [cid]),
      q(`select agent_id,
                coalesce(sum(cost_cents), 0) as cost_cents,
                coalesce(sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)), 0) as tokens
         from cost_events
         where company_id = $1 and occurred_at > now() - interval '30 days'
         group by 1`, [cid]),
      q(`select coalesce(nullif(model, ''), '(unknown)') as model,
                coalesce(sum(cost_cents), 0) as cost_cents,
                coalesce(sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)), 0) as tokens
         from cost_events
         where company_id = $1 and occurred_at > now() - interval '30 days'
         group by 1`, [cid]),
      q(`select coalesce(sum(cost_cents), 0) as cost_cents
         from cost_events
         where company_id = $1 and occurred_at >= date_trunc('day', now())`, [cid]),
      q(`select coalesce(sum(cost_cents), 0) as cost_cents,
                coalesce(sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)), 0) as tokens
         from cost_events
         where company_id = $1 and occurred_at > now() - interval '24 hours'`, [cid]),
      q(`select coalesce(avg(run_cost), 0) as avg_cost, count(*)::int as runs
         from (
           select heartbeat_run_id, sum(cost_cents) as run_cost
           from cost_events
           where company_id = $1 and occurred_at > now() - interval '24 hours' and heartbeat_run_id is not null
           group by heartbeat_run_id
         ) s`, [cid]),
    ]);
    const base = buildAnalytics([], { dailyBudgetUsd: DAILY_BUDGET_USD });
    const hourMap = new Map(base.hourly.map((b) => [hourKey(new Date(b.t).getTime()), b]));
    for (const row of hourlyRows) {
      const b = hourMap.get(hourKey(new Date(row.bucket).getTime()));
      if (!b) continue;
      b.costCents = Math.round(num(row.cost_cents) * 100) / 100;
      b.tokens = Math.round(num(row.tokens));
    }
    const dayMap = new Map(base.daily.map((b) => [b.t, b]));
    for (const row of dailyRows) {
      const key = dayKey(new Date(row.bucket).getTime());
      const b = dayMap.get(key);
      if (!b) continue;
      b.costCents = Math.round(num(row.cost_cents) * 100) / 100;
      b.tokens = Math.round(num(row.tokens));
    }
    base.byAgent = agentRows.map((r) => ({
      agentId: r.agent_id,
      name: agentsOut.find((a) => a.id === r.agent_id)?.name || "Unknown",
      costCents: Math.round(num(r.cost_cents) * 100) / 100,
      tokens: Math.round(num(r.tokens)),
    })).sort((a, b) => b.costCents - a.costCents);
    base.byModel = modelRows.map((r) => ({
      model: r.model || "(unknown)",
      costCents: Math.round(num(r.cost_cents) * 100) / 100,
      tokens: Math.round(num(r.tokens)),
    })).sort((a, b) => b.costCents - a.costCents);
    base.todayCostCents = Math.round(num(todayRows[0]?.cost_cents) * 100) / 100;
    base.spend24hCents = Math.round(num(dayRows[0]?.cost_cents) * 100) / 100;
    base.tokens24h = Math.round(num(dayRows[0]?.tokens));
    base.avgCostCents = Math.round(num(avgRows[0]?.avg_cost) * 100) / 100;
    base.dailyBudgetUsd = DAILY_BUDGET_USD;
    return base;
  } catch {
    return nameAnalytics(buildAnalytics(eventsFromCostRows(costs), { dailyBudgetUsd: DAILY_BUDGET_USD }), agentsOut);
  }
}

async function loadState() {
  if (!pool) {
    tickDemo(demoStore);
    return materializeDemo(demoStore, { authRequired: Boolean(DASHBOARD_PASSWORD), dailyBudgetUsd: DAILY_BUDGET_USD });
  }
  const companies = await q("select id, name, issue_prefix from companies order by created_at");
  const company = companies.find((c) => c.id === COMPANY_ID) || companies[0] || null;
  if (!company) return demoState("empty");
  const cid = company.id;

  const [projects, agents, issues, runs, activity, costs, relations, approvals, workspaces] = await Promise.all([
    q("select id, name, description, status, color, lead_agent_id, paused_at, created_at, updated_at from projects where company_id=$1 and archived_at is null order by created_at", [cid]),
    q("select a.id, a.name, a.role, a.title, a.icon, a.status, a.reports_to, a.capabilities, a.adapter_type, a.adapter_config, a.pause_reason, a.paused_at, a.error_reason, a.last_heartbeat_at, a.spent_monthly_cents, a.budget_monthly_cents, a.created_at, a.updated_at, r.total_input_tokens, r.total_output_tokens, r.total_cached_input_tokens, r.total_cost_cents, r.last_run_id, r.last_run_status, r.last_error from agents a left join agent_runtime_state r on r.agent_id=a.id where a.company_id=$1 order by a.created_at", [cid]),
    q("select id, identifier, title, status, priority, project_id, parent_id, assignee_agent_id, issue_number, started_at, completed_at, created_at, updated_at from issues where company_id=$1 and hidden_at is null order by updated_at desc limit 400", [cid]),
    q("select h.id, h.agent_id, h.issue_id, h.status, h.invocation_source, h.trigger_detail, h.started_at, h.finished_at, h.error, h.exit_code, h.usage_json, h.created_at, h.updated_at, h.last_output_at, h.liveness_state, i.project_id, i.identifier as issue_identifier, i.title as issue_title from heartbeat_runs h left join issues i on i.id=h.issue_id where h.company_id=$1 and (h.created_at > now() - interval '24 hours' or h.started_at > now() - interval '24 hours' or h.finished_at > now() - interval '24 hours' or h.status in ('running','queued','starting')) order by h.created_at desc limit 500", [cid]),
    q("select id, actor_type, actor_id, action, entity_type, entity_id, agent_id, run_id, details, created_at from activity_log where company_id=$1 order by created_at desc limit 60", [cid]),
    q("select agent_id, project_id, heartbeat_run_id, model, input_tokens, cached_input_tokens, output_tokens, cost_cents, occurred_at from cost_events where company_id=$1 and occurred_at > now() - interval '30 days' order by occurred_at desc limit 2000", [cid]),
    q("select issue_id, related_issue_id, type from issue_relations where company_id=$1", [cid]),
    q("select id, type, status, requested_by_agent_id, payload, created_at from approvals where company_id=$1 and status='pending' order by created_at desc limit 50", [cid]),
    q("select id, project_id, name, repo_url, repo_ref, default_ref, is_primary from project_workspaces where company_id=$1", [cid]),
  ]);

  const costByAgent = new Map();
  const costByRun = new Map();
  for (const c of costs) {
    const a = costByAgent.get(c.agent_id) || { input: 0, cached: 0, output: 0, cents: 0, model: null };
    a.input += Number(c.input_tokens || 0); a.cached += Number(c.cached_input_tokens || 0); a.output += Number(c.output_tokens || 0);
    a.cents += Number(c.cost_cents || 0); if (!a.model && c.model) a.model = c.model;
    costByAgent.set(c.agent_id, a);
    if (c.heartbeat_run_id) {
      const r = costByRun.get(c.heartbeat_run_id) || { input: 0, output: 0, cents: 0, model: null };
      r.input += Number(c.input_tokens || 0); r.output += Number(c.output_tokens || 0); r.cents += Number(c.cost_cents || 0);
      if (!r.model && c.model) r.model = c.model;
      costByRun.set(c.heartbeat_run_id, r);
    }
  }

  const runsOut = runs.map((h) => {
    const u = h.usage_json || {};
    const cr = costByRun.get(h.id) || {};
    return {
      id: h.id, agentId: h.agent_id, issueId: h.issue_id, projectId: h.project_id, issueIdentifier: h.issue_identifier, issueTitle: h.issue_title,
      status: h.status, source: h.invocation_source, startedAt: iso(h.started_at), finishedAt: iso(h.finished_at), createdAt: iso(h.created_at),
      lastOutputAt: iso(h.last_output_at), error: h.error, exitCode: h.exit_code, liveness: h.liveness_state,
      inputTokens: Number(u.inputTokens ?? u.input_tokens ?? cr.input ?? 0), outputTokens: Number(u.outputTokens ?? u.output_tokens ?? cr.output ?? 0),
      costCents: Number(u.costCents ?? cr.cents ?? 0), model: u.model || cr.model || null,
    };
  });

  const agentsOut = agents.map((a) => {
    const cfg = a.adapter_config || {};
    const activeRun = runsOut.find((r) => r.agentId === a.id && ACTIVE.has(r.status));
    const lastRun = runsOut.find((r) => r.agentId === a.id);
    const currentIssue = activeRun?.issueId ? issues.find((i) => i.id === activeRun.issueId) : issues.find((i) => i.assignee_agent_id === a.id && ["in_progress", "in_review"].includes(i.status)) || issues.find((i) => i.assignee_agent_id === a.id && ["todo", "backlog", "blocked"].includes(i.status));
    const ca = costByAgent.get(a.id) || {};
    let status = a.status;
    if (activeRun) status = "running";
    return {
      id: a.id, name: a.name, role: a.role, title: a.title, icon: a.icon, status, rawStatus: a.status,
      reportsTo: a.reports_to, capabilities: a.capabilities, adapterType: a.adapter_type,
      model: cfg.model || ca.model || lastRun?.model || null,
      cwd: cfg.cwd || null,
      pauseReason: a.pause_reason, pausedAt: iso(a.paused_at), errorReason: a.error_reason || a.last_error,
      lastHeartbeatAt: iso(a.last_heartbeat_at),
      tokens: { input: Number(a.total_input_tokens || ca.input || 0), output: Number(a.total_output_tokens || ca.output || 0), cached: Number(a.total_cached_input_tokens || 0) },
      costCents: Number(a.total_cost_cents || a.spent_monthly_cents || ca.cents || 0),
      budgetCents: a.budget_monthly_cents,
      activeRunId: activeRun?.id || null,
      activeRunStartedAt: activeRun?.startedAt || activeRun?.createdAt || null,
      lastRunId: lastRun?.id || a.last_run_id || null,
      lastRunStatus: lastRun?.status || a.last_run_status || null,
      currentIssue: currentIssue ? { id: currentIssue.id, identifier: currentIssue.identifier, title: currentIssue.title, status: currentIssue.status, projectId: currentIssue.project_id } : null,
      projectIds: [...new Set(issues.filter((i) => i.assignee_agent_id === a.id && i.project_id).map((i) => i.project_id))],
      runsTotal: runsOut.filter((r) => r.agentId === a.id).length,
      updatedAt: iso(a.updated_at),
    };
  });

  const issuesOut = issues.map((i) => ({
    id: i.id, identifier: i.identifier, title: i.title, status: i.status, priority: i.priority, projectId: i.project_id, parentId: i.parent_id,
    assigneeAgentId: i.assignee_agent_id, startedAt: iso(i.started_at), completedAt: iso(i.completed_at), createdAt: iso(i.created_at), updatedAt: iso(i.updated_at),
  }));
  const activityOut = activity.map((a) => ({ id: a.id, actorType: a.actor_type, actorId: a.actor_id, action: a.action, entityType: a.entity_type, entityId: a.entity_id, agentId: a.agent_id, runId: a.run_id, details: a.details, createdAt: iso(a.created_at) }));
  const relationsOut = relations.map((r) => ({ issueId: r.issue_id, relatedIssueId: r.related_issue_id, type: r.type }));
  annotateStuck(runsOut, agentsOut);
  try { attachBudgets(agentsOut, eventsFromCostRows(costs)); } catch (e) { console.warn("budgets: " + (e.message || e)); }
  const handoffs = deriveHandoffs({ activity: activityOut, issues: issuesOut, agents: agentsOut, relations: relationsOut });

  const analytics = await loadAnalytics(cid, costs, agentsOut);
  const approvalsOut = approvals.map((a) => ({ id: a.id, type: a.type, status: a.status, agentId: a.requested_by_agent_id, payload: a.payload, createdAt: iso(a.created_at) }));
  const attention = buildAttention({ approvals: approvalsOut, runs: runsOut, issues: issuesOut, agents: agentsOut });

  const activeRuns = runsOut.filter((r) => ACTIVE.has(r.status)).length;
  const dayAgo = Date.now() - 86400000;
  const kpis = {
    agents: agentsOut.length,
    running: agentsOut.filter((a) => a.status === "running").length,
    paused: agentsOut.filter((a) => a.rawStatus === "paused").length,
    errors: agentsOut.filter((a) => a.rawStatus === "error" || a.errorReason).length,
    activeRuns,
    runs24h: runsOut.filter((r) => new Date(r.createdAt).getTime() > dayAgo).length,
    issuesOpen: issuesOut.filter((i) => !["done", "cancelled"].includes(i.status)).length,
    issuesDone: issuesOut.filter((i) => i.status === "done").length,
    tokens: agentsOut.reduce((s, a) => s + a.tokens.input + a.tokens.output, 0),
    costCents: agentsOut.reduce((s, a) => s + a.costCents, 0),
    pendingApprovals: approvals.length,
  };

  return {
    mode: activeRuns > 0 ? "live" : "idle",
    demo: false,
    source: "paperclip",
    generatedAt: new Date().toISOString(),
    paperclipUrl: PAPERCLIP_URL,
    controlEnabled: Boolean(PAPERCLIP_API_URL && PAPERCLIP_API_KEY),
    authRequired: Boolean(DASHBOARD_PASSWORD),
    dailyBudgetUsd: DAILY_BUDGET_USD,
    company: { id: company.id, name: company.name, prefix: company.issue_prefix },
    projects: projects.map((p) => ({
      id: p.id, name: p.name, description: p.description, status: p.status, color: p.color, leadAgentId: p.lead_agent_id, pausedAt: iso(p.paused_at),
      workspaces: workspaces.filter((w) => w.project_id === p.id).map((w) => ({ id: w.id, name: w.name, repoUrl: w.repo_url, ref: w.default_ref || w.repo_ref })),
    })),
    agents: agentsOut,
    issues: issuesOut,
    relations: relationsOut,
    handoffs,
    runs: runsOut,
    activity: activityOut,
    approvals: approvalsOut,
    attention,
    analytics,
    kpis,
  };
}

function demoState(reason) {
  return {
    mode: reason === "error" ? "error" : "demo", demo: false, source: reason, generatedAt: new Date().toISOString(), paperclipUrl: null, controlEnabled: false, authRequired: Boolean(DASHBOARD_PASSWORD),
    dailyBudgetUsd: DAILY_BUDGET_USD,
    company: { id: "demo", name: "Demo", prefix: "DEMO" }, projects: [], agents: [], issues: [], relations: [], handoffs: [], runs: [], activity: [], approvals: [],
    attention: { approvals: [], failedRuns: [], blockedIssues: [], errorAgents: [], count: 0 },
    analytics: buildAnalytics([], { dailyBudgetUsd: DAILY_BUDGET_USD }),
    kpis: { agents: 0, running: 0, paused: 0, errors: 0, activeRuns: 0, runs24h: 0, issuesOpen: 0, issuesDone: 0, tokens: 0, costCents: 0, pendingApprovals: 0 },
  };
}

async function refresh(broadcast = true) {
  try {
    const s = await loadState();
    lastError = null;
    const h = crypto.createHash("sha1").update(JSON.stringify({ ...s, generatedAt: 0 })).digest("hex");
    const changed = h !== stateHash;
    state = s; stateHash = h;
    if (broadcast && changed) sendAll({ type: "state", state });
    if (broadcast) await pushLogs();
    if (broadcast && changed && telegram) telegram.onState(state).catch(() => {});
  } catch (e) {
    lastError = String(e.message || e);
    if (state && state.source === "paperclip") state = { ...state, dbError: lastError };
    else state = { ...demoState("error"), mode: "error", error: lastError };
    if (broadcast) sendAll({ type: "state", state });
  }
}

function mapLog(r) {
  let msg = r.message;
  if (!msg && r.payload) msg = typeof r.payload === "string" ? r.payload : JSON.stringify(r.payload);
  return { runId: r.run_id, agentId: r.agent_id, seq: Number(r.seq), type: r.event_type, stream: r.stream, level: r.level, message: msg || "", at: iso(r.created_at) };
}

async function fetchLogs(runIds, sinceSeqByRun = {}) {
  if (!pool || runIds.length === 0) return [];
  const rows = await q("select e.run_id, e.agent_id, e.seq, e.event_type, e.stream, e.level, e.message, e.payload, e.created_at from heartbeat_run_events e where e.run_id = any($1::uuid[]) order by e.created_at desc, e.seq desc limit 1500", [runIds]);
  return rows.reverse().filter((r) => sinceSeqByRun[r.run_id] == null || Number(r.seq) > sinceSeqByRun[r.run_id]).map(mapLog);
}

function watchedRunIds() {
  if (!state?.runs) return [];
  const ids = [];
  ids.push(...state.runs.filter((r) => ACTIVE.has(r.status)).map((r) => r.id));
  ids.push(...state.runs.slice(0, 6).map((r) => r.id));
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
  if (fresh.length) sendAll({ type: "logs", logs: fresh });
}

async function pushLogs() {
  if (!pool) { pushDemoLogs(); return; }
  const ids = watchedRunIds();
  if (!ids.length) return;
  const known = ids.filter((id) => logCursors.has(id));
  for (const id of ids) if (!logCursors.has(id)) logCursors.set(id, null);
  if (!known.length) return;
  const since = {};
  for (const id of known) if (logCursors.get(id) != null) since[id] = logCursors.get(id);
  const logs = await fetchLogs(known, since);
  for (const l of logs) logCursors.set(l.runId, Math.max(logCursors.get(l.runId) ?? -1, l.seq));
  if (logs.length) sendAll({ type: "logs", logs });
}

function sessionToken() { return crypto.createHmac("sha256", DASHBOARD_PASSWORD).update("swarm-session-v1").digest("hex"); }
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) { const i = part.indexOf("="); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
  return out;
}
function safeEq(a, b) { const A = Buffer.from(String(a)), B = Buffer.from(String(b)); return A.length === B.length && crypto.timingSafeEqual(A, B); }
function authed(req) { return !DASHBOARD_PASSWORD || safeEq(parseCookies(req).swarm_session || "", sessionToken()); }

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(express.json({ limit: "256kb" }));

app.get("/healthz", (_req, res) => res.json({ ok: true, mode: state?.mode || "starting", db: Boolean(pool), error: lastError }));

const loginAttempts = new Map();
app.post("/api/login", (req, res) => {
  const ip = req.ip;
  const a = loginAttempts.get(ip) || { n: 0, t: Date.now() };
  if (Date.now() - a.t > 600000) { a.n = 0; a.t = Date.now(); }
  if (a.n >= 10) return res.status(429).json({ error: "Too many attempts" });
  if (!DASHBOARD_PASSWORD || safeEq(req.body?.password || "", DASHBOARD_PASSWORD)) {
    a.n = 0;
    res.setHeader("Set-Cookie", "swarm_session=" + sessionToken() + "; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000");
    return res.json({ ok: true });
  }
  a.n++; loginAttempts.set(ip, a);
  res.status(401).json({ error: "Wrong password" });
});
app.post("/api/logout", (_req, res) => { res.setHeader("Set-Cookie", "swarm_session=; HttpOnly; Secure; Path=/; Max-Age=0"); res.json({ ok: true }); });
app.get("/api/session", (req, res) => res.json({ authRequired: Boolean(DASHBOARD_PASSWORD), authed: authed(req) }));

app.post("/api/telegram/webhook", async (req, res) => {
  try {
    if (!telegram) return res.status(503).json({ ok: false, error: "telegram unavailable" });
    res.json(await telegram.handleWebhook(req));
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: safeTelegramError(e) });
  }
});

app.use("/api", (req, res, next) => (authed(req) ? next() : res.status(401).json({ error: "auth_required" })));

app.get("/api/state", async (_req, res) => { if (!state) await refresh(false); res.json(state); });

app.get("/api/logs", async (req, res) => {
  try {
    let ids = String(req.query.runs || "").split(",").filter(Boolean);
    if (!ids.length && req.query.agent) ids = (state?.runs || []).filter((r) => r.agentId === req.query.agent).slice(0, 5).map((r) => r.id);
    if (!ids.length) ids = watchedRunIds();
    ids = ids.slice(0, 12);
    if (!pool) {
      const logs = demoLogs(demoStore, ids);
      for (const id of ids) {
        const seqs = logs.filter((l) => l.runId === id);
        if (logCursors.get(id) == null) logCursors.set(id, seqs.reduce((m, l) => Math.max(m, l.seq), -1));
      }
      return res.json({ runs: ids, logs: logs.slice(-800) });
    }
    ids = ids.filter((id) => uuid(id));
    const logs = await fetchLogs(ids);
    for (const id of ids) if (logCursors.get(id) == null) logCursors.set(id, logs.filter((l) => l.runId === id).reduce((m, l) => Math.max(m, l.seq), -1));
    res.json({ runs: ids, logs: logs.slice(-800) });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

app.get("/api/issues/:id/comments", async (req, res) => {
  try {
    if (!pool) return res.json(demoComments(demoStore, req.params.id));
    const rows = await q("select c.id, c.body, c.author_type, c.author_agent_id, c.created_at, a.name as agent_name from issue_comments c left join agents a on a.id=c.author_agent_id where c.issue_id=$1 and c.deleted_at is null order by c.created_at asc limit 100", [req.params.id]);
    res.json(rows.map((c) => ({ id: c.id, body: c.body, authorType: c.author_type, author: c.agent_name || (c.author_type === "user" ? "Board" : c.author_type), createdAt: iso(c.created_at) })));
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

async function pc(method, p, body) {
  if (!PAPERCLIP_API_URL || !PAPERCLIP_API_KEY) { const e = new Error("Control is not configured (PAPERCLIP_API_KEY missing)"); e.status = 503; throw e; }
  const r = await fetch(PAPERCLIP_API_URL + "/api" + p, {
    method, headers: { "content-type": "application/json", authorization: "Bearer " + PAPERCLIP_API_KEY },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
  if (!r.ok) { const e = new Error(data?.error || data?.message || ("Paperclip " + r.status)); e.status = r.status; e.data = data; throw e; }
  return data;
}
const uuid = (s) => /^[0-9a-f-]{36}$/i.test(s || "");
const optId = (value, name, { demo = false } = {}) => {
  if (value == null || value === "") return null;
  const s = String(value);
  if (demo) return s;
  if (!uuid(s)) { const e = new Error("bad " + name); e.status = 400; throw e; }
  return s;
};
const ctl = (fn) => async (req, res) => {
  const id = req.params.id;
  if (!id) return res.status(400).json({ ok: false, error: "bad id" });
  if (!pool) {
    try {
      const out = applyDemoControl(demoStore, { route: req.route?.path || req.path, id, body: req.body || {} });
      res.json({ ok: true, result: out });
      setTimeout(() => refresh(true), 40);
    } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
    return;
  }
  if (!uuid(id)) return res.status(400).json({ ok: false, error: "bad id" });
  try { const out = await fn(req); res.json({ ok: true, result: out }); setTimeout(() => refresh(true), 400); }
  catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message, details: e.data }); }
};

app.post("/api/control/agents/:id/wake", ctl((req) => pc("POST", "/agents/" + req.params.id + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason: "Swarm dashboard: wake" })));
app.post("/api/control/agents/:id/pause", ctl((req) => pc("POST", "/agents/" + req.params.id + "/pause", {})));
app.post("/api/control/agents/:id/resume", ctl((req) => pc("POST", "/agents/" + req.params.id + "/resume", {})));
app.post("/api/control/agents/:id/heartbeat", ctl((req) => pc("POST", "/agents/" + req.params.id + "/heartbeat/invoke", {})));
app.post("/api/control/runs/:id/stop", ctl((req) => pc("POST", "/heartbeat-runs/" + req.params.id + "/cancel", {})));
app.post("/api/control/runs/:id/retry", ctl(async (req) => {
  const run = (state?.runs || []).find((r) => r.id === req.params.id);
  if (!run?.agentId) { const e = new Error("run not found"); e.status = 404; throw e; }
  if (!uuid(run.agentId)) { const e = new Error("bad agent id"); e.status = 400; throw e; }
  return pc("POST", "/agents/" + run.agentId + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason: "Swarm dashboard: retry run" });
}));
app.post("/api/control/approvals/:id/approve", ctl((req) => pc("POST", "/approvals/" + req.params.id + "/approve", { decisionNote: req.body?.decisionNote || req.body?.note || "Approved from Swarm dashboard" })));
app.post("/api/control/approvals/:id/reject", ctl((req) => pc("POST", "/approvals/" + req.params.id + "/reject", { decisionNote: req.body?.decisionNote || req.body?.note || "Rejected from Swarm dashboard" })));
app.post("/api/control/issues", async (req, res) => {
  try {
    const title = String(req.body?.title || "").trim();
    if (!title) return res.status(400).json({ ok: false, error: "title required" });
    if (title.length > 300) return res.status(400).json({ ok: false, error: "title too long" });
    const description = req.body?.description == null ? "" : String(req.body.description).slice(0, 8000);
    const priority = req.body?.priority || "medium";
    const status = req.body?.status || "todo";
    const prios = ["low", "medium", "high", "critical", "urgent"];
    const statuses = ["backlog", "todo", "in_progress", "in_review", "blocked", "done", "cancelled"];
    if (!prios.includes(priority)) return res.status(400).json({ ok: false, error: "bad priority" });
    if (!statuses.includes(status)) return res.status(400).json({ ok: false, error: "bad status" });
    const wake = Boolean(req.body?.wake);
    if (!pool) {
      const issue = createDemoIssue(demoStore, {
        title, description, priority, status, wake,
        projectId: optId(req.body?.projectId, "projectId", { demo: true }),
        assigneeAgentId: optId(req.body?.assigneeAgentId, "assigneeAgentId", { demo: true }),
      });
      res.json({ ok: true, result: issue });
      setTimeout(() => refresh(true), 40);
      return;
    }
    const projectId = optId(req.body?.projectId, "projectId");
    const assigneeAgentId = optId(req.body?.assigneeAgentId, "assigneeAgentId");
    const companyId = state?.company?.id;
    if (!companyId || !uuid(companyId)) return res.status(503).json({ ok: false, error: "company unknown" });
    const body = { title, description, priority, status };
    if (projectId) body.projectId = projectId;
    if (assigneeAgentId) body.assigneeAgentId = assigneeAgentId;
    const created = await pc("POST", "/companies/" + companyId + "/issues", body);
    if (wake && assigneeAgentId) {
      try { await pc("POST", "/agents/" + assigneeAgentId + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason: "Swarm dashboard: new task" }); } catch {}
    }
    res.json({ ok: true, result: created });
    setTimeout(() => refresh(true), 400);
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message, details: e.data });
  }
});
app.post("/api/control/issues/:id/approve", ctl(async (req) => {
  const note = req.body?.note || "Approved from Swarm dashboard";
  await pc("POST", "/issues/" + req.params.id + "/comments", { body: "✅ " + note });
  return pc("PATCH", "/issues/" + req.params.id, { status: "done" });
}));
async function executeTask(action, rawId) {
  if (!state) await refresh(false);
  const live = pool ? state : materializeDemo(demoStore, { authRequired: Boolean(DASHBOARD_PASSWORD), dailyBudgetUsd: DAILY_BUDGET_USD });
  const resolved = resolveTask(live, rawId);
  if (resolved.error) {
    const e = new Error(resolved.error);
    e.status = resolved.status || 400;
    throw e;
  }
  const run = resolved.run;
  if (action === "stop") {
    if (!ACTIVE.has(run.status)) {
      const e = new Error("no active run to stop");
      e.status = 409;
      throw e;
    }
    if (!pool) return applyDemoControl(demoStore, { route: "/api/control/runs/" + run.id + "/stop", id: run.id, body: {} });
    if (!uuid(run.id)) { const e = new Error("bad id"); e.status = 400; throw e; }
    return pc("POST", "/heartbeat-runs/" + run.id + "/cancel", {});
  }
  if (action === "retry") {
    if (!run.agentId) { const e = new Error("run has no agent"); e.status = 404; throw e; }
    if (!pool) return applyDemoControl(demoStore, { route: "/api/control/runs/" + run.id + "/retry", id: run.id, body: {} });
    if (!uuid(run.agentId)) { const e = new Error("bad agent id"); e.status = 400; throw e; }
    return pc("POST", "/agents/" + run.agentId + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason: "Swarm dashboard: retry" });
  }
  const e = new Error("unknown action");
  e.status = 400;
  throw e;
}

function taskRoute(action) {
  return async (req, res) => {
    try {
      const out = await executeTask(action, req.params.id);
      res.json({ ok: true, result: out });
      setTimeout(() => refresh(true), pool ? 400 : 40);
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  };
}

app.post("/api/tasks/:id/stop", taskRoute("stop"));
app.post("/api/tasks/:id/retry", taskRoute("retry"));

app.get("/api/budgets", (_req, res) => {
  const computed = {};
  for (const agent of state?.agents || []) if (agent.budget) computed[agent.id] = agent.budget;
  res.json({ agents: getBudgets(), computed });
});

app.put("/api/budgets/:agentId", (req, res) => {
  try {
    const known = (state?.agents || []).some((a) => a.id === req.params.agentId);
    if (state?.agents?.length && !known) return res.status(404).json({ error: "agent not found" });
    const saved = putBudget(req.params.agentId, { dailyUsd: req.body?.dailyUsd, monthlyUsd: req.body?.monthlyUsd });
    res.json({ ok: true, agentId: req.params.agentId, budget: saved });
    setTimeout(() => refresh(true), 30);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.get("/api/history", async (req, res) => {
  try {
    const hours = Math.min(168, Math.max(1, Number(req.query.hours || 24) || 24));
    const key = (pool ? "live:" : "demo:") + hours + ":" + stateHash;
    if (historyCache.key === key && Date.now() - historyCache.at < 4000) return res.json(historyCache.body);
    const body = pool ? await liveHistory(hours) : demoHistory(demoStore, hours);
    historyCache = { key, at: Date.now(), body };
    res.json(body);
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

async function liveHistory(hours) {
  const cid = state?.company?.id;
  const now = Date.now();
  const from = new Date(now - hours * 3600000).toISOString();
  const to = new Date(now).toISOString();
  if (!cid) return { hours, from, to, generatedAt: to, runs: [], handoffs: [], costs: [] };
  const [runRows, costRows, activityRows] = await Promise.all([
    q(`select h.id, h.agent_id, h.issue_id, h.status, h.started_at, h.finished_at, h.last_output_at, i.identifier as issue_identifier
       from heartbeat_runs h left join issues i on i.id = h.issue_id
       where h.company_id = $1 and (
         coalesce(h.started_at, h.created_at) > now() - make_interval(hours => $2::int)
         or h.finished_at > now() - make_interval(hours => $2::int)
         or h.status in ('running','queued','starting')
       )
       order by h.created_at desc limit 800`, [cid, hours]),
    q(`select agent_id, occurred_at, cost_cents, coalesce(input_tokens,0) + coalesce(output_tokens,0) as tokens
       from cost_events
       where company_id = $1 and occurred_at > now() - make_interval(hours => $2::int)
       order by occurred_at desc limit 3000`, [cid, hours]),
    q(`select id, actor_type, actor_id, action, entity_type, entity_id, agent_id, run_id, details, created_at
       from activity_log
       where company_id = $1 and created_at > now() - make_interval(hours => $2::int)
       order by created_at desc limit 500`, [cid, hours]),
  ]);
  const activityOut = activityRows.map((a) => ({
    id: a.id, actorType: a.actor_type, actorId: a.actor_id, action: a.action, entityType: a.entity_type,
    entityId: a.entity_id, agentId: a.agent_id, runId: a.run_id, details: a.details, createdAt: iso(a.created_at),
  }));
  const handoffs = deriveHandoffs({
    activity: activityOut,
    issues: state?.issues || [],
    agents: state?.agents || [],
    relations: state?.relations || [],
  }).filter((h) => {
    const at = new Date(h.at || 0).getTime();
    return Number.isFinite(at) && at >= now - hours * 3600000;
  });
  return {
    hours, from, to, generatedAt: to,
    runs: runRows.map((h) => ({
      id: h.id, agentId: h.agent_id, issueId: h.issue_id, issueIdentifier: h.issue_identifier,
      status: h.status, startedAt: iso(h.started_at), finishedAt: iso(h.finished_at), lastOutputAt: iso(h.last_output_at),
    })),
    handoffs,
    costs: costRows.map((c) => ({ agentId: c.agent_id, at: iso(c.occurred_at), costCents: Number(c.cost_cents || 0), tokens: Number(c.tokens || 0) })),
  };
}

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

app.get("/api/telegram/status", (_req, res) => res.json(telegram ? telegram.status() : { configured: false }));
app.get("/api/telegram/config", (_req, res) => res.json(telegram ? telegram.status() : { configured: false }));
app.put("/api/telegram/config", (req, res) => {
  try {
    if (!telegram) return res.status(503).json({ error: "telegram unavailable" });
    res.json(telegram.updateConfig(req.body || {}));
  } catch (e) {
    res.status(e.status || 500).json({ error: safeTelegramError(e) });
  }
});
app.post("/api/telegram/test", async (_req, res) => {
  try {
    if (!telegram) return res.status(503).json({ error: "telegram unavailable" });
    res.json(await telegram.sendTest());
  } catch (e) {
    res.status(e.status || 500).json({ error: safeTelegramError(e) });
  }
});

async function executeExternal(action, arg) {
  if (!state) await refresh(false);
  if (action === "new") {
    const title = String(arg || "").trim();
    if (!title) { const e = new Error("title required"); e.status = 400; throw e; }
    if (!pool) {
      const issue = createDemoIssue(demoStore, { title, description: "", priority: "medium", status: "todo" });
      setTimeout(() => refresh(true), 40);
      return { summary: (issue.identifier || issue.id) + " " + title };
    }
    const companyId = state?.company?.id;
    if (!companyId || !uuid(companyId)) { const e = new Error("company unknown"); e.status = 503; throw e; }
    const created = await pc("POST", "/companies/" + companyId + "/issues", { title, description: "", priority: "medium", status: "todo" });
    setTimeout(() => refresh(true), 400);
    return { summary: (created.identifier || created.id || "issue") + " " + title };
  }
  if (action === "approve") {
    if (!pool) {
      applyDemoControl(demoStore, { route: "/api/control/approvals/" + arg + "/approve", id: String(arg), body: {} });
      setTimeout(() => refresh(true), 40);
      return { summary: "approved " + arg };
    }
    if (!uuid(arg)) { const e = new Error("bad id"); e.status = 400; throw e; }
    await pc("POST", "/approvals/" + arg + "/approve", { decisionNote: "Approved from Telegram" });
    setTimeout(() => refresh(true), 400);
    return { summary: "approved " + arg };
  }
  const out = await executeTask(action, arg);
  setTimeout(() => refresh(true), pool ? 400 : 40);
  return { summary: (out?.issueIdentifier || out?.runId || out?.agentId || action) + " " + (out?.status || "ok") };
}

app.post("/api/control/issues/:id/steer", ctl(async (req) => {
  const body = String(req.body?.body || "").trim();
  if (!body) { const e = new Error("Empty steer message"); e.status = 400; throw e; }
  const out = await pc("POST", "/issues/" + req.params.id + "/comments", { body });
  const agentId = req.body?.agentId;
  if (agentId && uuid(agentId)) { try { await pc("POST", "/agents/" + agentId + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason: "Swarm dashboard: steer" }); } catch {} }
  return out;
}));

app.use("/api", (_req, res) => res.status(404).json({ error: "not_found" }));

const dist = path.join(__dirname, "..", "web", "dist");
app.use(express.static(dist, { index: "index.html", maxAge: "1h" }));
app.get(/^(?!\/(api|ws|healthz)).*/, (_req, res) => res.sendFile(path.join(dist, "index.html")));

const server = http.createServer(app);
wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname !== "/ws") return socket.destroy();
  if (!authed(req)) { socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});
function sendAll(msg) { const s = JSON.stringify(msg); for (const c of wss.clients) if (c.readyState === 1) c.send(s); }
wss.on("connection", async (ws) => {
  if (!state) await refresh(false);
  ws.send(JSON.stringify({ type: "state", state }));
  ws.isAlive = true;
  ws.sub = null;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg && msg.type === "subscribe") ws.sub = { agentId: msg.agentId ? String(msg.agentId) : null };
  });
});
setInterval(() => { for (const c of wss.clients) { if (!c.isAlive) { c.terminate(); continue; } c.isAlive = false; c.ping(); } }, 30000).unref();
setInterval(() => refresh(true), POLL_MS);

telegram = createTelegram({ getState: () => state, exec: (action, arg) => executeExternal(action, arg) });
telegram.start();

server.listen(PORT, "0.0.0.0", () => console.log("swarm-dashboard listening on " + PORT + " (db=" + Boolean(pool) + ", control=" + Boolean(PAPERCLIP_API_KEY) + ", auth=" + Boolean(DASHBOARD_PASSWORD) + ", demo=" + !pool + ")"));
refresh(false);

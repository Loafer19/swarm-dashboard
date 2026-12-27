// Paperclip adapter: read-only Postgres snapshot plus the HTTP control client.
import pg from "pg";
import { buildAnalytics, buildAttention, eventsFromCostRows, hourKey, dayKey } from "../store/analytics.js";
import { annotateStuck, ACTIVE } from "../store/stuck.js";
import { attachBudgets } from "../store/budgets.js";
import { deriveHandoffs } from "../store/handoffs.js";
import { COMPANY_ID, PAPERCLIP_API_URL, PAPERCLIP_API_KEY, PAPERCLIP_URL, DAILY_BUDGET_USD, DASHBOARD_PASSWORD, FORCE_DEMO } from "../config.js";

export { ACTIVE, PAPERCLIP_API_URL, PAPERCLIP_API_KEY, PAPERCLIP_URL, DAILY_BUDGET_USD, DASHBOARD_PASSWORD };

export const pool = !FORCE_DEMO && process.env.DATABASE_URL
  ? new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4, statement_timeout: 8000, application_name: "swarm-dashboard" })
  : null;

export async function q(sql, params = []) {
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

export const iso = (d) => (d ? new Date(d).toISOString() : null);
function num(v) { return Number(v || 0) || 0; }

export const uuid = (s) => /^[0-9a-f-]{36}$/i.test(s || "");

export const optId = (value, name, { demo = false } = {}) => {
  if (value == null || value === "") return null;
  const s = String(value);
  if (demo) return s;
  if (!uuid(s)) { const e = new Error("bad " + name); e.status = 400; throw e; }
  return s;
};

export async function pc(method, p, body) {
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

export function emptyState(reason) {
  return {
    mode: reason === "error" ? "error" : "demo", demo: false, source: reason, generatedAt: new Date().toISOString(), paperclipUrl: null, controlEnabled: false, authRequired: Boolean(DASHBOARD_PASSWORD),
    dailyBudgetUsd: DAILY_BUDGET_USD,
    company: { id: "demo", name: "Demo", prefix: "DEMO" }, projects: [], agents: [], issues: [], relations: [], handoffs: [], runs: [], activity: [], approvals: [],
    attention: { approvals: [], failedRuns: [], blockedIssues: [], errorAgents: [], count: 0 },
    analytics: buildAnalytics([], { dailyBudgetUsd: DAILY_BUDGET_USD }),
    kpis: { agents: 0, running: 0, paused: 0, errors: 0, activeRuns: 0, runs24h: 0, issuesOpen: 0, issuesDone: 0, tokens: 0, costCents: 0, pendingApprovals: 0 },
  };
}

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

export async function loadPaperclipState() {
  const companies = await q("select id, name, issue_prefix from companies order by created_at");
  const company = companies.find((c) => c.id === COMPANY_ID) || companies[0] || null;
  if (!company) return emptyState("empty");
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

// Keys the activity parser understands. Anything else on a run event stays out of the
// websocket payload so tool stdout cannot bloat the live stream.
const PAYLOAD_KEYS = new Set([
  "tool", "toolName", "tool_name", "name", "command", "cmd", "argv", "status", "outcome", "state", "error", "ok",
  "path", "file", "filePath", "file_path", "filepath", "target_file", "targetFile", "files", "paths",
  "action", "op", "kind", "operation", "input", "args", "arguments", "parameters", "toolInput", "tool_input",
  "commit", "sha", "pr", "pullRequest", "pull_request", "url", "urls", "href", "html_url", "htmlUrl", "link", "links",
  "usage", "tokens", "inputTokens", "outputTokens", "input_tokens", "output_tokens",
  "cachedInputTokens", "cache_read_input_tokens", "costCents", "cost_cents", "costUsd", "cost_usd", "cost",
  "total_cost_usd", "totalCostUsd", "prpEvent", "payload", "span", "summary", "title", "subject", "message",
  "result", "output", "toolCallId", "tool_call_id", "toolUseId", "tool_use_id", "tool_id", "callId", "call_id",
  "id", "executionId", "exitCode", "exit_code", "is_error", "isError", "content", "type", "subtype",
  "semantic_tool", "query", "number", "commits", "sessionID", "sessionId",
]);

function slimPayload(value) {
  try {
    let nodes = 0;
    const walk = (v, depth) => {
      if (v == null || nodes >= 80) return undefined;
      nodes += 1;
      if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
      if (typeof v === "boolean") return v;
      if (typeof v === "string") {
        const s = v.length > 360 ? v.slice(0, 360) : v;
        return s.length ? s : undefined;
      }
      if (depth >= 5) return undefined;
      if (Array.isArray(v)) {
        const out = [];
        for (const item of v.slice(0, 16)) {
          const next = walk(item, depth + 1);
          if (next !== undefined) out.push(next);
        }
        return out.length ? out : undefined;
      }
      if (typeof v !== "object") return undefined;
      const out = {};
      for (const [key, val] of Object.entries(v)) {
        if (!PAYLOAD_KEYS.has(key)) continue;
        const next = walk(val, depth + 1);
        if (next !== undefined) out[key] = next;
      }
      return Object.keys(out).length ? out : undefined;
    };
    return walk(value, 0);
  } catch {
    return undefined;
  }
}

function coercePayload(payload) {
  if (payload == null) return undefined;
  let value = payload;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
    try { value = JSON.parse(trimmed); } catch { return undefined; }
  }
  if (!value || typeof value !== "object") return undefined;
  return slimPayload(value);
}

export function mapLog(r) {
  let msg = r.message;
  if (!msg && r.payload) {
    try { msg = typeof r.payload === "string" ? r.payload : JSON.stringify(r.payload); } catch { msg = ""; }
  }
  if (typeof msg !== "string") {
    try { msg = msg == null ? "" : JSON.stringify(msg); } catch { msg = ""; }
  }
  const row = {
    runId: r.run_id,
    agentId: r.agent_id,
    seq: Number(r.seq),
    type: r.event_type,
    stream: r.stream,
    level: r.level,
    message: msg || "",
    at: iso(r.created_at),
  };
  const payload = coercePayload(r.payload);
  if (payload) row.payload = payload;
  return row;
}

export async function fetchLogs(runIds, sinceSeqByRun = {}) {
  if (!pool || runIds.length === 0) return [];
  const rows = await q("select e.run_id, e.agent_id, e.seq, e.event_type, e.stream, e.level, e.message, e.payload, e.created_at from heartbeat_run_events e where e.run_id = any($1::uuid[]) order by e.created_at desc, e.seq desc limit 1500", [runIds]);
  return rows.reverse().filter((r) => sinceSeqByRun[r.run_id] == null || Number(r.seq) > sinceSeqByRun[r.run_id]).map(mapLog);
}

export async function liveHistory(state, hours) {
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

// ---------- Mission output extraction ----------
// Paperclip's run event tail is dominated by runner lifecycle lines. These helpers
// recover the agent's real answer from the run result, issue comments, or filtered logs.

const RUNNER_NOISE = [
  /^task\.run\./i,
  /\btask\.run\.(measured|started|finished|completed)/i,
  /\brun succeeded\b/i,
  /\brun (failed|cancelled|timed out)\b.*\bexit code\b/i,
  /run scratch cleaned/i,
  /run presentation resolved/i,
  /recorded owned local cleanup/i,
  /instruction working copy is unchanged/i,
  /^(starting|started) (run|heartbeat|adapter)\b/i,
  /^(preparing|prepared) (workspace|worktree|working copy)/i,
  /^\[?(paperclip|runner|heartbeat)\]?[:\s].*(cleanup|scratch|workspace|lifecycle)/i,
  /^(exit code|process exited)\b/i,
];

export function isPaperclipRunnerNoise(row) {
  if (row == null) return true;
  const stream = typeof row === "object" ? String(row.stream || "").toLowerCase() : "";
  if (stream === "system") return true;
  const msg = String(typeof row === "object" ? (row.message ?? "") : row).trim();
  if (!msg) return true;
  return RUNNER_NOISE.some((rx) => rx.test(msg));
}

// Keep the last `maxLines` meaningful (non-runner) log lines, capped at `maxChars`.
export function meaningfulLogText(rows, { maxLines = 200, maxChars = 12000, dropStderr = true } = {}) {
  const kept = [];
  for (const r of rows || []) {
    if (dropStderr && r && typeof r === "object" && r.stream === "stderr") continue;
    if (isPaperclipRunnerNoise(r)) continue;
    const msg = String(typeof r === "object" ? (r.message ?? "") : r).replace(/\s+$/, "");
    if (msg.trim()) kept.push(msg);
  }
  return kept.slice(-maxLines).join("\n").slice(-maxChars);
}

function stringifyResult(v) {
  if (v == null) return "";
  if (typeof v === "string") return v.trim();
  if (typeof v === "object") {
    try { return JSON.stringify(v, null, 2); } catch { return ""; }
  }
  return String(v);
}

// Pull agent text from a run object / result_json payload (result, output, summary, resultJson, message).
export function runResultText(run) {
  if (!run || typeof run !== "object") return "";
  const sources = [run, run.resultJson, run.result_json].filter((x) => x && typeof x === "object");
  const out = [];
  for (const src of sources) {
    for (const key of ["result", "output", "summary", "message", "text", "response"]) {
      if (key === "result" && src === run && src.resultJson) continue;
      const t = stringifyResult(src[key]);
      if (t && !out.includes(t)) out.push(t);
    }
    if (typeof src.resultJson === "string" && src.resultJson.trim() && !out.includes(src.resultJson.trim())) out.push(src.resultJson.trim());
  }
  if (typeof run.resultJson === "string" && run.resultJson.trim()) out.push(run.resultJson.trim());
  return out.join("\n\n").slice(0, 12000);
}

export async function fetchPaperclipRunResult(runId) {
  if (!pool || !uuid(runId)) return { text: "", issueId: null };
  try {
    const rows = await q("select issue_id, result_json, stdout_excerpt from heartbeat_runs where id=$1 limit 1", [runId]);
    const row = rows[0];
    if (!row) return { text: "", issueId: null };
    let text = runResultText({ resultJson: row.result_json });
    if (!text && row.stdout_excerpt) {
      text = meaningfulLogText(String(row.stdout_excerpt).split(/\r?\n/));
    }
    return { text, issueId: row.issue_id || null };
  } catch {
    return { text: "", issueId: null };
  }
}

export async function fetchPaperclipIssueComments(issueId) {
  if (!issueId) return [];
  if (pool && uuid(issueId)) {
    try {
      const rows = await q("select c.id, c.body, c.author_type, c.author_agent_id, c.created_at from issue_comments c where c.issue_id=$1 and c.deleted_at is null order by c.created_at asc limit 100", [issueId]);
      return rows.map((c) => ({ id: c.id, body: c.body, authorType: c.author_type, authorAgentId: c.author_agent_id, createdAt: iso(c.created_at) }));
    } catch { /* fall through to HTTP */ }
  }
  if (!uuid(issueId) || !PAPERCLIP_API_URL || !PAPERCLIP_API_KEY) return [];
  try {
    const data = await pc("GET", "/issues/" + issueId + "/comments");
    const list = Array.isArray(data) ? data : Array.isArray(data?.comments) ? data.comments : [];
    return list.map((c) => ({ id: c.id, body: c.body, authorType: c.authorType || c.author_type, authorAgentId: c.authorAgentId || c.author_agent_id, createdAt: c.createdAt || c.created_at }));
  } catch {
    return [];
  }
}

// Agent-authored comments on the run's issue, newest last. Prefer comments written during/after the run.
export function agentCommentText(comments, { since = null } = {}) {
  const sinceMs = since ? new Date(since).getTime() - 5000 : null;
  const agent = (comments || []).filter((c) => {
    const t = String(c.authorType || "").toLowerCase();
    if (t && t !== "agent") return false;
    if (sinceMs && c.createdAt && new Date(c.createdAt).getTime() < sinceMs) return false;
    return String(c.body || "").trim();
  });
  return agent.slice(-3).map((c) => String(c.body).trim()).join("\n\n").slice(-12000);
}

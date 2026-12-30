import { workerBaseType } from "./roles.js";
// Result quality / agent metrics, computed on read from stored missions (hot + archived).
// Pure functions: the route passes missions, projects and (optionally) cached GitHub PR states.

const DAY = 86400000;
export const RANGES = { "7d": 7, "30d": 30, all: null };
const DONE_MISSION = new Set(["done"]);
const FAILED_MISSION = new Set(["failed", "stopped", "budget_stopped", "cancelled", "rejected"]);
const DONE_WORKER = new Set(["succeeded", "done", "completed"]);
const FAILED_WORKER = new Set(["failed", "cancelled", "stopped", "stuck", "timed_out"]);

const ms = (v) => {
  const t = v ? new Date(v).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
};
const round = (n, d = 2) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);
const rate = (num, den) => (den > 0 ? round(num / den, 3) : null);

export function normalizeRange(value) {
  const r = String(value || "30d").toLowerCase();
  return Object.prototype.hasOwnProperty.call(RANGES, r) ? r : "30d";
}

// Reviewer verdict from the reviewer's own report text. Heuristic: explicit verdict phrases win,
// "non-blocking" and GitHub's "rejected a formal review" notes are ignored.
const CHANGES_RE = /(request(?:ed|ing)?[\s_-]+changes|changes[\s_-]+requested|\bnot approved\b|verdict\W{0,6}(?:reject(?:ed)?|block(?:ed)?|fail(?:ed)?)|\*\*reject(?:ed)?\*\*|\bdo not merge\b|\bneeds? (?:changes|fixes|rework)\b)/gi;
const APPROVE_RE = /(verdict\W{0,6}(?:approve[d]?|lgtm|pass(?:ed)?)|\*\*approve[d]?\*\*|\bapprove[d]?\b(?=[^.\n]{0,40}(?:pr|pull request|#\d|merge))|\blgtm\b|\bno (?:merge |contract-breaking )?(?:blockers?|blocking issues?)\b|\blooks good\b)/gi;

export function reviewerVerdict(text) {
  let t = String(text || "");
  if (!t.trim()) return null;
  // Drop JSON stream lines (thinking deltas repeat the same words) and GitHub API refusal notes.
  t = t.split("\n").filter((l) => !/^\s*\{"type"/.test(l)).join("\n");
  t = t.replace(/github rejected[^\n.]*/gi, " ").replace(/non[- ]blocking/gi, " ");
  let last = null;
  let lastIdx = -1;
  for (const m of t.matchAll(CHANGES_RE)) if (m.index >= lastIdx) { lastIdx = m.index; last = "changes_requested"; }
  for (const m of t.matchAll(APPROVE_RE)) if (m.index > lastIdx) { lastIdx = m.index; last = "approved"; }
  return last;
}

function missionProjectIds(m, projects) {
  if (projects && typeof projects.inferProjectIdsForMission === "function") {
    try { return projects.inferProjectIdsForMission(m) || []; } catch {}
  }
  return Array.isArray(m.projectIds) ? m.projectIds.map(String) : [];
}

function missionPrs(m) {
  const urls = [m.prUrl, ...(m.workers || []).map((w) => w.prUrl)].filter(Boolean).map((u) => String(u).trim());
  return [...new Set(urls)];
}

function missionEnd(m) {
  return ms(m.finishedAt) ?? ms(m.updatedAt) ?? ms(m.createdAt);
}

function emptyBucket() {
  return {
    tasks: 0, done: 0, failed: 0, active: 0,
    reviews: 0, reviewChanges: 0, reviewApproved: 0,
    prsOpened: 0, prsMerged: 0, prsClosed: 0, prsUnknown: 0,
    retries: 0, escalations: 0, humanRejections: 0,
    durationSumMs: 0, durationCount: 0,
    costUsd: 0, tokens: 0,
  };
}

function finishBucket(b) {
  const terminal = b.done + b.failed;
  return {
    tasks: b.tasks,
    done: b.done,
    failed: b.failed,
    active: b.active,
    successRate: rate(b.done, terminal),
    reviews: b.reviews,
    reviewChanges: b.reviewChanges,
    reviewChangesRate: rate(b.reviewChanges, b.reviews),
    prsOpened: b.prsOpened,
    prsMerged: b.prsMerged,
    prsClosed: b.prsClosed,
    avgDurationMs: b.durationCount ? Math.round(b.durationSumMs / b.durationCount) : null,
    costUsd: round(b.costUsd, 4),
    tokens: Math.round(b.tokens),
    costPerTask: b.tasks ? round(b.costUsd / b.tasks, 4) : null,
    tokensPerTask: b.tasks ? Math.round(b.tokens / b.tasks) : null,
    retries: b.retries,
    escalations: b.escalations,
    humanRejections: b.humanRejections,
  };
}

function dayKey(t) {
  return new Date(t).toISOString().slice(0, 10);
}

// Attribute a reviewer verdict to the coder(s) it reviewed: explicit parent, else the coder
// whose PR the reviewer names, else every coder in the mission.
function reviewedCoders(m, reviewer) {
  const coders = (m.workers || []).filter((w) => workerBaseType(w) !== "review");
  if (reviewer.parentWorkerId) {
    const p = coders.find((w) => w.id === reviewer.parentWorkerId);
    if (p) return [p];
  }
  const text = String(reviewer.output || "") + " " + String(reviewer.prUrl || "");
  const byPr = coders.filter((w) => w.prUrl && w.prUrl !== m.prUrl && text.includes(w.prUrl));
  if (byPr.length) return byPr;
  const nums = [...text.matchAll(/(?:#|\/pull\/)(\d{1,7})\b/g)].map((x) => x[1]);
  const byNum = coders.filter((w) => w.prUrl && nums.some((n) => w.prUrl.endsWith("/pull/" + n)));
  if (byNum.length) return byNum;
  return coders;
}

export function collectPrUrls(missions) {
  const set = new Set();
  for (const m of missions || []) for (const u of missionPrs(m)) set.add(u);
  return [...set];
}

export function buildQualityMetrics({ missions = [], projects = null, projectList = [], pullStates = {}, range = "30d", projectId = null, now = Date.now() } = {}) {
  const r = normalizeRange(range);
  const days = RANGES[r];
  const since = days ? now - days * DAY : null;
  const agents = new Map();
  const projectRows = new Map();
  const totals = emptyBucket();
  const trend = new Map();
  const names = new Map((projectList || []).map((p) => [p.id, p.name]));

  const agentRow = (id, name) => {
    const key = id || ("name:" + (name || "unknown"));
    if (!agents.has(key)) agents.set(key, { agentId: id || null, name: name || id || "Unknown", roles: new Set(), b: emptyBucket(), reviewed: 0, reviewedChanges: 0, trend: new Map() });
    const row = agents.get(key);
    if (name && (!row.name || row.name === row.agentId)) row.name = name;
    return row;
  };
  const projectRow = (id) => {
    const key = id || "none";
    if (!projectRows.has(key)) projectRows.set(key, { projectId: id || null, name: id ? (names.get(id) || id) : "No project", b: emptyBucket() });
    return projectRows.get(key);
  };

  let missionsCounted = 0;
  for (const m of missions || []) {
    const at = missionEnd(m);
    if (at == null) continue;
    if (since != null && at < since) continue;
    const pids = missionProjectIds(m, projects);
    if (projectId && projectId !== "all") {
      if (projectId === "none" ? pids.length > 0 : !pids.includes(projectId)) continue;
    }
    missionsCounted += 1;
    const status = String(m.status || "");
    const done = DONE_MISSION.has(status);
    const failed = FAILED_MISSION.has(status);
    const decisions = Array.isArray(m.decisions) ? m.decisions : [];
    // A retry_worker decision bumps the worker iteration, so count each retry once.
    const retries = Math.max(
      decisions.filter((d) => d.action === "retry_worker").length,
      (m.workers || []).reduce((s, w) => s + Math.max(0, Number(w.iteration || 1) - 1), 0),
    ) + (m.workers || []).reduce((s, w) => s + Number(w.respawnCount || 0), 0);
    const escalations = decisions.filter((d) => d.action === "escalate_to_human").length || (m.escalation ? 1 : 0);
    const humanRejections = decisions.filter((d) => d.action === "human_rejected").length;
    const started = ms(m.startedAt) ?? ms(m.createdAt);
    const finished = ms(m.finishedAt);
    const duration = started != null && finished != null && finished >= started ? finished - started : null;
    const prs = missionPrs(m);
    const prStates = prs.map((u) => pullStates?.[u]?.state || "unknown");

    const targets = [totals, ...((pids.length ? pids : [null]).map((pid) => projectRow(pid).b))];
    for (const b of targets) {
      b.tasks += 1;
      if (done) b.done += 1; else if (failed) b.failed += 1; else b.active += 1;
      b.retries += retries;
      b.escalations += escalations;
      b.humanRejections += humanRejections;
      if (duration != null && (done || failed)) { b.durationSumMs += duration; b.durationCount += 1; }
      b.costUsd += Number(m.costUsd || 0);
      b.tokens += Number(m.tokens || 0);
      b.prsOpened += prs.length;
      b.prsMerged += prStates.filter((s) => s === "merged").length;
      b.prsClosed += prStates.filter((s) => s === "closed").length;
    }

    const dk = dayKey(at);
    const tb = trend.get(dk) || { t: dk, done: 0, failed: 0, tasks: 0, reviewChanges: 0, reviews: 0 };
    tb.tasks += 1;
    if (done) tb.done += 1; else if (failed) tb.failed += 1;
    trend.set(dk, tb);

    // Supervisor counts escalations it raised, nothing else (its work is the mission itself).

    for (const w of m.workers || []) {
      const a = agentRow(w.agentId, w.agentName);
      a.roles.add(w.role || "coder");
      const b = a.b;
      const ws = String(w.status || "");
      b.tasks += 1;
      if (DONE_WORKER.has(ws)) b.done += 1; else if (FAILED_WORKER.has(ws)) b.failed += 1; else b.active += 1;
      b.retries += Math.max(0, Number(w.iteration || 1) - 1) + Number(w.respawnCount || 0);
      const ws0 = ms(w.startedAt);
      const wf = ms(w.finishedAt);
      const wdur = ws0 != null && wf != null && wf >= ws0 ? wf - ws0 : (Number(w.durationMs) > 0 ? Number(w.durationMs) : null);
      if (wdur != null && (DONE_WORKER.has(ws) || FAILED_WORKER.has(ws))) { b.durationSumMs += wdur; b.durationCount += 1; }
      b.costUsd += Number(w.costUsd || 0);
      b.tokens += Number(w.tokens || 0);
      if (w.prUrl && workerBaseType(w) !== "review") {
        b.prsOpened += 1;
        const st = pullStates?.[w.prUrl]?.state;
        if (st === "merged") b.prsMerged += 1;
        if (st === "closed") b.prsClosed += 1;
      }
      const aTrend = a.trend.get(dk) || { t: dk, done: 0, failed: 0, tasks: 0 };
      aTrend.tasks += 1;
      if (DONE_WORKER.has(ws)) aTrend.done += 1; else if (FAILED_WORKER.has(ws)) aTrend.failed += 1;
      a.trend.set(dk, aTrend);

      if (workerBaseType(w) === "review" && DONE_WORKER.has(ws)) {
        const verdict = reviewerVerdict(w.output);
        if (!verdict) continue;
        b.reviews += 1;
        if (verdict === "changes_requested") b.reviewChanges += 1; else b.reviewApproved += 1;
        tb.reviews += 1;
        if (verdict === "changes_requested") tb.reviewChanges += 1;
        for (const t of targets) {
          t.reviews += 1;
          if (verdict === "changes_requested") t.reviewChanges += 1; else t.reviewApproved += 1;
        }
        for (const c of reviewedCoders(m, w)) {
          if (!c.agentId && !c.agentName) continue;
          const ca = agentRow(c.agentId, c.agentName);
          ca.reviewed += 1;
          if (verdict === "changes_requested") ca.reviewedChanges += 1;
        }
      }
    }
    if (m.supervisorAgentId) agentRow(m.supervisorAgentId, m.supervisorAgentName).b.escalations += escalations;
  }

  // Fill trend days for bounded ranges so the sparkline has a stable x axis.
  const trendOut = [];
  if (days) {
    for (let i = days - 1; i >= 0; i--) {
      const k = dayKey(now - i * DAY);
      trendOut.push(trend.get(k) || { t: k, done: 0, failed: 0, tasks: 0, reviewChanges: 0, reviews: 0 });
    }
  } else {
    trendOut.push(...[...trend.values()].sort((a, b) => a.t.localeCompare(b.t)));
  }

  const agentOut = [...agents.values()].map((a) => ({
    agentId: a.agentId,
    name: a.name,
    roles: [...a.roles].sort(),
    ...finishBucket(a.b),
    reviewed: a.reviewed,
    reviewedChanges: a.reviewedChanges,
    reviewedChangesRate: rate(a.reviewedChanges, a.reviewed),
    trend: [...a.trend.values()].sort((x, y) => x.t.localeCompare(y.t)).slice(-30).map((x) => [x.done, x.failed]),
  })).filter((a) => a.tasks > 0)
    .sort((x, y) => (y.successRate ?? -1) - (x.successRate ?? -1) || y.done - x.done || y.tasks - x.tasks);

  return {
    range: r,
    projectId: projectId || null,
    since: since != null ? new Date(since).toISOString() : null,
    generatedAt: new Date(now).toISOString(),
    missions: missionsCounted,
    totals: finishBucket(totals),
    agents: agentOut,
    projects: [...projectRows.values()].map((p) => ({ projectId: p.projectId, name: p.name, ...finishBucket(p.b) }))
      .sort((x, y) => y.tasks - x.tasks),
    trend: trendOut,
    github: Object.keys(pullStates || {}).length ? "cached" : "none",
  };
}

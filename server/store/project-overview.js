// Project health overview for one project.
// Environment status comes from checkHealth (and its cache). CI uses the gh CLI.
// Dokploy deploy status is optional and read only when DOKPLOY_API_URL and
// DOKPLOY_API_TOKEN are already set. Failures in gh or Dokploy degrade that
// section. Tokens, external ids, response bodies and gh stderr stay here.
import { execFile } from "node:child_process";
import { buildAgentEnv } from "./agent-env.js";

const DAY_MS = 86_400_000;
const DEFAULT_TTL_MS = 30_000;
const GH_TIMEOUT_MS = 12_000;
const DOKPLOY_TIMEOUT_MS = 4_000;
const DOKPLOY_BODY_MAX = 256 * 1024;
const SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const EXTERNAL_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const TOKEN_RE = /^[a-z][a-z0-9_-]{0,40}$/;
const FAIL_CONCLUSIONS = new Set(["failure", "error", "timed_out", "cancelled", "canceled", "action_required", "startup_failure"]);
const BLOCKED_DOKPLOY_HOSTS = new Set(["169.254.169.254", "metadata.google.internal", "metadata.goog"]);

const overviewCache = new Map();

const unavailableCi = () => ({ availability: "unavailable", baseBranch: null, baseRun: null, openPrs: [] });
const unavailableDeploy = () => ({ status: "unavailable", at: null });
const notConfiguredDeploy = () => ({ status: "not_configured", at: null });

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function clearProjectOverviewCache(id) {
  if (id == null) { overviewCache.clear(); analyticsCache.clear(); }
  else { overviewCache.delete(String(id)); analyticsCache.delete(String(id)); }
  analyticsGeneration += 1;
}

function cleanText(value, max = 200) {
  const s = String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return s || null;
}

function safeToken(value) {
  const s = String(value ?? "").trim().toLowerCase();
  if (!TOKEN_RE.test(s)) return null;
  return s;
}

function isoOrNull(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const t = Date.parse(value);
  if (!Number.isFinite(t)) return null;
  return new Date(t).toISOString();
}

function roundUsd(n) {
  const x = Math.round((Number(n) || 0) * 10000) / 10000;
  return Object.is(x, -0) ? 0 : x;
}

export function githubBranchName(baseBranch) {
  let s = String(baseBranch || "").trim();
  if (s.startsWith("origin/")) s = s.slice("origin/".length);
  if (!s || s.includes("..") || s.startsWith("/") || s.endsWith("/") || s.includes("//")) return null;
  if (!/^[A-Za-z0-9._/-]{1,120}$/.test(s)) return null;
  return s;
}

function defaultRepo(project) {
  const repos = Array.isArray(project?.repos) ? project.repos : [];
  const usable = repos.filter((r) => r && SLUG_RE.test(String(r.slug || "").trim()));
  return usable.find((r) => r.isDefault) || usable[0] || null;
}

function cleanGithubUrl(raw) {
  try {
    const u = new URL(String(raw || ""));
    if (u.protocol !== "https:" || u.hostname !== "github.com") return null;
    if (u.username || u.password) return null;
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

function belongsToProject(mission, projectId) {
  const ids = Array.isArray(mission?.projectIds) ? mission.projectIds : [];
  return ids.some((id) => String(id) === String(projectId));
}

function missionStampMs(mission) {
  const raw = mission?.finishedAt || mission?.updatedAt || mission?.createdAt || null;
  const t = Date.parse(raw || "");
  return Number.isFinite(t) ? t : null;
}

function inWindow(atMs, since, nowMs) {
  return Number.isFinite(atMs) && atMs >= since && atMs <= nowMs + 5000;
}

// totalCostUsd on a cycle is the running total. Summing those rows counts the
// same spend again. Deltas are the spend; costUsd covers only what the cycles
// do not already include.
function cycleDeltas(metrics) {
  const ordered = (Array.isArray(metrics) ? metrics : []).filter((row) => row && typeof row === "object");
  ordered.sort((a, b) => {
    const ta = Date.parse(a.at || "") || 0;
    const tb = Date.parse(b.at || "") || 0;
    if (ta !== tb) return ta - tb;
    return (Number(a.cycle) || 0) - (Number(b.cycle) || 0);
  });
  let prev = 0;
  let sawTotal = false;
  const rows = [];
  for (const row of ordered) {
    const at = Date.parse(row.at || "");
    const total = Number(row.totalCostUsd);
    let delta = 0;
    if (Number.isFinite(total)) {
      delta = Math.max(0, total - prev);
      prev = Math.max(prev, total);
      sawTotal = true;
    } else if (!sawTotal && Number.isFinite(Number(row.cycleCostUsd))) {
      delta = Math.max(0, Number(row.cycleCostUsd));
      prev += delta;
    }
    rows.push({ at, delta });
  }
  return { rows, cumulative: prev };
}

function spendInWindow(mission, since, nowMs) {
  const metrics = Array.isArray(mission?.cycleMetrics) ? mission.cycleMetrics : [];
  if (metrics.length) {
    const { rows, cumulative } = cycleDeltas(metrics);
    let sum = 0;
    for (const row of rows) if (inWindow(row.at, since, nowMs)) sum += row.delta;
    const cost = Number(mission.costUsd);
    if (Number.isFinite(cost) && cost > cumulative && inWindow(missionStampMs(mission), since, nowMs)) {
      sum += cost - cumulative;
    }
    return sum;
  }
  const cost = Number(mission?.costUsd);
  if (!Number.isFinite(cost) || cost <= 0) return 0;
  return inWindow(missionStampMs(mission), since, nowMs) ? cost : 0;
}

function summarizeMissions(missions, projectId, nowMs) {
  let done = 0;
  let failed = 0;
  let stopped = 0;
  let spend7 = 0;
  let spend30 = 0;
  const since7 = nowMs - 7 * DAY_MS;
  const since30 = nowMs - 30 * DAY_MS;
  const list = Array.isArray(missions) ? missions : [];
  for (const mission of list) {
    if (!belongsToProject(mission, projectId)) continue;
    const status = String(mission?.status || "");
    if (status === "done") done += 1;
    else if (status === "failed") failed += 1;
    else if (status === "stopped") stopped += 1;
    spend7 += spendInWindow(mission, since7, nowMs);
    spend30 += spendInWindow(mission, since30, nowMs);
  }
  const den = done + failed + stopped;
  return {
    successRate: den === 0 ? null : done / den,
    done,
    failed,
    stopped,
    spend7dUsd: roundUsd(spend7),
    spend30dUsd: roundUsd(spend30),
  };
}

export function rollupPrCi(rollup) {
  const list = (Array.isArray(rollup) ? rollup : []).filter((c) => String(c?.context || c?.name || "").trim().toLowerCase() !== "swarm / review");
  if (!list.length) return { status: null, conclusion: null };
  let pending = null;
  for (const check of list) {
    if (!check || typeof check !== "object") continue;
    const status = safeToken(check.status);
    const conclusion = safeToken(check.conclusion || check.state);
    if (conclusion && FAIL_CONCLUSIONS.has(conclusion)) {
      return { status: "completed", conclusion: conclusion === "canceled" ? "cancelled" : conclusion };
    }
    if (status && status !== "completed") pending = pending || status;
  }
  if (pending) return { status: pending, conclusion: null };
  return { status: "completed", conclusion: "success" };
}

function mapRun(run) {
  if (!run || typeof run !== "object") return null;
  return {
    name: cleanText(run.name || run.displayTitle),
    status: safeToken(run.status),
    conclusion: run.conclusion == null || run.conclusion === "" ? null : safeToken(run.conclusion),
    url: cleanGithubUrl(run.url),
    updatedAt: isoOrNull(run.updatedAt),
  };
}

function mapPr(pr) {
  if (!pr || typeof pr !== "object") return null;
  const number = Number(pr.number);
  if (!Number.isInteger(number) || number <= 0 || number > 1_000_000_000) return null;
  const ci = rollupPrCi(pr.statusCheckRollup);
  return {
    number,
    title: cleanText(pr.title) || "",
    url: cleanGithubUrl(pr.url),
    status: ci.status,
    conclusion: ci.conclusion,
  };
}

function parseJsonArray(text) {
  let value;
  try { value = JSON.parse(String(text || "[]")); }
  catch { throw new Error("gh_failed"); }
  if (!Array.isArray(value)) throw new Error("gh_failed");
  return value;
}

function defaultExecGh(args) {
  return new Promise((resolve, reject) => {
    execFile("gh", args, {
      timeout: GH_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...buildAgentEnv({ baseEnv: process.env }),
        GIT_TERMINAL_PROMPT: "0",
        GH_PROMPT_DISABLED: "1",
      },
    }, (err, stdout) => {
      if (err) {
        const failure = new Error("gh_failed");
        failure.code = err.code || "GH_FAILED";
        reject(failure);
        return;
      }
      resolve(String(stdout || ""));
    });
  });
}

async function loadCi(project, execGh) {
  const repo = defaultRepo(project);
  if (!repo) return unavailableCi();
  const branch = githubBranchName(repo.baseBranch);
  const runArgs = ["run", "list", "--repo", repo.slug, "--limit", "1", "--json", "name,status,conclusion,url,updatedAt"];
  if (branch) runArgs.splice(4, 0, "--branch", branch);
  const prArgs = ["pr", "list", "--repo", repo.slug, "--state", "open", "--limit", "20", "--json", "number,title,url,statusCheckRollup"];
  try {
    const [runsText, prsText] = await Promise.all([
      branch ? execGh(runArgs) : Promise.resolve("[]"),
      execGh(prArgs),
    ]);
    const runs = parseJsonArray(runsText);
    const prs = parseJsonArray(prsText);
    const baseRun = runs.length ? mapRun(runs[0]) : null;
    return {
      availability: "ok",
      baseBranch: branch,
      baseRun,
      openPrs: prs.slice(0, 20).map(mapPr).filter(Boolean),
    };
  } catch {
    return unavailableCi();
  }
}

function cleanDokployBase(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  let url;
  try { url = new URL(s); }
  catch { return ""; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "";
  if (url.username || url.password || url.search || url.hash) return "";
  const host = url.hostname.toLowerCase();
  if (BLOCKED_DOKPLOY_HOSTS.has(host)) return "";
  const path = url.pathname.replace(/\/+$/, "");
  return url.origin + path;
}

function deploymentRows(body) {
  if (Array.isArray(body)) {
    const wrapped = body[0]?.result?.data?.json;
    if (Array.isArray(wrapped)) return wrapped;
    return body;
  }
  if (!body || typeof body !== "object") return null;
  if (Array.isArray(body.deployments)) return body.deployments;
  if (Array.isArray(body.result?.data?.json)) return body.result.data.json;
  if (Array.isArray(body.json)) return body.json;
  return null;
}

function deploymentStatus(body) {
  const rows = deploymentRows(body);
  if (!rows) return unavailableDeploy();
  let best = null;
  let bestT = -Infinity;
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row) || row.result) continue;
    const atRaw = row.completedAt || row.finishedAt || row.updatedAt || row.createdAt || null;
    const t = Date.parse(atRaw || "");
    const stamp = Number.isFinite(t) ? t : -Infinity;
    if (!best || stamp >= bestT) {
      best = row;
      bestT = stamp;
    }
  }
  if (!best) return unavailableDeploy();
  const status = safeToken(best.status);
  if (!status) return unavailableDeploy();
  const atRaw = best.completedAt || best.finishedAt || best.updatedAt || best.createdAt || null;
  return { status, at: isoOrNull(atRaw) };
}

export async function readDokployDeployment(externalId, { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = DOKPLOY_TIMEOUT_MS, includeHistory = false } = {}) {
  const id = String(externalId || "").trim();
  if (!EXTERNAL_ID_RE.test(id)) return unavailableDeploy();
  const base = cleanDokployBase(env?.DOKPLOY_API_URL || env?.DOKPLOY_URL || "");
  const token = String(env?.DOKPLOY_API_TOKEN || "").trim();
  if (!base || !token || typeof fetchImpl !== "function") return unavailableDeploy();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = base + "/api/deployment.all?applicationId=" + encodeURIComponent(id);
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json", "x-api-key": token },
      redirect: "error",
      signal: controller.signal,
    });
    if (!res || !res.ok || typeof res.text !== "function") return unavailableDeploy();
    const text = await res.text();
    if (typeof text !== "string" || text.length > DOKPLOY_BODY_MAX) return unavailableDeploy();
    let body;
    try { body = JSON.parse(text); }
    catch { return unavailableDeploy(); }
      const result = deploymentStatus(body);
      if (!includeHistory) return result;
      const rows = deploymentRows(body);
      if (!rows) return result;
      return {
        ...result,
        history: rows.slice(0, 1000).map((row) => ({
          status: safeToken(row?.status),
          at: isoOrNull(row?.createdAt || row?.completedAt || row?.finishedAt || row?.updatedAt),
        })).filter((row) => row.status && row.at),
      };
  } catch {
    return unavailableDeploy();
  } finally {
    clearTimeout(timer);
  }
}

function isDokploy(provider) {
  return String(provider || "").trim().toLowerCase() === "dokploy";
}

async function deployFor(env, readDeploy) {
  const externalId = String(env?.externalId || "").trim();
  if (!isDokploy(env?.provider) || !externalId) return notConfiguredDeploy();
  try {
    const row = await readDeploy(externalId);
    const status = safeToken(row?.status);
    if (!status || status === "not_configured") return unavailableDeploy();
    return { status, at: isoOrNull(row?.at) };
  } catch {
    return unavailableDeploy();
  }
}

function healthRow(health, envId) {
  const list = Array.isArray(health?.environments) ? health.environments : [];
  return list.find((row) => String(row?.envId || row?.id || "") === String(envId)) || null;
}

function healthView(row) {
  if (!row) return { status: null, latencyMs: null, checkedAt: null };
  const latency = row.latencyMs;
  return {
    status: typeof row.status === "string" ? row.status : null,
    latencyMs: typeof latency === "number" && Number.isFinite(latency) ? latency : null,
    checkedAt: isoOrNull(row.checkedAt),
  };
}

async function loadEnvironments(project, health, readDeploy) {
  const envs = Array.isArray(project?.environments) ? project.environments : [];
  return Promise.all(envs.map(async (env) => ({
    id: String(env?.id || ""),
    name: cleanText(env?.name, 80) || "Environment",
    health: healthView(healthRow(health, env?.id)),
    deploy: await deployFor(env, readDeploy),
  })));
}

function missionList(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.missions)) return value.missions;
  return [];
}

async function buildUncached(project, deps, nowMs) {
  const execGh = deps.execGh || defaultExecGh;
  const readDeploy = deps.readDeploy || ((externalId) => readDokployDeployment(externalId, {
    env: deps.env || process.env,
    fetchImpl: deps.fetchImpl,
  }));
  const [health, missions, ci] = await Promise.all([
    deps.checkHealth(project.id),
    Promise.resolve().then(() => (deps.listMissions ? deps.listMissions() : [])),
    loadCi(project, execGh),
  ]);
  const environments = await loadEnvironments(project, health, readDeploy);
  return {
    environments,
    ci,
    missions: summarizeMissions(missionList(missions), project.id, nowMs),
  };
}

export async function getProjectOverview(id, deps = {}) {
  if (typeof deps.getProject !== "function" || typeof deps.checkHealth !== "function") {
    const error = new Error("project not found");
    error.status = 404;
    throw error;
  }
  const project = deps.getProject(id);
  if (!project || typeof project !== "object" || !project.id) {
    const error = new Error("project not found");
    error.status = 404;
    throw error;
  }
  const nowFn = typeof deps.now === "function" ? deps.now : () => Date.now();
  const ttl = Number.isFinite(Number(deps.ttlMs)) ? Number(deps.ttlMs) : DEFAULT_TTL_MS;
  const nowMs = nowFn();
  const hit = overviewCache.get(String(project.id));
  if (!deps.force && hit && nowMs - hit.at < ttl) return clone(hit.value);
  const value = await buildUncached(project, deps, nowMs);
  overviewCache.set(String(project.id), { at: nowMs, value });
  return clone(value);
}


// --- Project analytics -------------------------------------------------------
const analyticsCache = new Map();
const analyticsPending = new Map();
const PR_LIMIT = 500;
const RUN_LIMIT = 1000;
const kyivDayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Kiev", year: "numeric", month: "2-digit", day: "2-digit",
});

function analyticsDay(ms) {
  const p = Object.fromEntries(kyivDayFormat.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return p.year + "-" + p.month + "-" + p.day;
}

function numberOrZero(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

async function buildAnalytics(project, deps, nowMs) {
  const execGh = deps.execGh || defaultExecGh;
  const today = analyticsDay(nowMs);
  const todayDate = new Date(today + "T00:00:00Z");
  const weekday = (todayDate.getUTCDay() + 6) % 7;
  // One extra day covers the difference between UTC and Kyiv search dates.
  const since = new Date(todayDate.getTime() - (weekday + 50) * DAY_MS).toISOString().slice(0, 10);
  const first = defaultRepo(project);
  const repos = [...new Set([first, ...(Array.isArray(project.repos) ? project.repos : [])]
    .filter((r) => r && SLUG_RE.test(String(r.slug || "").trim()))
    .map((r) => String(r.slug).trim()))];
  const selected = repos.slice(0, 5);

  const missionsPromise = Promise.resolve().then(() => (deps.listMissions ? deps.listMissions() : []));
  const repoPromise = Promise.all(selected.map(async (slug) => {
    const [pr, ci] = await Promise.all([
      Promise.resolve().then(() => execGh(["pr", "list", "--repo", slug, "--state", "all", "--search", "created:>=" + since, "--limit", String(PR_LIMIT), "--json", "number,state,createdAt,mergedAt,closedAt"]))
        .then(parseJsonArray).then((rows) => ({ ok: true, rows })).catch(() => ({ ok: false, rows: [] })),
      Promise.resolve().then(() => execGh(["run", "list", "--repo", slug, "--created", ">=" + since, "--limit", String(RUN_LIMIT), "--json", "status,conclusion,createdAt,startedAt,updatedAt"]))
        .then(parseJsonArray).then((rows) => ({ ok: true, rows })).catch(() => ({ ok: false, rows: [] })),
    ]);
    return { pr, ci };
  }));
  const readDeploy = deps.readDeployHistory || ((externalId) => readDokployDeployment(externalId, {
    env: deps.env || process.env,
    fetchImpl: deps.fetchImpl,
    includeHistory: true,
  }));
  const deployPromise = Promise.all((Array.isArray(project.environments) ? project.environments : [])
    .filter((env) => isDokploy(env?.provider) && String(env?.externalId || "").trim())
    .map(async (env) => {
      try {
        const result = await readDeploy(String(env.externalId).trim());
        if (!result || !Array.isArray(result.history)) return { ok: false, rows: [] };
        return {
          ok: true,
          rows: result.history.map((h) => ({ at: isoOrNull(h?.at), status: safeToken(h?.status) })).filter((h) => h.at && h.status),
        };
      } catch {
        return { ok: false, rows: [] };
      }
    }));

  const [rawMissions, repoData, deploys] = await Promise.all([missionsPromise, repoPromise, deployPromise]);
  const cutoff = Date.parse(since + "T00:00:00Z");
  const missions = [];
  for (const m of missionList(rawMissions)) {
    if (!m || !belongsToProject(m, project.id)) continue;
    const at = isoOrNull(m.createdAt || m.startedAt);
    if (!at || Date.parse(at) < cutoff) continue;
    const start = Date.parse(m.startedAt || "");
    const end = Date.parse(m.finishedAt || "");
    missions.push({
      at,
      type: m.reviewOnly === true || /^PR review\b/i.test(String(m.title || "")) ? "review" : "code",
      status: safeToken(m.status) || "unknown",
      tokens: numberOrZero(m.tokens),
      durationSec: Number.isFinite(start) && Number.isFinite(end) && end >= start ? Math.round((end - start) / 1000) : null,
    });
  }

  function collect(kind, limit, map) {
    if (!selected.length) return { availability: "no_repo", items: [], truncated: false };
    const groups = repoData.map((r) => r[kind]);
    const succeeded = groups.filter((g) => g.ok).length;
    return {
      availability: succeeded === groups.length ? "ok" : succeeded ? "partial" : "unavailable",
      items: groups.flatMap((g) => g.rows.map(map).filter((x) => x && x.at)),
      truncated: repos.length > selected.length || groups.some((g) => g.rows.length >= limit),
    };
  }
  const pulls = collect("pr", PR_LIMIT, (p) => ({
    at: isoOrNull(p?.createdAt),
    state: ["OPEN", "MERGED", "CLOSED"].includes(String(p?.state || "").toUpperCase()) ? String(p.state).toLowerCase() : "unknown",
    mergedAt: isoOrNull(p?.mergedAt),
    closedAt: isoOrNull(p?.closedAt),
  }));
  const runs = collect("ci", RUN_LIMIT, (r) => {
    const start = Date.parse(r?.startedAt || "");
    const end = Date.parse(r?.updatedAt || "");
    const completed = safeToken(r?.status) === "completed";
    return {
      at: isoOrNull(r?.createdAt),
      status: safeToken(r?.status) || "unknown",
      conclusion: safeToken(r?.conclusion),
      durationSec: completed && Number.isFinite(start) && Number.isFinite(end) && end >= start ? Math.round((end - start) / 1000) : null,
    };
  });
  const deployOk = deploys.filter((d) => d.ok).length;
  return {
    generatedAt: new Date(nowMs).toISOString(),
    timezone: "Europe/Kiev",
    missions,
    pulls,
    runs,
    deploys: {
      availability: !deploys.length ? "not_configured" : deployOk === deploys.length ? "ok" : deployOk ? "partial" : "unavailable",
      items: deploys.flatMap((d) => d.rows).filter((d) => Date.parse(d.at) >= cutoff),
    },
  };
}

let analyticsGeneration = 0;
export async function getProjectAnalytics(id, deps = {}) {
  const project = typeof deps.getProject === "function" ? deps.getProject(id) : null;
  if (!project || typeof project !== "object" || !project.id) {
    const error = new Error("project not found");
    error.status = 404;
    throw error;
  }
  const key = String(project.id);
  const nowMs = typeof deps.now === "function" ? deps.now() : Date.now();
  const signature = JSON.stringify([project.repos || [], (project.environments || []).map((e) => [e?.provider, e?.externalId])]);
  const hit = analyticsCache.get(key);
  if (!deps.force && hit && hit.signature === signature && nowMs - hit.at < DEFAULT_TTL_MS) return clone(hit.value);
  const pendingKey = key + ":" + signature + ":" + analyticsGeneration;
  if (analyticsPending.has(pendingKey)) return clone(await analyticsPending.get(pendingKey));
  const generation = analyticsGeneration;
  const promise = buildAnalytics(project, deps, nowMs).then((value) => {
    if (generation === analyticsGeneration) {
      if (analyticsCache.size >= 100) analyticsCache.delete(analyticsCache.keys().next().value);
      analyticsCache.set(key, { at: nowMs, signature, value });
    }
    return value;
  }).finally(() => analyticsPending.delete(pendingKey));
  analyticsPending.set(pendingKey, promise);
  return clone(await promise);
}

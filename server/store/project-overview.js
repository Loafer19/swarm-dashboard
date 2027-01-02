// Project health overview for one project.
// Environment status comes from checkHealth (and its cache). CI uses the gh CLI.
// Dokploy deploy status is optional and read only when DOKPLOY_API_URL and
// DOKPLOY_API_TOKEN are already set. Failures in gh or Dokploy degrade that
// section. Tokens, external ids, response bodies and gh stderr stay here.
import { execFile } from "node:child_process";
import { buildAgentEnv } from "./agent-env.js";
import { readJson, writeJson } from "./data-dir.js";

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
  // Load persisted analytics before clearing, otherwise persistAnalyticsCache
  // would reload the entries this call just removed.
  loadAnalyticsCache();
  if (id == null) { overviewCache.clear(); analyticsCache.clear(); }
  else { overviewCache.delete(String(id)); analyticsCache.delete(String(id)); }
  analyticsGeneration += 1;
  overviewGeneration += 1;
  persistAnalyticsCache();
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

const overviewPending = new Map();
let overviewGeneration = 0;

function overviewSignature(project) {
  return JSON.stringify([project.repos || [], (project.environments || []).map((e) => [e?.provider, e?.externalId, e?.healthzUrl, e?.url])]);
}

function refreshOverview(project, deps, nowMs, key, signature) {
  const pendingKey = key + ":" + signature + ":" + overviewGeneration;
  if (overviewPending.has(pendingKey)) return overviewPending.get(pendingKey);
  const generation = overviewGeneration;
  const promise = buildUncached(project, deps, nowMs).then((value) => {
    if (generation === overviewGeneration) {
      overviewCache.set(key, { at: nowMs, signature, value });
    }
    return value;
  }).finally(() => overviewPending.delete(pendingKey));
  overviewPending.set(pendingKey, promise);
  return promise;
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
  const key = String(project.id);
  const signature = overviewSignature(project);
  const hit = overviewCache.get(key);
  const usable = hit && (hit.signature == null || hit.signature === signature);
  if (!deps.force && usable && nowMs - hit.at < ttl) return clone(hit.value);
  if (!deps.force && usable) {
    // Stale: answer now and refresh once in the background.
    refreshOverview(project, deps, nowMs, key, signature).catch(() => {});
    return { ...clone(hit.value), stale: true, refreshing: true };
  }
  if (deps.force && usable) {
    try {
      return clone(await refreshOverview(project, { ...deps, force: true }, nowMs, key, signature));
    } catch (error) {
      return { ...clone(hit.value), stale: true, refreshing: false };
    }
  }
  return clone(await refreshOverview(project, deps, nowMs, key, signature));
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

const GH_STORE = "project-github-cache.json";
const ANALYTICS_STORE = "project-analytics-cache.json";
const RECENT_OVERLAP_MS = 2 * DAY_MS;
let githubStore = null;
let analyticsLoaded = false;

function loadGithubStore() {
  if (githubStore) return githubStore;
  try {
    const raw = readJson(GH_STORE, null);
    githubStore = raw && typeof raw === "object" && raw.repos && typeof raw.repos === "object" ? raw : { repos: {} };
  } catch {
    githubStore = { repos: {} };
  }
  return githubStore;
}

function saveGithubStore() {
  try { writeJson(GH_STORE, loadGithubStore()); } catch { /* cache only */ }
}

function loadAnalyticsCache() {
  if (analyticsLoaded) return;
  analyticsLoaded = true;
  try {
    const raw = readJson(ANALYTICS_STORE, null);
    const projects = raw && typeof raw === "object" ? raw.projects : null;
    if (!projects || typeof projects !== "object") return;
    for (const [key, hit] of Object.entries(projects)) {
      if (!hit || typeof hit !== "object" || !hit.value || typeof hit.signature !== "string") continue;
      if (!analyticsCache.has(key)) analyticsCache.set(key, { at: Number(hit.at) || 0, signature: hit.signature, value: hit.value });
    }
  } catch { /* start cold */ }
}

function persistAnalyticsCache() {
  loadAnalyticsCache();
  try {
    const projects = {};
    for (const [key, hit] of analyticsCache) projects[key] = { at: hit.at, signature: hit.signature, value: hit.value };
    writeJson(ANALYTICS_STORE, { projects });
  } catch { /* cache only */ }
}

function isReviewMission(m) {
  return m?.reviewOnly === true || /^PR review\b/i.test(String(m?.title || ""));
}

const PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/i;

// Branches and pull requests created by this project's code missions.
// PR review missions only look at pull requests, so they do not make a PR Swarm's.
function swarmSources(missions, projectId, slug) {
  const branches = new Set();
  const prNumbers = new Set();
  for (const m of missionList(missions)) {
    if (!m || !belongsToProject(m, projectId) || isReviewMission(m)) continue;
    const urls = [m.prUrl, m.integration?.prUrl, ...(Array.isArray(m.workers) ? m.workers.map((w) => w?.prUrl) : [])];
    for (const url of urls) {
      const match = PR_URL_RE.exec(String(url || "").trim());
      if (match && match[1].toLowerCase() === slug.toLowerCase()) prNumbers.add(Number(match[2]));
    }
    for (const w of Array.isArray(m.workers) ? m.workers : []) {
      const b = String(w?.branch || "").trim();
      const name = githubBranchName(b);
      if (name) branches.add(name);
    }
    const ib = String(m.integration?.branch || "").trim();
    const integrationName = githubBranchName(ib);
    if (integrationName) branches.add(integrationName);
  }
  return { branches, prNumbers };
}

function normalizeRun(run) {
  if (!run || typeof run !== "object") return null;
  const id = Number(run.id ?? run.databaseId);
  const createdAt = isoOrNull(run.createdAt || run.created_at);
  if (!createdAt) return null;
  return {
    id: Number.isFinite(id) ? id : null,
    status: safeToken(run.status),
    conclusion: safeToken(run.conclusion),
    createdAt,
    startedAt: isoOrNull(run.startedAt || run.run_started_at),
    updatedAt: isoOrNull(run.updatedAt || run.updated_at),
    headBranch: typeof (run.headBranch ?? run.head_branch) === "string" ? String(run.headBranch ?? run.head_branch) : null,
    event: safeToken(run.event),
  };
}

function normalizePull(p) {
  if (!p || typeof p !== "object") return null;
  const number = Number(p.number);
  if (!Number.isInteger(number) || number <= 0) return null;
  return {
    number,
    state: ["OPEN", "MERGED", "CLOSED"].includes(String(p.state || "").toUpperCase()) ? String(p.state).toLowerCase() : "unknown",
    createdAt: isoOrNull(p.createdAt || p.created_at),
    mergedAt: isoOrNull(p.mergedAt || p.merged_at),
    closedAt: isoOrNull(p.closedAt || p.closed_at),
    headRefName: typeof (p.headRefName ?? p.head?.ref) === "string" ? String(p.headRefName ?? p.head.ref) : null,
  };
}

function parseRunsPage(text) {
  const value = JSON.parse(String(text || "{}"));
  if (Array.isArray(value)) return { total: value.length, rows: value };
  if (value && Array.isArray(value.workflow_runs)) return { total: Number(value.total_count) || value.workflow_runs.length, rows: value.workflow_runs };
  throw new Error("gh_failed");
}

function runKey(run) {
  return run.id != null ? "id:" + run.id : "t:" + run.createdAt + ":" + (run.headBranch || "");
}

async function fetchRunsFull(execGh, slug, since) {
  const base = "repos/" + slug + "/actions/runs?per_page=100&created=" + encodeURIComponent(">=" + since) + "&exclude_pull_requests=true";
  try {
    const first = parseRunsPage(await execGh(["api", base + "&page=1"]));
    const pages = Math.min(Math.ceil(Math.min(first.total, RUN_LIMIT) / 100), Math.ceil(RUN_LIMIT / 100));
    const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) =>
      execGh(["api", base + "&page=" + (i + 2)]).then(parseRunsPage)));
    const rows = [first, ...rest].flatMap((page) => page.rows).map(normalizeRun).filter(Boolean);
    return { rows: rows.slice(0, RUN_LIMIT), truncated: first.total > RUN_LIMIT };
  } catch {
    const rows = parseJsonArray(await execGh(["run", "list", "--repo", slug, "--created", ">=" + since, "--limit", String(RUN_LIMIT), "--json", "databaseId,status,conclusion,createdAt,startedAt,updatedAt,headBranch,event"]))
      .map(normalizeRun).filter(Boolean);
    return { rows, truncated: rows.length >= RUN_LIMIT };
  }
}

async function fetchRunsSince(execGh, slug, since) {
  const rows = parseJsonArray(await execGh(["run", "list", "--repo", slug, "--created", ">=" + since, "--limit", String(RUN_LIMIT), "--json", "databaseId,status,conclusion,createdAt,startedAt,updatedAt,headBranch,event"]))
    .map(normalizeRun).filter(Boolean);
  return rows;
}

async function fetchRunById(execGh, slug, id) {
  const value = JSON.parse(String(await execGh(["api", "repos/" + slug + "/actions/runs/" + id]) || "null"));
  return normalizeRun(value);
}

async function fetchPulls(execGh, slug, search) {
  const rows = parseJsonArray(await execGh(["pr", "list", "--repo", slug, "--state", "all", "--search", search, "--limit", String(PR_LIMIT), "--json", "number,state,createdAt,mergedAt,closedAt,headRefName"]))
    .map(normalizePull).filter(Boolean);
  return rows;
}

// Incremental GitHub history per repository. The first load fetches the whole
// window (CI pages in parallel); later loads fetch only recent runs and pull
// requests, re-check unfinished runs, and merge by id.
async function syncRepo(execGh, slug, since, nowMs, force) {
  const store = loadGithubStore();
  const prev = store.repos[slug] && typeof store.repos[slug] === "object" ? store.repos[slug] : null;
  const cutoff = Date.parse(since + "T00:00:00Z");
  const schemaOk = Boolean(prev) && prev.schema === 2;
  // Older cache entries stored one shared since. Trust it only when that
  // section actually finished a sync, so a failed full fetch is retried.
  const legacyRunsSince = schemaOk && prev.runsSince == null && prev.runsSyncedAt != null ? prev.since : null;
  const legacyPullsSince = schemaOk && prev.pullsSince == null && prev.pullsSyncedAt != null ? prev.since : null;
  const runsSinceCovered = prev && (prev.runsSince || legacyRunsSince);
  const pullsSinceCovered = prev && (prev.pullsSince || legacyPullsSince);
  const fullRuns = force || !prev || !Array.isArray(prev.runs) || !schemaOk || !runsSinceCovered || runsSinceCovered > since;
  const fullPulls = force || !prev || !Array.isArray(prev.pulls) || !schemaOk || !pullsSinceCovered || pullsSinceCovered > since;
  const result = { pr: { ok: true, rows: [] }, ci: { ok: true, rows: [], truncated: false } };
  let runs = Array.isArray(prev?.runs) ? prev.runs : [];
  let pulls = Array.isArray(prev?.pulls) ? prev.pulls : [];
  let runsOk = true;
  let pullsOk = true;
  let truncated = Boolean(prev?.truncated);
  const next = { ...(prev || {}) };

  const runsSinceDate = new Date(Math.max(cutoff, (Number(prev && prev.runsSyncedAt) || nowMs) - RECENT_OVERLAP_MS)).toISOString().slice(0, 10);
  const pullsSinceDate = new Date(Math.max(cutoff, (Number(prev && prev.pullsSyncedAt) || nowMs) - RECENT_OVERLAP_MS)).toISOString().slice(0, 10);
  const [ci, pr] = await Promise.all([
    (fullRuns
      ? fetchRunsFull(execGh, slug, since)
      : fetchRunsSince(execGh, slug, runsSinceDate).then((rows) => ({ rows, truncated: Boolean(prev && prev.truncated) }))
    ).then((v) => ({ ok: true, v })).catch(() => ({ ok: false })),
    (fullPulls
      ? fetchPulls(execGh, slug, "created:>=" + since)
      : fetchPulls(execGh, slug, "updated:>=" + pullsSinceDate)
    ).then((v) => ({ ok: true, v })).catch(() => ({ ok: false })),
  ]);
  if (ci.ok && fullRuns) {
    runs = ci.v.rows;
    truncated = ci.v.truncated;
    next.runsSyncedAt = nowMs;
    next.runsSince = since;
    next.schema = 2;
  } else if (ci.ok) {
    const merged = new Map(runs.map((r) => [runKey(r), r]));
    for (const r of ci.v.rows) merged.set(runKey(r), r);
    const unfinished = [...merged.values()].filter((r) => r.id != null && r.status !== "completed" && !ci.v.rows.some((n) => n.id === r.id)).slice(0, 20);
    const refreshed = await Promise.all(unfinished.map((r) => fetchRunById(execGh, slug, r.id).catch(() => null)));
    for (const r of refreshed) if (r) merged.set(runKey(r), r);
    runs = [...merged.values()];
    next.runsSyncedAt = nowMs;
  } else {
    // Keep previously loaded runs, but do not mark the window as fully synced.
    runsOk = runs.length > 0;
    if (runs.length) result.ci.stale = true;
  }
  if (pr.ok && fullPulls) {
    pulls = pr.v;
    next.pullsSyncedAt = nowMs;
    next.pullsSince = since;
  } else if (pr.ok) {
    const merged = new Map(pulls.map((p) => [p.number, p]));
    for (const p of pr.v) merged.set(p.number, p);
    pulls = [...merged.values()];
    next.pullsSyncedAt = nowMs;
  } else {
    pullsOk = pulls.length > 0;
    if (pulls.length) result.pr.stale = true;
  }

  runs = runs.filter((r) => r && Date.parse(r.createdAt) >= cutoff);
  pulls = pulls.filter((p) => p && p.createdAt && Date.parse(p.createdAt) >= cutoff);
  next.runs = runs;
  next.pulls = pulls;
  next.truncated = truncated;
  store.repos[slug] = next;
  saveGithubStore();
  result.ci = { ...result.ci, ok: runsOk, rows: runs, truncated };
  result.pr = { ...result.pr, ok: pullsOk, rows: pulls };
  return result;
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
  const repoPromise = Promise.all(selected.map((slug) => syncRepo(execGh, slug, since, nowMs, Boolean(deps.force))));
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
      type: isReviewMission(m) ? "review" : "code",
      status: safeToken(m.status) || "unknown",
      tokens: numberOrZero(m.tokens),
      durationSec: Number.isFinite(start) && Number.isFinite(end) && end >= start ? Math.round((end - start) / 1000) : null,
    });
  }

  const pulls = (() => {
    if (!selected.length) return { availability: "no_repo", items: [], truncated: false };
    const groups = repoData.map((r) => r.pr);
    const succeeded = groups.filter((g) => g.ok).length;
    return {
      availability: succeeded === groups.length ? "ok" : succeeded ? "partial" : "unavailable",
      items: groups.flatMap((g) => g.rows.map((p) => ({
        at: isoOrNull(p?.createdAt),
        state: ["open", "merged", "closed"].includes(p?.state) ? p.state : "unknown",
        mergedAt: isoOrNull(p?.mergedAt),
        closedAt: isoOrNull(p?.closedAt),
      })).filter((x) => x && x.at)),
      truncated: repos.length > selected.length || groups.some((g) => g.rows.length >= PR_LIMIT),
    };
  })();

function defaultBranchesFor(project, slug) {
  const names = new Set();
  for (const repo of Array.isArray(project && project.repos) ? project.repos : []) {
    if (String(repo && repo.slug || "").trim().toLowerCase() !== String(slug).toLowerCase()) continue;
    const branch = githubBranchName(repo && repo.baseBranch);
    if (branch) names.add(branch);
  }
  if (!names.size) { names.add("main"); names.add("master"); }
  return names;
}

  // CI analytics counts only runs on branches or pull requests created by Swarm missions.
  const swarmRuns = [];
  let ciOk = 0;
  let ciStale = false;
  selected.forEach((slug, i) => {
    const group = repoData[i].ci;
    if (group.ok) ciOk += 1;
    if (group.stale) ciStale = true;
    const sources = swarmSources(rawMissions, project.id, slug);
    const defaults = defaultBranchesFor(project, slug);
    const heads = new Set([...sources.branches].filter((b) => !defaults.has(b)));
    for (const p of repoData[i].pr.rows) {
      if (sources.prNumbers.has(p.number) && p.headRefName && !defaults.has(p.headRefName)) heads.add(p.headRefName);
    }
    for (const r of group.rows) {
      if (!r.headBranch || defaults.has(r.headBranch) || !heads.has(r.headBranch)) continue;
      const start = Date.parse(r.startedAt || "");
      const end = Date.parse(r.updatedAt || "");
      const completed = r.status === "completed";
      swarmRuns.push({
        at: r.createdAt,
        status: r.status || "unknown",
        conclusion: r.conclusion,
        durationSec: completed && Number.isFinite(start) && Number.isFinite(end) && end >= start ? Math.round((end - start) / 1000) : null,
      });
    }
  });
  const runs = !selected.length
    ? { availability: "no_repo", items: [], truncated: false, scope: "swarm" }
    : {
      availability: ciOk === selected.length ? "ok" : ciOk ? "partial" : "unavailable",
      items: swarmRuns,
      truncated: repos.length > selected.length || repoData.some((r) => r.ci.truncated),
      scope: "swarm",
      stale: ciStale,
    };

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

function sectionGood(section) {
  return section && (section.availability === "ok" || section.availability === "partial" || section.availability === "no_repo" || section.availability === "not_configured");
}

// A failed GitHub or Dokploy read must not replace data that was loaded before.
function keepGoodSections(previous, next) {
  if (!previous) return next;
  const out = { ...next };
  for (const key of ["pulls", "runs", "deploys"]) {
    const before = previous[key];
    const after = next[key];
    if (before && after && sectionGood(before) && (!sectionGood(after) || after.stale)) {
      out[key] = before;
    }
  }
  return out;
}

function refreshAnalytics(project, deps, nowMs, key, signature) {
  const pendingKey = key + ":" + signature + ":" + analyticsGeneration;
  const force = Boolean(deps.force);
  const existing = analyticsPending.get(pendingKey);
  if (existing) {
    if (!force || existing.force) return existing.promise;
    // A manual Refresh must not reuse an in-flight background refresh.
    return existing.promise.catch(() => {}).then(() => refreshAnalytics(project, deps, nowMs, key, signature));
  }
  const generation = analyticsGeneration;
  const previous = analyticsCache.get(key);
  const entry = { force, promise: null };
  const promise = buildAnalytics(project, deps, nowMs).then((built) => {
    const value = keepGoodSections(previous && previous.signature === signature ? previous.value : null, built);
    if (generation === analyticsGeneration) {
      if (analyticsCache.size >= 100) analyticsCache.delete(analyticsCache.keys().next().value);
      analyticsCache.set(key, { at: nowMs, signature, value });
      persistAnalyticsCache();
    }
    return value;
  }).finally(() => {
    if (analyticsPending.get(pendingKey) === entry) analyticsPending.delete(pendingKey);
  });
  entry.promise = promise;
  analyticsPending.set(pendingKey, entry);
  return promise;
}

export async function getProjectAnalytics(id, deps = {}) {
  const project = typeof deps.getProject === "function" ? deps.getProject(id) : null;
  if (!project || typeof project !== "object" || !project.id) {
    const error = new Error("project not found");
    error.status = 404;
    throw error;
  }
  loadAnalyticsCache();
  const key = String(project.id);
  const nowMs = typeof deps.now === "function" ? deps.now() : Date.now();
  const signature = JSON.stringify([project.repos || [], (project.environments || []).map((e) => [e?.provider, e?.externalId])]);
  const hit = analyticsCache.get(key);
  const usable = hit && hit.signature === signature;
  if (!deps.force && usable && nowMs - hit.at < DEFAULT_TTL_MS) return clone(hit.value);
  if (!deps.force && usable) {
    refreshAnalytics(project, deps, nowMs, key, signature).catch(() => {});
    return { ...clone(hit.value), stale: true, refreshing: true };
  }
  if (deps.force && usable) {
    try {
      return clone(await refreshAnalytics(project, deps, nowMs, key, signature));
    } catch {
      return { ...clone(hit.value), stale: true, refreshing: false };
    }
  }
  // refreshAnalytics joins an in-flight build, and a forced call waits for a
  // background build and then fetches fully. Do not read analyticsPending here:
  // it stores { force, promise }, not the analytics value.
  return clone(await refreshAnalytics(project, { ...deps, force: Boolean(deps.force) }, nowMs, key, signature));
}

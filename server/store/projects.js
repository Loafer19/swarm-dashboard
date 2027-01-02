// Projects store: top-level containers linking repos, memory scopes, default topologies, environments, and missions.
// Persisted through server/store/db.js. Seeded once when no projects document has been stored yet.
import crypto from "node:crypto";
import { readJson, writeJson } from "./data-dir.js";
import { openDatabase, readMissionArchive } from "./db.js";
import { sanitizeAgentEnvMap } from "./agent-env.js";
import { healthChecksAllowPrivate, probeHealthUrl } from "../runtime/health-url.js";
import { normalizeCiGate } from "./ci-gate.js";
import { clearProjectOverviewCache, getProjectAnalytics, getProjectOverview } from "./project-overview.js";

// Worker self-check before review: on unless explicitly disabled.
export function normalizeSelfCheck(value) {
  if (value === false || value === 0) return false;
  const v = String(value ?? "").toLowerCase();
  return !(v === "false" || v === "off" || v === "0");
}

const FILE = "projects.json";
export const HEALTH_TTL_MS = 60_000;
const HEALTH_TIMEOUT_MS = 4_000;
const PALETTE = ["#ff5500", "#38bdf8", "#a78bfa", "#3ddc97", "#f5c542", "#f472b6"];

const nowIso = () => new Date().toISOString();
const uid = (prefix) => prefix + "_" + crypto.randomBytes(4).toString("hex");

function bad(message, status = 400, extra = null) {
  const e = new Error(message);
  e.status = status;
  if (extra) Object.assign(e, extra);
  throw e;
}

function copy(v) {
  return JSON.parse(JSON.stringify(v));
}

function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "project";
}

function humanizeName(raw) {
  const s = String(raw || "").trim();
  if (!s) return "Untitled Project";
  if (/^[a-z0-9-]+$/.test(s) && s.includes("-")) {
    return s.split("-").filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
  }
  return s;
}

function cleanHttpUrl(raw) {
  const s = String(raw || "").trim().slice(0, 500);
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.toString();
  } catch {
    return "";
  }
}

function cleanRepo(raw, index = 0) {
  if (!raw) return null;
  if (typeof raw === "string") {
    const s = raw.trim().slice(0, 500);
    if (!s) return null;
    const looksPath = s.startsWith("/") || s.startsWith("~") || s.startsWith(".");
    const looksSlug = !looksPath && /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(s);
    return {
      path: looksPath ? s : "",
      slug: looksSlug ? s : "",
      baseBranch: "origin/main",
      isDefault: index === 0,
    };
  }
  if (typeof raw !== "object") return null;
  const path = String(raw.path || "").trim().slice(0, 500);
  const slug = String(raw.slug || "").trim().slice(0, 200);
  if (!path && !slug) return null;
  return {
    path,
    slug,
    baseBranch: String(raw.baseBranch || "origin/main").trim().slice(0, 120) || "origin/main",
    isDefault: Boolean(raw.isDefault),
  };
}

function cleanRepos(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i++) {
    const r = cleanRepo(list[i], i);
    if (!r) continue;
    const key = (r.path || "") + "|" + (r.slug || "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  if (out.length && !out.some((r) => r.isDefault)) out[0].isDefault = true;
  return out;
}

function cleanEnv(raw, index = 0) {
  if (!raw || typeof raw !== "object") return null;
  const name = String(raw.name || "").trim().slice(0, 80);
  const url = cleanHttpUrl(raw.url);
  const healthzUrl = cleanHttpUrl(raw.healthzUrl);
  if (!name && !url && !healthzUrl) return null;
  return {
    id: String(raw.id || ("env_" + slugify(name || ("env-" + (index + 1))))).slice(0, 80),
    name: name || ("Environment " + (index + 1)),
    url,
    healthzUrl,
    provider: String(raw.provider || "").trim().slice(0, 60),
    externalId: String(raw.externalId || "").trim().slice(0, 120),
    externalUrl: cleanHttpUrl(raw.externalUrl),
  };
}

function cleanEnvs(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i++) {
    const e = cleanEnv(list[i], i);
    if (!e) continue;
    let id = e.id;
    while (seen.has(id)) id = e.id + "_" + (i + 1);
    e.id = id;
    seen.add(id);
    out.push(e);
  }
  return out;
}

// Per-project rules. Missing rules (null) means no rules. An all-empty object is
// stored when a client saves one, and behaves the same as missing rules.
export const PROJECT_RULE_CLIS = ["grok", "claude", "codex"];
const PROJECT_RULE_CLI_SET = new Set(PROJECT_RULE_CLIS);
const CONVENTIONS_MAX = 4000;
const RULES_HEADER = "Project rules:";

function oneLine(value, max) {
  return String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, max);
}

function parseBudgetCap(value, strict) {
  if (value == null || value === "") return null;
  if (typeof value === "boolean" || typeof value === "object") {
    if (strict) bad("budgetCapUsd must be a finite number >= 0");
    return null;
  }
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || n < 0) {
    if (strict) bad("budgetCapUsd must be a finite number >= 0");
    return null;
  }
  return n;
}

function uniqueStrings(list, { max = 64, itemMax = 80, lower = false } = {}) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (item == null || typeof item === "object") continue;
    let text = oneLine(item, itemMax);
    if (!text) continue;
    if (lower) text = text.toLowerCase();
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

function emptyProjectRules() {
  return {
    budgetCapUsd: null,
    allowedNodes: [],
    allowedClis: [],
    branchRules: [],
    commitAuthorName: "",
    commitAuthorEmail: "",
    prDraftByDefault: false,
    conventions: "",
  };
}

// strict: API writes reject a non-object, a bad budget, or an email without @.
// Load uses strict:false so a corrupt stored document cannot blank the project list.
export function normalizeProjectRules(raw, { strict = true } = {}) {
  if (raw == null || raw === "") return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    if (strict) bad("rules must be an object");
    return null;
  }
  const rules = emptyProjectRules();
  rules.budgetCapUsd = parseBudgetCap(raw.budgetCapUsd, strict);
  rules.allowedNodes = uniqueStrings(raw.allowedNodes, { max: 64, itemMax: 80 });
  rules.allowedClis = uniqueStrings(raw.allowedClis, { max: PROJECT_RULE_CLIS.length, itemMax: 40, lower: true })
    .filter((id) => PROJECT_RULE_CLI_SET.has(id));
  if (Array.isArray(raw.branchRules)) {
    for (const row of raw.branchRules) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const glob = oneLine(row.glob, 240);
      const baseBranch = oneLine(row.baseBranch, 120);
      if (!glob || !baseBranch) continue;
      rules.branchRules.push({ glob, baseBranch });
      if (rules.branchRules.length >= 100) break;
    }
  }
  rules.commitAuthorName = oneLine(raw.commitAuthorName, 120);
  const email = oneLine(raw.commitAuthorEmail, 200);
  if (email && !email.includes("@")) {
    if (strict) bad("commitAuthorEmail must contain @");
    rules.commitAuthorEmail = "";
  } else {
    rules.commitAuthorEmail = email;
  }
  rules.prDraftByDefault = raw.prDraftByDefault === true || raw.prDraftByDefault === 1 || raw.prDraftByDefault === "1" || raw.prDraftByDefault === "true";
  rules.conventions = String(raw.conventions ?? "").trim().slice(0, CONVENTIONS_MAX);
  return rules;
}

export function projectRulesActive(rules) {
  if (!rules || typeof rules !== "object") return false;
  if (typeof rules.budgetCapUsd === "number" && Number.isFinite(rules.budgetCapUsd)) return true;
  if (Array.isArray(rules.allowedNodes) && rules.allowedNodes.length > 0) return true;
  if (Array.isArray(rules.allowedClis) && rules.allowedClis.length > 0) return true;
  if (Array.isArray(rules.branchRules) && rules.branchRules.length > 0) return true;
  if (String(rules.commitAuthorName || "").trim()) return true;
  if (String(rules.commitAuthorEmail || "").trim()) return true;
  if (rules.prDraftByDefault === true) return true;
  if (String(rules.conventions || "").trim()) return true;
  return false;
}

function formatUsd(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "$0.00";
  return "$" + (Math.round(v * 100) / 100).toFixed(2);
}

function cutConventions(text, keep) {
  const s = String(text || "");
  if (!s || keep <= 0) return "";
  if (s.length <= keep) return s;
  let end = keep;
  const tail = end > 0 ? s.charCodeAt(end - 1) : 0;
  if (tail >= 0xD800 && tail <= 0xDBFF) end -= 1;
  if (end <= 0) return "";
  return s.slice(0, end) + "…";
}

function rulesLines(rules, conventions, branchRules, droppedBranches) {
  const lines = [RULES_HEADER];
  if (typeof rules.budgetCapUsd === "number" && Number.isFinite(rules.budgetCapUsd)) {
    lines.push("- Budget cap: " + formatUsd(rules.budgetCapUsd) + " per mission");
  }
  if (rules.allowedNodes.length) lines.push("- Allowed nodes: " + rules.allowedNodes.join(", "));
  if (rules.allowedClis.length) lines.push("- Allowed CLIs: " + rules.allowedClis.join(", "));
  if (branchRules.length || droppedBranches > 0) {
    lines.push("- Branch rules:");
    for (const row of branchRules) lines.push("  - " + row.glob + " -> " + row.baseBranch);
    if (droppedBranches > 0) lines.push("  - … " + droppedBranches + " branch rule" + (droppedBranches === 1 ? "" : "s") + " omitted");
  }
  if (rules.commitAuthorName || rules.commitAuthorEmail) {
    const who = rules.commitAuthorName && rules.commitAuthorEmail
      ? rules.commitAuthorName + " <" + rules.commitAuthorEmail + ">"
      : (rules.commitAuthorName || ("<" + rules.commitAuthorEmail + ">"));
    lines.push("- Commit author: " + who);
  }
  if (rules.prDraftByDefault) lines.push("- Pull requests: draft by default");
  if (conventions) lines.push("- Conventions: " + conventions);
  return lines;
}

// maxChars truncates conventions first, then drops branch-rule lines from the end.
// Returns "" when nothing is set or when even the header cannot fit.
export function renderProjectRulesBlock(rules, { maxChars = Infinity } = {}) {
  if (!projectRulesActive(rules)) return "";
  const limit = Number.isFinite(maxChars) ? maxChars : Infinity;
  if (limit < RULES_HEADER.length) return "";
  const sourceConventions = String(rules.conventions || "");
  let conventions = sourceConventions;
  let branchRules = rules.branchRules.slice();
  let dropped = 0;

  const render = () => rulesLines(rules, conventions, branchRules, dropped).join("\n");
  let text = render();
  if (text.length <= limit) return text;

  if (conventions) {
    let lo = 0;
    let hi = sourceConventions.length;
    let best = "";
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      conventions = cutConventions(sourceConventions, mid);
      text = render();
      if (text.length <= limit) {
        best = conventions;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    conventions = best;
    text = render();
  }
  if (text.length <= limit) return text;

  while (branchRules.length) {
    branchRules.pop();
    dropped += 1;
    text = render();
    if (text.length <= limit) return text;
    if (dropped > 0) {
      const withoutMarker = dropped;
      dropped = 0;
      const bare = render();
      dropped = withoutMarker;
      if (bare.length <= limit) return bare;
    }
  }
  dropped = 0;
  text = render();
  if (text.length <= limit) return text;
  return "";
}

// Prepend the rules block when it fits under cap. The base prompt is left intact
// when rules are inactive, so projects without rules keep today's prompt bytes.
export function applyProjectRulesPrompt(prompt, rules, cap) {
  const base = String(prompt ?? "");
  if (!projectRulesActive(rules)) return base;
  const limit = Number.isFinite(cap) && cap > 0 ? cap : Infinity;
  if (base.length >= limit) return base;
  const sep = base ? "\n\n" : "";
  const block = renderProjectRulesBlock(rules, { maxChars: limit - base.length - sep.length });
  if (!block) return base;
  const combined = block + sep + base;
  return combined.length <= limit ? combined : base;
}

// null when the launch is allowed. A concrete node or CLI outside a non-empty
// allow-list is a rejection, matching the 400 used for an unknown topology or CLI.
export function projectLaunchViolation(rules, { targetNode = "auto", clis = [] } = {}) {
  if (!projectRulesActive(rules)) return null;
  const node = String(targetNode == null || targetNode === "" ? "auto" : targetNode).trim() || "auto";
  if (rules.allowedNodes.length && node.toLowerCase() !== "auto") {
    const listed = rules.allowedNodes.some((id) => id.toLowerCase() === node.toLowerCase());
    if (!listed) {
      return {
        status: 400,
        code: "node_not_allowed",
        message: "node \"" + node + "\" is not allowed by project rules (allowed: " + rules.allowedNodes.join(", ") + ")",
      };
    }
  }
  if (rules.allowedClis.length) {
    for (const raw of clis) {
      const cli = String(raw || "").trim().toLowerCase();
      if (!cli) continue;
      if (!rules.allowedClis.includes(cli)) {
        return {
          status: 400,
          code: "cli_not_allowed",
          message: "cli \"" + cli + "\" is not allowed by project rules (allowed: " + rules.allowedClis.join(", ") + ")",
        };
      }
    }
  }
  return null;
}

function storedRules(raw) {
  if (raw == null) return undefined;
  return normalizeProjectRules(raw, { strict: false }) || undefined;
}

function presentProject(p) {
  const view = {
    ...copy(p),
    ciGate: normalizeCiGate(p.ciGate),
    selfCheck: p.selfCheck !== false,
  };
  if (p.rules) view.rules = normalizeProjectRules(p.rules, { strict: false });
  else delete view.rules;
  return view;
}

function repoBasename(p) {
  const s = String(p || "").replace(/\/+$/, "");
  const idx = s.lastIndexOf("/");
  return idx >= 0 ? s.slice(idx + 1).toLowerCase() : s.toLowerCase();
}

export function createProjects({ memoryScopes = null, topologies = null, missions = null } = {}) {
  let projects = null;
  let seeding = false;
  let missionsRef = missions;
  const healthCache = new Map();

  function setMissions(m) {
    missionsRef = m;
  }

  function findDefaultTopologyId(preferFullStack = false) {
    const list = topologies?.list?.() || [];
    if (preferFullStack) {
      const fs = list.find((t) => /full[-\s]?stack/i.test(t.name || ""));
      if (fs) return fs.id;
    }
    const hub = list.find((t) => t.id === "preset-hub-spoke");
    return hub?.id || list[0]?.id || null;
  }

  function seedInitial() {
    seeding = true;
    try {
    openDatabase();
    const scopes = memoryScopes?.list?.() || [];
    const rawMissions = readJson("missions.json", []);
    const missionList = [
      ...(Array.isArray(rawMissions) ? rawMissions : []),
      ...readMissionArchive(),
    ];
    const now = nowIso();
    const out = [];
    const claimedPaths = new Set();

    const swarmScope = scopes.find((s) => s.id === "project-swarm-dashboard");
    out.push({
      id: "proj-swarm-dashboard",
      name: "Swarm Dashboard",
      description: "AI Agent Swarm control plane: missions, topologies, localCli runtime, and multi-machine worker nodes.",
      repos: [{
        path: "/data/repos/swarm-dashboard",
        slug: "Loafer19/swarm-dashboard",
        baseBranch: "origin/main",
        isDefault: true,
      }],
      memoryScopeId: swarmScope ? swarmScope.id : null,
      defaultTopologyId: findDefaultTopologyId(true),
      color: "#ff5500",
      icon: "folder",
      environments: [{
        id: "env_production",
        name: "Production",
        url: "https://swarm.popelyshyn.art",
        healthzUrl: "https://swarm.popelyshyn.art/api/health",
        provider: "Dokploy",
        externalId: "",
        externalUrl: "",
      }],
      createdAt: now,
      updatedAt: now,
    });
    claimedPaths.add("/data/repos/swarm-dashboard");

    // Helper: extract significant lowercase tokens (len >= 4) from scope name/id for heuristic matching
    const scopeTokens = (sc) => {
      const stop = new Set(["project", "scope", "repo", "main", "data", "repos", "swarm", "platform", "service", "system", "local"]);
      const raw = String(sc.name || "") + " " + String(sc.id || "").replace(/^project-/, "");
      return [...new Set(raw.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !stop.has(w)))];
    };
    // Helper: extract /path/to/repo hints from scope description or items
    const scopePathHints = (sc) => {
      const hay = [sc.description || "", ...(Array.isArray(sc.items) ? sc.items.map((it) => it?.text || "") : [])].join(" ");
      const matches = hay.match(/\/(?:data\/repos|workspace|repos|srv|home\/[^\s/]+)\/[a-zA-Z0-9_.-]+/g) || [];
      return [...new Set(matches.map((p) => p.replace(/[.,;:'")\]]+$/, "")))];
    };

    let colorIdx = 1;
    for (const sc of scopes) {
      if (sc.scopeType !== "project" || sc.id === "project-swarm-dashboard") continue;
      const scopeRepos = [];
      const tokens = scopeTokens(sc);
      const pathHints = scopePathHints(sc);
      for (const hp of pathHints) {
        if (hp && !claimedPaths.has(hp) && repoBasename(hp) !== "swarm-dashboard") {
          scopeRepos.push({ path: hp, slug: "", baseBranch: "origin/main", isDefault: scopeRepos.length === 0 });
          claimedPaths.add(hp);
        }
      }
      for (const m of missionList) {
        const rp = String(m.repoPath || "").trim();
        if (!rp || claimedPaths.has(rp) || repoBasename(rp) === "swarm-dashboard") continue;
        const explicitScope = m.projectScopeId === sc.id;
        const textHay = (String(m.title || "") + " " + String(m.goal || "") + " " + rp).toLowerCase();
        const tokenHit = tokens.length > 0 && tokens.some((tok) => textHay.includes(tok));
        if (explicitScope || tokenHit) {
          scopeRepos.push({ path: rp, slug: "", baseBranch: "origin/main", isDefault: scopeRepos.length === 0 });
          claimedPaths.add(rp);
        }
      }
      out.push({
        id: "proj-" + slugify(sc.name || sc.id),
        name: humanizeName(sc.name || sc.id),
        description: sc.description || "",
        repos: cleanRepos(scopeRepos),
        memoryScopeId: sc.id,
        defaultTopologyId: findDefaultTopologyId(false),
        color: PALETTE[colorIdx++ % PALETTE.length],
        icon: "folder",
        environments: [],
        createdAt: now,
        updatedAt: now,
      });
    }

    // Derive additional projects from distinct mission repoPaths not yet claimed
    for (const m of missionList) {
      const rp = String(m.repoPath || "").trim();
      if (!rp || claimedPaths.has(rp)) continue;
      if (repoBasename(rp) === "swarm-dashboard") {
        claimedPaths.add(rp);
        continue;
      }
      claimedPaths.add(rp);
      const base = repoBasename(rp) || "repo";
      let id = "proj-" + slugify(base);
      if (out.some((p) => p.id === id)) id = uid("proj");
      out.push({
        id,
        name: humanizeName(base),
        description: "Derived from mission repository " + rp,
        repos: [{ path: rp, slug: "", baseBranch: "origin/main", isDefault: true }],
        memoryScopeId: null,
        defaultTopologyId: findDefaultTopologyId(false),
        color: PALETTE[colorIdx++ % PALETTE.length],
        icon: "folder",
        environments: [],
        createdAt: now,
        updatedAt: now,
      });
    }

    return out;
    } finally {
      seeding = false;
    }
  }

  function load() {
    if (projects) return projects;
    const raw = readJson(FILE, null);
    if (raw === null) {
      projects = seedInitial();
      writeJson(FILE, projects);
      return projects;
    }
    projects = Array.isArray(raw) ? raw.map((p) => {
      const rules = storedRules(p.rules);
      return {
        id: String(p.id || uid("proj")).slice(0, 80),
        name: String(p.name || "Untitled Project").trim().slice(0, 100),
        description: String(p.description || "").trim().slice(0, 600),
        repos: cleanRepos(p.repos),
        memoryScopeId: p.memoryScopeId ? String(p.memoryScopeId).slice(0, 80) : null,
        defaultTopologyId: p.defaultTopologyId ? String(p.defaultTopologyId).slice(0, 80) : null,
        color: String(p.color || "#ff5500").slice(0, 32),
        icon: String(p.icon || "folder").slice(0, 32),
        environments: cleanEnvs(p.environments),
        agentEnv: sanitizeAgentEnvMap(p.agentEnv),
        ...(rules ? { rules } : {}),
        createdAt: p.createdAt || nowIso(),
        updatedAt: p.updatedAt || nowIso(),
      };
    }) : [];
    // Move the previously seeded Swarm environment to the current health endpoint.
    let migrated = false;
    for (const project of projects) {
      if (project.id !== "proj-swarm-dashboard") continue;
      for (const env of project.environments || []) {
        if (env.id === "env_production" && env.healthzUrl === "https://swarm.popelyshyn.art/healthz") {
          env.healthzUrl = "https://swarm.popelyshyn.art/api/health";
          migrated = true;
        }
      }
    }
    if (migrated) writeJson(FILE, projects);
    return projects;
  }

  function save() {
    if (!projects) return;
    writeJson(FILE, projects);
  }

  function inferProjectIdsForMission(m) {
    if (seeding || !m || typeof m !== "object") return [];
    const list = load();
    const validIds = new Set(list.map((p) => p.id));
    if (Array.isArray(m.projectIds) && m.projectIds.length) {
      const explicit = [...new Set(m.projectIds.map(String).filter((id) => validIds.has(id)))];
      if (explicit.length) return explicit;
    }
    const matched = [];
    if (m.projectScopeId) {
      for (const p of list) {
        if (p.memoryScopeId && p.memoryScopeId === m.projectScopeId) matched.push(p.id);
      }
    }
    const rp = String(m.repoPath || "").trim();
    if (rp && !matched.length) {
      const rpBase = repoBasename(rp);
      for (const p of list) {
        const hit = (p.repos || []).some((r) =>
          (r.path && (r.path === rp || (rpBase && repoBasename(r.path) === rpBase)))
          || (r.slug && rp.toLowerCase().includes(r.slug.toLowerCase()))
        );
        if (hit) matched.push(p.id);
      }
    }
    const pr = String(m.prUrl || "").toLowerCase();
    if (pr && !matched.length) {
      for (const p of list) {
        const hit = (p.repos || []).some((r) => r.slug && pr.includes(r.slug.toLowerCase()));
        if (hit) matched.push(p.id);
      }
    }
    return [...new Set(matched)];
  }

  function list() {
    if (seeding) return [];
    return load().map((p) => presentProject(p));
  }

  function get(id) {
    const found = load().find((p) => p.id === id);
    if (!found) bad("project not found", 404);
    return presentProject(found);
  }

  function create(body = {}) {
    const name = String(body.name || "").trim().slice(0, 100);
    if (!name) bad("name is required", 400);
    const all = load();
    let id = body.id ? "proj-" + slugify(body.id) : "proj-" + slugify(name);
    if (all.some((p) => p.id === id)) id = uid("proj");
    const now = nowIso();
    const rules = body.rules == null ? null : normalizeProjectRules(body.rules);
    const record = {
      id,
      name,
      description: String(body.description || "").trim().slice(0, 600),
      repos: cleanRepos(body.repos),
      memoryScopeId: body.memoryScopeId ? String(body.memoryScopeId).trim().slice(0, 80) : null,
      defaultTopologyId: body.defaultTopologyId ? String(body.defaultTopologyId).trim().slice(0, 80) : null,
      color: String(body.color || PALETTE[all.length % PALETTE.length]).trim().slice(0, 32) || "#ff5500",
      icon: String(body.icon || "folder").trim().slice(0, 32) || "folder",
      environments: cleanEnvs(body.environments),
      agentEnv: sanitizeAgentEnvMap(body.agentEnv),
      ciGate: normalizeCiGate(body.ciGate),
      selfCheck: normalizeSelfCheck(body.selfCheck),
      ...(rules ? { rules } : {}),
      createdAt: now,
      updatedAt: now,
    };
    all.push(record);
    save();
    return presentProject(record);
  }

  function update(id, body = {}) {
    const all = load();
    const found = all.find((p) => p.id === id);
    if (!found) bad("project not found", 404);
    if (body.name !== undefined) {
      const name = String(body.name || "").trim().slice(0, 100);
      if (!name) bad("name is required", 400);
      found.name = name;
    }
    if (body.description !== undefined) found.description = String(body.description || "").trim().slice(0, 600);
    if (body.repos !== undefined) found.repos = cleanRepos(body.repos);
    if (body.memoryScopeId !== undefined) found.memoryScopeId = body.memoryScopeId ? String(body.memoryScopeId).trim().slice(0, 80) : null;
    if (body.defaultTopologyId !== undefined) found.defaultTopologyId = body.defaultTopologyId ? String(body.defaultTopologyId).trim().slice(0, 80) : null;
    if (body.color !== undefined) found.color = String(body.color || "#ff5500").trim().slice(0, 32) || "#ff5500";
    if (body.icon !== undefined) found.icon = String(body.icon || "folder").trim().slice(0, 32) || "folder";
    if (body.environments !== undefined) found.environments = cleanEnvs(body.environments);
    if (body.agentEnv !== undefined) found.agentEnv = sanitizeAgentEnvMap(body.agentEnv);
    if (body.ciGate !== undefined) found.ciGate = normalizeCiGate(body.ciGate);
    if (body.selfCheck !== undefined) found.selfCheck = normalizeSelfCheck(body.selfCheck);
    if (body.rules !== undefined) {
      if (body.rules == null) delete found.rules;
      else found.rules = normalizeProjectRules(body.rules);
    }
    found.updatedAt = nowIso();
    save();
    clearProjectOverviewCache(id);
    return presentProject(found);
  }

  function remove(id) {
    const all = load();
    const idx = all.findIndex((p) => p.id === id);
    if (idx < 0) bad("project not found", 404);
    const missionList = missionsRef?.list?.() || [];
    const refs = missionList.filter((m) => {
      const explicit = Array.isArray(m.projectIds) ? m.projectIds.map(String) : [];
      if (explicit.includes(id)) return true;
      return inferProjectIdsForMission(m).includes(id);
    });
    if (refs.length) {
      bad(
        "Project is referenced by " + refs.length + " mission" + (refs.length === 1 ? "" : "s") + ". Remove or reassign those missions first.",
        409,
        { code: "project_in_use", missionCount: refs.length, missionIds: refs.map((m) => m.id) }
      );
    }
    all.splice(idx, 1);
    save();
    clearProjectOverviewCache(id);
    return { deleted: id };
  }

  function merge(sourceId, targetId) {
    if (!sourceId || !targetId) bad("sourceId and targetId are required", 400);
    if (sourceId === targetId) bad("cannot merge a project into itself", 400);
    const all = load();
    const srcIdx = all.findIndex((p) => p.id === sourceId);
    const tgt = all.find((p) => p.id === targetId);
    if (srcIdx < 0) bad("source project not found", 404);
    if (!tgt) bad("target project not found", 404);
    const src = all[srcIdx];

    // Collect missions referencing source BEFORE mutating/deleting source
    const missionList = missionsRef?.list?.() || [];
    const matchedMissionIds = missionList
      .filter((m) => {
        const explicit = Array.isArray(m.projectIds) ? m.projectIds.map(String) : [];
        if (explicit.includes(sourceId)) return true;
        return inferProjectIdsForMission(m).includes(sourceId);
      })
      .map((m) => m.id);

    // 1. Merge repos (deduped by cleanRepos; target default stays default if it already has repos)
    const beforeRepos = (tgt.repos || []).length;
    const mergedRepos = cleanRepos([
      ...(tgt.repos || []),
      ...(src.repos || []).map((r) => ({ ...r, isDefault: false })),
    ]);
    tgt.repos = mergedRepos;
    tgt.agentEnv = sanitizeAgentEnvMap({ ...(src.agentEnv || {}), ...(tgt.agentEnv || {}) });
    const reposMoved = Math.max(0, mergedRepos.length - beforeRepos);

    // 2. Merge environments (dedupe by url+name)
    const existingEnvKeys = new Set((tgt.environments || []).map((e) => (e.url || "") + "|" + (e.name || "").toLowerCase()));
    const envsToAdd = (src.environments || []).filter((e) => !existingEnvKeys.has((e.url || "") + "|" + (e.name || "").toLowerCase()));
    tgt.environments = cleanEnvs([...(tgt.environments || []), ...envsToAdd]);
    const envsMoved = envsToAdd.length;

    // 3. Merge memory scopes
    let memoryItemsCopied = 0;
    const sourceScopeId = src.memoryScopeId || null;
    if (!tgt.memoryScopeId && sourceScopeId) {
      tgt.memoryScopeId = sourceScopeId;
    } else if (tgt.memoryScopeId && sourceScopeId && tgt.memoryScopeId !== sourceScopeId && memoryScopes?.get && memoryScopes?.appendItem) {
      try {
        const srcScope = memoryScopes.get(sourceScopeId);
        const tgtScope = memoryScopes.get(tgt.memoryScopeId);
        const existingTexts = new Set((tgtScope?.items || []).map((it) => String(it?.text || "").trim().toLowerCase()));
        for (const it of srcScope?.items || []) {
          const text = String(it?.text || "").trim();
          if (!text || existingTexts.has(text.toLowerCase())) continue;
          memoryScopes.appendItem(tgt.memoryScopeId, { key: it.key || undefined, text });
          existingTexts.add(text.toLowerCase());
          memoryItemsCopied++;
        }
      } catch {
        // Non-fatal if source scope no longer exists
      }
    }

    if (!tgt.rules && src.rules) tgt.rules = src.rules;
    if (!tgt.defaultTopologyId && src.defaultTopologyId) tgt.defaultTopologyId = src.defaultTopologyId;
    if (!tgt.description && src.description) tgt.description = src.description;
    tgt.updatedAt = nowIso();

    // 4. Reassign missions referencing sourceId to targetId
    let missionsMoved = 0;
    if (missionsRef?.reassignProject) {
      const res = missionsRef.reassignProject(sourceId, targetId, {
        targetMemoryScopeId: tgt.memoryScopeId || null,
        sourceMemoryScopeId: sourceScopeId,
        matchedMissionIds,
      });
      missionsMoved = res?.moved || 0;
    }

    // 5. Remove source project and save
    all.splice(srcIdx, 1);
    save();
    clearProjectOverviewCache(sourceId);
    clearProjectOverviewCache(targetId);
    return {
      merged: {
        sourceId,
        sourceName: src.name,
        targetId,
        targetName: tgt.name,
        reposMoved,
        envsMoved,
        missionsMoved,
        memoryItemsCopied,
      },
      project: copy(tgt),
    };
  }

  async function probeUrl(url, force = false) {
    if (!url) {
      return { status: "unknown", httpStatus: null, latencyMs: null, checkedAt: nowIso(), error: null, cached: false };
    }
    const cached = healthCache.get(url);
    if (!force && cached && Date.now() - cached.at < HEALTH_TTL_MS) {
      return { ...cached.result, cached: true };
    }
    const started = Date.now();
    try {
      const probed = await probeHealthUrl(url, {
        allowPrivate: healthChecksAllowPrivate(),
        timeoutMs: HEALTH_TIMEOUT_MS,
      });
      const result = {
        status: probed.ok ? "ok" : "down",
        httpStatus: probed.status || null,
        latencyMs: Date.now() - started,
        checkedAt: nowIso(),
        error: probed.ok ? null : (probed.error || "unreachable"),
      };
      healthCache.set(url, { at: Date.now(), result });
      return { ...result, cached: false };
    } catch (e) {
      const result = {
        status: "down",
        httpStatus: null,
        latencyMs: Date.now() - started,
        checkedAt: nowIso(),
        error: String(e?.name === "TimeoutError" ? "timeout" : (e?.message || "unreachable")).slice(0, 140),
      };
      healthCache.set(url, { at: Date.now(), result });
      return { ...result, cached: false };
    }
  }

  function listProjectMissions() {
    if (!missionsRef) return [];
    if (typeof missionsRef.listProjectStats === "function") return missionsRef.listProjectStats();
    if (typeof missionsRef.listSummary === "function") return missionsRef.listSummary({ includeArchived: true });
    return typeof missionsRef.list === "function" ? missionsRef.list() : [];
  }

  function overview(id, { force = false } = {}) {
    return getProjectOverview(id, {
      getProject: (pid) => get(pid),
      checkHealth: (pid) => checkHealth(pid, { force }),
      force,
      listMissions: () => listProjectMissions(),
      ttlMs: HEALTH_TTL_MS,
    });
  }

  function analytics(id, { force = false } = {}) {
    return getProjectAnalytics(id, {
      getProject: (pid) => get(pid),
      force,
      listMissions: () => listProjectMissions(),
    });
  }

  async function checkHealth(id, { force = false } = {}) {
    const project = get(id);
    const envs = project.environments || [];
    const checks = await Promise.all(envs.map(async (env) => {
      const probe = await probeUrl(env.healthzUrl, force);
      return {
        envId: env.id,
        name: env.name,
        url: env.url,
        healthzUrl: env.healthzUrl,
        provider: env.provider,
        externalId: env.externalId,
        externalUrl: env.externalUrl,
        ...probe,
      };
    }));
    return { projectId: project.id, checkedAt: nowIso(), environments: checks };
  }

  return {
    list,
    get,
    create,
    update,
    remove,
    merge,
    overview,
    analytics,
    checkHealth,
    inferProjectIdsForMission,
    setMissions,
  };
}

// Layered memory scopes (Memory v1): global, project, domain, and role handbooks.
// Persisted through server/store/db.js (memory_scopes and memory_items) with events in the events table.
// Hidden entry metadata is preserved losslessly and NOT injected into agent prompts by default.
import crypto from "node:crypto";
import { readJson, writeJson } from "./data-dir.js";
import { appendMemoryEvent, readMemoryEvents } from "./memory-events.js";
import { createMemorySearchIndex } from "./memory-search.js";
import { DEFAULT_CHECKS, uniqueCheckId } from "./memory-checks.js";
import { memoryProblem, memoryKey, findDuplicateMemory, uniqueMemoryKey, hasExplicitMemoryKey } from "./memory-quality.js";

const FILE = "memory-scopes.json";
export const SCOPE_TYPES = new Set(["global", "project", "domain", "handbook"]);
export const CREATABLE_SCOPE_TYPES = new Set(["project", "domain", "handbook"]);
export const ENTRY_TYPES = new Set(["fact", "rule", "contract", "decision", "gotcha", "handbook-step", "note", "check"]);
export const ENTRY_STATUSES = new Set(["active", "stale", "superseded"]);

export const MEMORY_SOFT_LIMIT = Math.max(20, Number(process.env.SWARM_MEMORY_SOFT_LIMIT || 200));
// Standing guidance and decisions remain until the owner edits or replaces them.
export const PERMANENT_MEMORY_TYPES = new Set(["rule", "contract", "decision", "check", "handbook-step"]);
export const MEMORY_STALE_MISSIONS = Math.max(2, Number(process.env.SWARM_MEMORY_STALE_MISSIONS || 10));

const SEED_AT = "2026-12-27T00:00:00.000Z";
const nowIso = () => new Date().toISOString();
const uid = (prefix) => prefix + "_" + crypto.randomBytes(4).toString("hex");

function bad(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  throw e;
}

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function inferEntryType(raw, scopeType = null) {
  if (raw?.type && ENTRY_TYPES.has(String(raw.type))) return String(raw.type);
  if (scopeType === "handbook") return "handbook-step";
  const k = String(raw?.key || "").toLowerCase();
  if (/rule|boundar|ci|tone|style|policy|token|honesty/.test(k)) return "rule";
  if (/contract|api|schema|interface/.test(k)) return "contract";
  if (/decision|adr|choice/.test(k)) return "decision";
  if (/gotcha|pitfall|warn|caveat|bug/.test(k)) return "gotcha";
  if (/step|check|procedure|workflow|handbook/.test(k)) return "handbook-step";
  return "fact";
}

function normalizeAuthor(raw, fallbackKind = "user") {
  if (!raw) return { kind: fallbackKind, name: fallbackKind === "seed" ? "Seed" : "Owner" };
  if (typeof raw === "string") {
    const s = raw.trim().slice(0, 80);
    const kind = /^(agent|user|retro|seed)$/i.test(s) ? s.toLowerCase() : fallbackKind;
    return { kind, name: s || kind };
  }
  const kind = ["agent", "user", "retro", "seed"].includes(String(raw.kind || "").toLowerCase())
    ? String(raw.kind).toLowerCase()
    : fallbackKind;
  return {
    kind,
    ...(raw.id ? { id: String(raw.id).slice(0, 80) } : {}),
    name: String(raw.name || kind).trim().slice(0, 80) || kind,
  };
}

function normalizeSource(raw) {
  if (!raw || typeof raw !== "object") return { missionId: null, prUrl: null };
  return {
    missionId: raw.missionId ? String(raw.missionId).slice(0, 80) : null,
    prUrl: raw.prUrl ? String(raw.prUrl).slice(0, 300) : null,
    ...(raw.workerId ? { workerId: String(raw.workerId).slice(0, 80) } : {}),
  };
}

function normalizeTags(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(",");
  const seen = new Set();
  const out = [];
  for (const t of arr) {
    const clean = String(t || "").trim().toLowerCase().slice(0, 40);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
    if (out.length >= 16) break;
  }
  return out;
}

function normalizeGlobs(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[\n,]+/);
  return [...new Set(arr.map((g) => String(g || "").trim().slice(0, 120)).filter(Boolean))].slice(0, 32);
}

// Lossless item normalization — preserves all metadata fields and never silently evicts.
export function cleanItem(raw, scopeCtx = {}) {
  if (!raw || typeof raw !== "object") return null;
  const text = String(raw.text || "").trim().slice(0, 4000);
  if (!text) return null;
  const updatedAt = raw.updatedAt || raw.createdAt || nowIso();
  const createdAt = raw.createdAt || updatedAt;
  const status = ENTRY_STATUSES.has(raw.status) ? raw.status : "active";
  const seeded = raw.seeded === true || Boolean(scopeCtx.seeded && updatedAt === SEED_AT);
  const type = inferEntryType(raw, scopeCtx.scopeType);
  return {
    id: String(raw.id || uid("mi")).slice(0, 80),
    key: String(raw.key || "note").trim().slice(0, 80) || "note",
    type,
    text,
    createdAt,
    updatedAt,
    author: normalizeAuthor(raw.author, seeded ? "seed" : "user"),
    source: normalizeSource(raw.source),
    projectId: raw.projectId != null ? String(raw.projectId).slice(0, 80) : (scopeCtx.projectId || null),
    status,
    supersededBy: status === "superseded" && raw.supersededBy ? String(raw.supersededBy).slice(0, 80) : null,
    staleReason: status === "stale" && raw.staleReason ? String(raw.staleReason).slice(0, 200) : null,
    unusedMissions: Number.isInteger(raw.unusedMissions) && raw.unusedMissions >= 0 ? raw.unusedMissions : 0,
    useCount: Math.max(0, Number(raw.useCount || 0) || 0),
    lastUsedAt: raw.lastUsedAt || null,
    lastUsedMissionSeq: raw.lastUsedMissionSeq != null && Number.isFinite(Number(raw.lastUsedMissionSeq))
      ? Number(raw.lastUsedMissionSeq)
      : null,
    tags: normalizeTags(raw.tags),
    seeded,
    // Self-check items ("check"): stable report id, owner on/off switch, tombstone for a deleted default.
    ...(type === "check" ? {
      checkId: String(raw.checkId || raw.key || "check").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "check",
      enabled: raw.enabled !== false,
      ...(raw.removed === true ? { removed: true } : {}),
      ...(raw.defaultCheck === true ? { defaultCheck: true } : {}),
    } : {}),
  };
}

function seedItem(key, text, type = "fact", tags = []) {
  return cleanItem({
    id: "mi_" + key,
    key,
    type,
    text,
    createdAt: SEED_AT,
    updatedAt: SEED_AT,
    author: { kind: "seed", name: "Seed" },
    status: "active",
    tags,
    seeded: true,
  });
}

function globalScope() {
  return {
    id: "global",
    name: "Global Memory",
    scopeType: "global",
    description: "User-wide coding rules, CI expectations, tone, and boundaries.",
    builtin: true,
    seeded: true,
    items: [
      seedItem("rules", "Prefer small, reviewable changes that match the surrounding module style and ESM imports.", "rule", ["coding", "esm"]),
      seedItem("ci", "Run the project build and light local checks (node --check, web build); leave full test suites to GitHub CI unless asked.", "rule", ["ci", "build"]),
      seedItem("tone", "Be concise. State what changed, why, and how it was verified.", "rule", ["communication"]),
      seedItem("boundaries", "Do not commit, push, or read secrets unless the mission explicitly asks for that. Never force-push.", "rule", ["security", "git"]),
    ],
    createdAt: SEED_AT,
    updatedAt: SEED_AT,
  };
}

export function defaultHandbooks() {
  return [
    {
      id: "handbook-coder",
      name: "Coder Handbook",
      scopeType: "handbook",
      role: "coder",
      description: "Seeded procedure for dynamic coder workers.",
      builtin: false,
      seeded: true,
      items: [
        seedItem("coder-inspect", "Read the relevant files, project contracts, and Blackboard lockedFiles before editing.", "handbook-step", ["coder", "workflow"]),
        seedItem("coder-locks", "Never edit a file locked by another active worker; report a blocker instead.", "handbook-step", ["coder", "locks"]),
        seedItem("coder-scope", "Keep changes focused on the assigned task; match existing ESM style and semantic CSS tokens.", "handbook-step", ["coder", "style"]),
        seedItem("coder-verify", "Run node --check on modified server files and npm --prefix web run build for UI edits, then commit on your branch.", "handbook-step", ["coder", "verify"]),
      ],
      createdAt: SEED_AT,
      updatedAt: SEED_AT,
    },
    {
      id: "handbook-reviewer",
      name: "Reviewer Handbook",
      scopeType: "handbook",
      role: "reviewer",
      description: "Seeded checklist for reviewer workers.",
      builtin: false,
      seeded: true,
      items: [
        seedItem("rev-contracts", "Verify the diff satisfies the mission goal, API contracts, and does not regress existing routes or themes.", "handbook-step", ["reviewer", "contracts"]),
        seedItem("rev-states", "Check empty, loading, error, and active states on any modified UI surface.", "handbook-step", ["reviewer", "ui"]),
        seedItem("rev-honesty", "Only report checks you actually ran; separate blocking issues from minor nits.", "handbook-step", ["reviewer", "qa"]),
      ],
      createdAt: SEED_AT,
      updatedAt: SEED_AT,
    },
    {
      id: "handbook-architect",
      name: "Architect Handbook",
      scopeType: "handbook",
      role: "architect",
      description: "Seeded planning procedure for architect / lead roles.",
      builtin: false,
      seeded: true,
      items: [
        seedItem("arch-split", "Partition parallel tasks across non-overlapping files and record file locks + contracts on the Blackboard first.", "handbook-step", ["architect", "planning"]),
        seedItem("arch-dedupe", "Check the worker ledger and open PRs before spawning; avoid duplicate work on completed subtasks.", "handbook-step", ["architect", "orchestration"]),
        seedItem("arch-handoff", "Write clear acceptance criteria and exact file paths in every worker task prompt.", "handbook-step", ["architect", "handoff"]),
      ],
      createdAt: SEED_AT,
      updatedAt: SEED_AT,
    },
  ];
}

function defaultScopes() {
  return [
    globalScope(),
    {
      id: "project-swarm-dashboard",
      name: "swarm-dashboard",
      scopeType: "project",
      projectId: "proj-swarm-dashboard",
      description: "Architecture, API contracts, build notes, and gotchas for this repo.",
      builtin: false,
      seeded: true,
      items: [
        seedItem("architecture", "ESM server lives under server/. React UI lives under web/src/. Routes mount from server/routes/index.js.", "fact", ["architecture"]),
        seedItem("persistence", "Swarm state is stored in SQLite at SWARM_DATA_DIR/swarm.sqlite. readJson and writeJson in server/store/data-dir.js persist through server/store/db.js; see server/store/SQLITE.md for backup and rollback.", "fact", ["storage"]),
        seedItem("contracts", "Mission and playbook routes return the resource on success and { error } with e.status on failure.", "contract", ["api"]),
        seedItem("gotcha", "The demo adapter simulates runs. Paperclip and the local CLI dispatch real tasks.", "gotcha", ["adapters"]),
      ],
      createdAt: SEED_AT,
      updatedAt: SEED_AT,
    },
    {
      id: "domain-ui",
      name: "UI / Design System",
      scopeType: "domain",
      area: "frontend/ui",
      fileGlobs: ["web/src/**", "*.css", "*.jsx", "*.tsx"],
      description: "Visual rules for the swarm dashboard surfaces.",
      builtin: false,
      seeded: true,
      items: [
        seedItem("tokens", "Style with semantic theme tokens (--surface, --border, --accent, --text) so all 5 themes stay consistent.", "rule", ["ui", "themes"]),
        seedItem("verify", "After a layout change, verify the affected flow in browser with 0 console errors.", "rule", ["ui", "verify"]),
      ],
      createdAt: SEED_AT,
      updatedAt: SEED_AT,
    },
    {
      id: "domain-qa",
      name: "QA & Review Checklist",
      scopeType: "domain",
      area: "qa/review",
      fileGlobs: ["server/smoke/**", "**/*.test.*", "**/smoke/**"],
      description: "Narrow review base for tests, regressions, and empty states.",
      builtin: false,
      seeded: true,
      items: [
        seedItem("checklist", "Check the empty, error, and active states of any surface you touch.", "rule", ["qa"]),
        seedItem("honesty", "Do not claim a check passed unless it actually ran.", "rule", ["qa"]),
      ],
      createdAt: SEED_AT,
      updatedAt: SEED_AT,
    },
    ...defaultHandbooks(),
  ];
}

function normalizeScope(raw) {
  if (!raw || typeof raw !== "object") return null;
  const scopeType = SCOPE_TYPES.has(raw.scopeType) ? raw.scopeType : null;
  if (!scopeType) return null;
  const id = String(raw.id || uid("scope")).slice(0, 80);
  const projectId = raw.projectId != null ? String(raw.projectId).trim().slice(0, 80) || null : null;
  const role = scopeType === "handbook"
    ? (String(raw.role || raw.name || id).trim().toLowerCase().replace(/^handbook[-_]?/, "").slice(0, 40) || "worker")
    : null;
  const area = scopeType === "domain" ? String(raw.area || "").trim().slice(0, 80) : "";
  const fileGlobs = scopeType === "domain" ? normalizeGlobs(raw.fileGlobs) : [];
  const seeded = raw.seeded === true;
  const ctx = { scopeType, projectId, seeded };
  return {
    id,
    name: String(raw.name || id).trim().slice(0, 80) || id,
    scopeType,
    description: String(raw.description || "").slice(0, 400),
    builtin: raw.builtin === true || id === "global",
    seeded,
    ...(projectId ? { projectId } : {}),
    ...(role ? { role } : {}),
    ...(area ? { area } : {}),
    ...(fileGlobs.length ? { fileGlobs } : {}),
    // Never silently evict items! Keep all valid entries.
    items: (Array.isArray(raw.items) ? raw.items : []).map((it) => cleanItem(it, ctx)).filter(Boolean),
    createdAt: raw.createdAt || nowIso(),
    updatedAt: raw.updatedAt || raw.createdAt || nowIso(),
  };
}

function normTextTokens(text) {
  return new Set(
    String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9\u0400-\u04ff]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 2)
  );
}

function textSimilarity(a, b) {
  const na = String(a || "").trim().toLowerCase().replace(/\s+/g, " ");
  const nb = String(b || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const sa = normTextTokens(na);
  const sb = normTextTokens(nb);
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  const union = sa.size + sb.size - inter;
  return union ? inter / union : 0;
}

function globToRegex(glob) {
  const escaped = String(glob || "")
    .replace(/[.+^$()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DOUBLE_STAR__/g, ".*")
    .replace(/\?/g, ".");
  try { return new RegExp("(^|/)" + escaped + "$", "i"); } catch { return null; }
}

  function decorateScope(s) {
  const out = copy(s);
  // Resolution must know checks were configured even after every check was deleted.
  if (s.scopeType === "handbook" && (s.items || []).some((it) => it.type === "check")) out.checksInitialized = true;
  out.items = (out.items || []).filter((it) => !(it.type === "check" && it.removed));
  const activeCount = (out.items || []).filter((it) => (it.status || "active") === "active").length;
  out.activeCount = activeCount;
  out.softLimit = MEMORY_SOFT_LIMIT;
  out.overLimit = activeCount > MEMORY_SOFT_LIMIT;
  out.warning = out.overLimit
    ? `Scope has ${activeCount} active entries (soft limit ${MEMORY_SOFT_LIMIT}). Review stale/superseded items instead of evicting.`
    : null;
  return out;
}

export function stripEntryMeta(item) {
  return {
    id: item.id,
    key: item.key,
    type: item.type || "fact",
    text: item.text,
  };
}

export function createMemoryScopes() {
  let scopes = null;
  let missionSeq = 0;
  let version = 0;
  let missions = null;
  const searchIndex = createMemorySearchIndex();

  function setMissions(next) {
    missions = next || null;
  }

  function load() {
    if (scopes) return scopes;
    const raw = readJson(FILE, null);
    const stored = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.scopes) ? raw.scopes : null);
    missionSeq = Number(raw?.missionSeq || 0) || 0;
    if (!stored) {
      scopes = defaultScopes();
      ensureDefaultChecks(scopes);
      version++;
      save();
      return scopes;
    }
    let changed = (raw?.version || 1) < 2;
    scopes = stored.map(normalizeScope).filter(Boolean);
    // Legacy counters were global across projects. Start fresh without changing any entry's status.
    if (stored.some((s) => Array.isArray(s?.items) && s.items.some((it) => it && !Number.isInteger(it.unusedMissions)))) changed = true;
    if (!scopes.some((s) => s.id === "global")) {
      scopes.unshift(globalScope());
      changed = true;
    }
    // Seed default role handbooks if none exist yet (lossless migration from v1 -> v2)
    if (!scopes.some((s) => s.scopeType === "handbook")) {
      scopes.push(...defaultHandbooks());
      changed = true;
    }
    // Backfill default domain globs for seeded domain scopes if missing
    for (const s of scopes) {
      if (s.id === "domain-ui" && (!s.fileGlobs || !s.fileGlobs.length)) {
        s.area = s.area || "frontend/ui";
        s.fileGlobs = ["web/src/**", "*.css", "*.jsx", "*.tsx"];
        changed = true;
      }
      if (s.id === "domain-qa" && (!s.fileGlobs || !s.fileGlobs.length)) {
        s.area = s.area || "qa/review";
        s.fileGlobs = ["server/smoke/**", "**/*.test.*", "**/smoke/**"];
        changed = true;
      }
    }
    if (ensureDefaultChecks(scopes)) changed = true;
    version++;
    if (changed) save();
    return scopes;
  }

  // The 7 built-in self-check items live in the Coder Handbook as "check" entries.
  // Added once per id; an edited, disabled or deleted (tombstoned) default is never re-seeded.
  function ensureDefaultChecks(list) {
    const hb = list.find((s) => s.id === "handbook-coder")
      || list.find((s) => s.scopeType === "handbook" && String(s.role || "") === "coder");
    if (!hb) return false;
    let added = false;
    for (const d of DEFAULT_CHECKS) {
      const id = "mi_check_" + d.id;
      if ((hb.items || []).some((it) => it.id === id || (it.type === "check" && it.checkId === d.id && it.defaultCheck))) continue;
      hb.items.push(cleanItem({
        id,
        key: d.id,
        checkId: d.id,
        type: "check",
        text: d.label + " — " + d.hint,
        createdAt: SEED_AT,
        updatedAt: SEED_AT,
        author: { kind: "seed", name: "Seed" },
        status: "active",
        enabled: true,
        defaultCheck: true,
        tags: ["self-check"],
        seeded: true,
      }, { scopeType: "handbook" }));
      added = true;
    }
    return added;
  }

  function save() {
    version++;
    writeJson(FILE, { version: 2, missionSeq, scopes: scopes || [] });
  }

  function find(id) {
    const s = load().find((x) => x.id === id);
    if (!s) bad("memory scope not found", 404);
    return s;
  }

  function list() {
    return load().map(decorateScope);
  }

  function get(id) {
    return decorateScope(find(id));
  }

  function create(payload = {}) {
    const scopeType = String(payload.scopeType || "").trim();
    if (!CREATABLE_SCOPE_TYPES.has(scopeType)) bad("scopeType must be project, domain, or handbook");
    const name = String(payload.name || "").trim().slice(0, 80);
    if (!name) bad("name is required");
    const s = normalizeScope({
      id: payload.id || uid(scopeType === "handbook" ? "handbook" : "scope"),
      name,
      scopeType,
      description: payload.description || "",
      projectId: payload.projectId || null,
      role: payload.role || null,
      area: payload.area || "",
      fileGlobs: payload.fileGlobs || [],
      builtin: false,
      seeded: false,
      items: Array.isArray(payload.items) ? payload.items : [],
      createdAt: nowIso(),
      updatedAt: nowIso(),
    });
    if (!s) bad("invalid scope");
    if (load().some((x) => x.id === s.id)) bad("scope id already exists", 409);
    load().push(s);
    save();
    return decorateScope(s);
  }

  function update(id, patch = {}) {
    const s = find(id);
    if (patch.name != null) {
      const name = String(patch.name).trim().slice(0, 80);
      if (!name) bad("name is required");
      s.name = name;
    }
    if (patch.description != null) s.description = String(patch.description).slice(0, 400);
    if (patch.projectId !== undefined) s.projectId = patch.projectId ? String(patch.projectId).trim().slice(0, 80) : null;
    if (patch.role !== undefined && s.scopeType === "handbook") {
      s.role = String(patch.role || "").trim().toLowerCase().slice(0, 40) || "worker";
    }
    if (patch.area !== undefined && s.scopeType === "domain") {
      s.area = String(patch.area || "").trim().slice(0, 80);
    }
    if (patch.fileGlobs !== undefined && s.scopeType === "domain") {
      s.fileGlobs = normalizeGlobs(patch.fileGlobs);
    }
    if (patch.scopeType != null && s.id !== "global") {
      const scopeType = String(patch.scopeType).trim();
      if (!CREATABLE_SCOPE_TYPES.has(scopeType)) bad("scopeType must be project, domain, or handbook");
      s.scopeType = scopeType;
    }
    if (Array.isArray(patch.items)) {
      const ctx = { scopeType: s.scopeType, projectId: s.projectId || null, seeded: s.seeded };
      // Preserve metadata of existing items when UI patches items array
      const existingById = new Map((s.items || []).map((it) => [it.id, it]));
      s.items = patch.items
        .map((raw) => {
          const prev = raw?.id ? existingById.get(raw.id) : null;
          const next = cleanItem(prev ? { ...prev, ...raw, unusedMissions: prev.unusedMissions } : (raw && typeof raw === "object" ? { ...raw, unusedMissions: 0 } : raw), ctx);
          if (next && prev) {
            const fields = ["key", "text", "type", "tags", "enabled", "projectId", "author", "source"];
            const edited = fields.some((k) => JSON.stringify(prev[k]) !== JSON.stringify(next[k]));
            if ((next.status === "active" && (edited || prev.status !== "active"))
              || (edited && next.status === "stale" && prev.status === "stale")) resetMemoryAging(next);
          } else if (next) {
            resetMemoryAging(next);
          }
          return next;
        })
        .filter(Boolean);
    }
    s.updatedAt = nowIso();
    save();
    return decorateScope(s);
  }

  function remove(id) {
    const all = load();
    const s = all.find((x) => x.id === id);
    if (!s) bad("memory scope not found", 404);
    if (s.id === "global" || s.builtin) bad("built-in scope cannot be deleted");
    scopes = all.filter((x) => x.id !== id);
    save();
    return { deleted: id };
  }

  // Dedupe-aware write: same key or near-identical text updates existing active entry instead of duplicating.
  // Never silently evicts over MEMORY_SOFT_LIMIT.
  // Storage-level safety net for writes originating from missions. Owner edits remain unrestricted.
  function checkMissionWrite(s, payload) {
    const author = payload.author;
    const kind = typeof author === "string" ? author.toLowerCase() : String(author?.kind || "").toLowerCase();
    const promoted = author && typeof author === "object" && author.name === "Promoted from mission" && payload.source?.missionId;
    if (kind !== "agent" && kind !== "retro" && !promoted) return null;
    const text = String(payload.text || "").trim();
    const problem = memoryProblem(text, { key: payload.key || "" });
    if (problem) bad("Memory from a mission must be a durable, self-contained lesson (" + problem + ")", 422);
    const key = payload.key ? String(payload.key) : "";
    return findDuplicateMemory({ scope: s, text, key, includePending: kind !== "retro", correction: payload.correction === true });
  }

  function isMissionWrite(payload) {
    const author = payload.author;
    const kind = typeof author === "string" ? author.toLowerCase() : String(author?.kind || "").toLowerCase();
    return kind === "agent" || kind === "retro"
      || Boolean(author && typeof author === "object" && author.name === "Promoted from mission" && payload.source?.missionId);
  }

  function appendItem(scopeId, payload = {}) {
    const s = find(scopeId);
    const text = String(payload.text || "").trim().slice(0, 4000);
    if (!text) bad("text is required");
    const missionDup = checkMissionWrite(s, payload);
    if (missionDup) bad("Memory already exists or was previously declined (" + missionDup.kind + ")", 409);
    let key = String(payload.key || "note").trim().slice(0, 80) || "note";
    // A new mission lesson must never overwrite an unrelated entry through append-time deduplication.
    if (isMissionWrite(payload) && !payload.supersedesId) {
      const authorKind = typeof payload.author === "string" ? payload.author.toLowerCase() : String(payload.author?.kind || "").toLowerCase();
      if (authorKind === "agent" && (payload.explicitKey === true || payload.correction === true)
        && (s.items || []).some((it) => ["active", "stale"].includes(it.status || "active")
          && String(it.key || "").toLowerCase() === key.toLowerCase())) {
        bad("Changing existing memory requires owner approval", 409);
      }
      key = uniqueMemoryKey(key, text, (s.items || []).map((it) => it.key));
      payload = { ...payload, key, allowDuplicate: true };
    }
    const keyLow = key.toLowerCase();
    const ctx = { scopeType: s.scopeType, projectId: payload.projectId || s.projectId || null, seeded: false };

    // Handle explicit supersede mode
    if (payload.supersedesId) {
      return supersedeItem(scopeId, payload.supersedesId, payload).item;
    }

    // Dedupe on write against active entries
    const active = (s.items || []).filter((it) => (it.status || "active") === "active");
    const dup = active.find((it) => {
      if (it.key && it.key.toLowerCase() === keyLow && keyLow !== "note") return true;
      return textSimilarity(it.text, text) >= 0.85;
    });

    if (dup && payload.allowDuplicate !== true) {
      dup.text = text;
      if (payload.type && ENTRY_TYPES.has(payload.type)) dup.type = payload.type;
      if (payload.tags) dup.tags = normalizeTags([...(dup.tags || []), ...normalizeTags(payload.tags)]);
      if (payload.author) dup.author = normalizeAuthor(payload.author);
      if (payload.source) dup.source = { ...dup.source, ...normalizeSource(payload.source) };
      if (payload.projectId) dup.projectId = String(payload.projectId).slice(0, 80);
      resetMemoryAging(dup);
      dup.updatedAt = nowIso();
      dup.seeded = false;
      s.updatedAt = dup.updatedAt;
      save();
      appendMemoryEvent({
        event: "update",
        scopeId: s.id,
        entryId: dup.id,
        key: dup.key,
        actor: dup.author?.name || "user",
        missionId: dup.source?.missionId || null,
        detail: "dedupe-update",
      });
      return copy({ ...dup, _deduped: true });
    }

    if (payload.type === "check" && !payload.checkId) payload = { ...payload, checkId: uniqueCheckId(load(), payload.key, text) };
    const next = cleanItem({
      id: uid("mi"),
      key,
      type: payload.type || inferEntryType({ key }, s.scopeType),
      text,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      author: payload.author || { kind: "user", name: "Owner" },
      source: payload.source || null,
      projectId: payload.projectId || s.projectId || null,
      status: "active",
      tags: payload.tags || [],
      lastUsedMissionSeq: missionSeq,
      seeded: false,
      ...(payload.type === "check" ? { checkId: payload.checkId || null, enabled: payload.enabled !== false } : {}),
    }, ctx);

    s.items.push(next);
    s.updatedAt = next.updatedAt;
    save();
    appendMemoryEvent({
      event: "create",
      scopeId: s.id,
      entryId: next.id,
      key: next.key,
      actor: next.author?.name || "user",
      missionId: next.source?.missionId || null,
      detail: next.type,
    });
    return copy(next);
  }

  function updateItem(scopeId, itemId, patch = {}) {
    const s = find(scopeId);
    const it = (s.items || []).find((x) => x.id === itemId);
    if (!it) bad("memory entry not found", 404);
    if (patch.key != null) it.key = String(patch.key).trim().slice(0, 80) || it.key;
    if (patch.text != null) {
      const text = String(patch.text).trim().slice(0, 4000);
      if (!text) bad("text cannot be empty");
      it.text = text;
    }
    if (patch.type != null && ENTRY_TYPES.has(patch.type)) it.type = patch.type;
    if (patch.tags !== undefined) it.tags = normalizeTags(patch.tags);
    if (patch.status != null && ENTRY_STATUSES.has(patch.status)) {
      it.status = patch.status;
      if (patch.status === "active") {
        it.staleReason = null;
        it.supersededBy = null;
      } else if (patch.status === "stale") {
        it.staleReason = patch.staleReason ? String(patch.staleReason).slice(0, 200) : "Marked stale";
      }
    }
    if (it.type === "check" && patch.enabled !== undefined) it.enabled = patch.enabled !== false;
    if (patch.projectId !== undefined) it.projectId = patch.projectId ? String(patch.projectId).slice(0, 80) : null;
    if (patch.author) it.author = normalizeAuthor(patch.author);
    if (patch.source) it.source = { ...it.source, ...normalizeSource(patch.source) };
    const edited = ["key", "text", "type", "tags", "enabled", "projectId", "author", "source"].some((k) => patch[k] != null || (k === "projectId" && patch[k] === null));
    if (patch.status === "active" || (edited && patch.status !== "stale" && patch.status !== "superseded")) resetMemoryAging(it);
    it.updatedAt = nowIso();
    s.updatedAt = it.updatedAt;
    save();
    appendMemoryEvent({
      event: patch.status === "stale" ? "stale" : "update",
      scopeId: s.id,
      entryId: it.id,
      key: it.key,
      actor: patch.actor || it.author?.name || "user",
      detail: patch.staleReason || "patch",
    });
    return copy(it);
  }

  function supersedeItem(scopeId, oldEntryId, payload = {}) {
    const s = find(scopeId);
    const old = (s.items || []).find((x) => x.id === oldEntryId);
    if (!old) bad("entry to supersede not found", 404);
    const authorKind = typeof payload.author === "string" ? payload.author.toLowerCase() : String(payload.author?.kind || "").toLowerCase();
    if (authorKind === "agent") bad("Changing existing memory requires owner approval", 409);
    const text = String(payload.text || "").trim().slice(0, 4000);
    if (!text) bad("replacement text is required");
    const missionDup = checkMissionWrite(s, payload);
    if (missionDup) bad("Memory already exists or was previously declined (" + missionDup.kind + ")", 409);
    const ctx = { scopeType: s.scopeType, projectId: payload.projectId || old.projectId || s.projectId || null, seeded: false };
    const replacement = cleanItem({
      id: uid("mi"),
      key: String(payload.key || old.key).trim().slice(0, 80) || old.key,
      type: payload.type || old.type,
      text,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      author: payload.author || { kind: "user", name: "Owner" },
      source: payload.source || null,
      projectId: payload.projectId || old.projectId || s.projectId || null,
      status: "active",
      tags: payload.tags ? normalizeTags(payload.tags) : old.tags,
      unusedMissions: 0,
      lastUsedMissionSeq: missionSeq,
      seeded: false,
    }, ctx);
    old.status = "superseded";
    old.supersededBy = replacement.id;
    old.updatedAt = replacement.updatedAt;
    s.items.push(replacement);
    s.updatedAt = replacement.updatedAt;
    save();
    appendMemoryEvent({
      event: "supersede",
      scopeId: s.id,
      entryId: old.id,
      key: old.key,
      actor: replacement.author?.name || "user",
      missionId: replacement.source?.missionId || null,
      detail: "supersededBy=" + replacement.id,
    });
    return { superseded: copy(old), item: copy(replacement) };
  }

  function removeItem(scopeId, itemId) {
    const s = find(scopeId);
    const target = s.items.find((x) => x.id === itemId);
    if (target && target.type === "check" && target.defaultCheck) {
      // Keep a hidden tombstone so the deleted default is not seeded again after a restart.
      target.removed = true;
      target.enabled = false;
      target.updatedAt = nowIso();
      s.updatedAt = target.updatedAt;
      save();
      return { deleted: itemId, scope: decorateScope(s) };
    }
    const before = s.items.length;
    s.items = s.items.filter((x) => x.id !== itemId);
    if (s.items.length === before) bad("memory entry not found", 404);
    s.updatedAt = nowIso();
    save();
    return { deleted: itemId, scope: decorateScope(s) };
  }

  function recordUse(entryId, { missionId = null, actor = null } = {}) {
    const all = load();
    for (const s of all) {
      const it = (s.items || []).find((x) => x.id === entryId);
      if (!it) continue;
      it.useCount = (Number(it.useCount || 0) || 0) + 1;
      it.unusedMissions = 0;
      it.lastUsedAt = nowIso();
      it.lastUsedMissionSeq = missionSeq;
      save();
      appendMemoryEvent({
        event: "use",
        scopeId: s.id,
        entryId: it.id,
        key: it.key,
        actor: actor || "agent",
        missionId,
      });
      return { scope: s, item: it };
    }
    return null;
  }

  function resetMemoryAging(it) {
    it.unusedMissions = 0;
    it.lastUsedMissionSeq = missionSeq;
  }

  // Automatic prompt injection is not a use: prompts can include unrelated padding entries.
  // Only an explicit memory read, an edit or reactivation resets an entry's aging counter.
  function recordMissionCompleted(missionId = null, context = null) {
    const all = load();
    missionSeq += 1;
    let staled = 0;
    const mission = context?.mission || null;
    const projects = Array.isArray(context?.projects) ? context.projects : [];
    const projectIds = new Set((Array.isArray(mission?.projectIds) ? mission.projectIds : []).map(String));
    const missionScopes = new Set();
    if (mission?.projectScopeId) {
      missionScopes.add(String(mission.projectScopeId));
      // Explicit project IDs win. Infer a project only when the scope identifies exactly one.
      if (!projectIds.size) {
        const inferred = new Set(projects.filter((p) => p?.memoryScopeId === mission.projectScopeId).map((p) => String(p.id)));
        const direct = all.find((s) => s.id === mission.projectScopeId);
        if (direct?.projectId) inferred.add(String(direct.projectId));
        if (inferred.size === 1) projectIds.add([...inferred][0]);
      }
    }
    for (const p of projects) {
      if (p?.memoryScopeId && projectIds.has(String(p.id))) missionScopes.add(String(p.memoryScopeId));
    }
    const contextScopes = new Set((context?.scopeIds || []).map(String));

    if (mission) {
      for (const s of all) {
        if (s.id === "global" || s.scopeType === "global" || s.scopeType === "handbook") continue;
        const bindings = new Set(projects.filter((p) => p?.memoryScopeId === s.id).map((p) => String(p.id)));
        if (s.projectId) bindings.add(String(s.projectId));
        for (const it of s.items || []) {
          if (it.status !== "active" || it.seeded || PERMANENT_MEMORY_TYPES.has(it.type)) continue;

          let counts;
          const projectBound = bindings.size > 0 || Boolean(it.projectId);
          if (bindings.size) {
            counts = missionScopes.has(String(s.id)) || [...bindings].some((id) => projectIds.has(id));
            if (s.scopeType === "domain") counts = counts && contextScopes.has(String(s.id));
          } else if (it.projectId) {
            counts = projectIds.has(String(it.projectId));
            if (s.scopeType === "domain") counts = counts && contextScopes.has(String(s.id));
          } else {
            counts = missionScopes.has(String(s.id)) || contextScopes.has(String(s.id));
          }
          if (!counts) continue;

          it.unusedMissions = (Number(it.unusedMissions) || 0) + 1;
          if (it.unusedMissions >= MEMORY_STALE_MISSIONS) {
            it.status = "stale";
            const detail = projectBound || (s.scopeType === "project" && missionScopes.has(String(s.id)))
              ? "completed missions of this project"
              : "completed missions that had this memory scope in context";
            it.staleReason = "Not read for " + it.unusedMissions + " " + detail;
            it.updatedAt = nowIso();
            staled++;
            appendMemoryEvent({
              event: "stale",
              scopeId: s.id,
              entryId: it.id,
              key: it.key,
              actor: "hygiene",
              missionId,
              detail: it.staleReason,
            });
          }
        }
      }
    }
    save();
    return { missionSeq, staled };
  }

  function search(opts = {}) {
    const all = load();
    const hits = searchIndex.search(all, version, opts);
    const includeMeta = opts.includeMeta === true;
    return {
      engine: searchIndex.engineName(),
      results: hits.map((h) => ({
        scopeId: h.scopeId,
        scopeName: h.scopeName,
        scopeType: h.scopeType,
        score: h.score,
        entry: includeMeta ? copy(h.item) : stripEntryMeta(h.item),
      })),
    };
  }

  function readEntry(entryId, { allowedScopeIds = null, includeMeta = false, trackUse = true, missionId = null, actor = null } = {}) {
    const all = load();
    const allowedSet = Array.isArray(allowedScopeIds) ? new Set(allowedScopeIds) : null;
    for (const s of all) {
      const it = (s.items || []).find((x) => x.id === entryId);
      if (!it) continue;
      if (allowedSet && !allowedSet.has(s.id)) bad("access denied to memory scope " + s.id, 403);
      if (trackUse) recordUse(it.id, { missionId, actor });
      return {
        scopeId: s.id,
        scopeName: s.name,
        scopeType: s.scopeType,
        entry: includeMeta ? copy(it) : stripEntryMeta(it),
      };
    }
    bad("memory entry not found", 404);
  }

  function getHandbooksForRole(role) {
    const r = String(role || "").trim().toLowerCase();
    if (!r) return [];
    return load()
      .filter((s) => s.scopeType === "handbook" && String(s.role || "").toLowerCase() === r)
      .map(decorateScope);
  }

  function findMatchingDomainScopes(filePaths = []) {
    const paths = (Array.isArray(filePaths) ? filePaths : []).map((p) => String(p || "").replace(/^\.\//, "")).filter(Boolean);
    if (!paths.length) return [];
    const matched = [];
    for (const s of load()) {
      if (s.scopeType !== "domain" || !Array.isArray(s.fileGlobs) || !s.fileGlobs.length) continue;
      const regs = s.fileGlobs.map(globToRegex).filter(Boolean);
      if (paths.some((p) => regs.some((rx) => rx.test(p)))) matched.push(decorateScope(s));
    }
    return matched;
  }

  function promoteFromMission(body = {}) {
    const missionId = String(body.missionId || "").trim();
    const targetScopeId = String(body.targetScopeId || "").trim();
    if (!missionId) bad("missionId is required");
    if (!targetScopeId) bad("targetScopeId is required");
    const target = find(targetScopeId);
    if (!["project", "global", "domain", "handbook"].includes(target.scopeType)) {
      bad("invalid promote target scope");
    }
    let text = String(body.text || "").trim();
    let category = body.category || body.key || null;
    if (missions?.findBlackboardEntry) {
      const found = missions.findBlackboardEntry({
        missionId,
        category: body.category,
        entryId: body.entryId,
        text,
      });
      text = found.text || text;
      category = found.category || category;
    }
    if (!text) bad("blackboard entry text is required");
    const typeMap = { decisions: "decision", contracts: "contract", findings: "fact", lessons: "fact" };
    let key = memoryKey(text, body.key || category);
    const problem = memoryProblem(text, { key: body.key || "" });
    if (problem) bad("Only durable, self-contained lessons can be promoted to memory (" + problem + ")", 422);
    const dup = findDuplicateMemory({ scope: target, text, key });
    if (dup) bad("Memory already exists or was previously declined (" + dup.kind + ")", 409);
    if ((target.items || []).some((it) => String(it.key || "").toLowerCase() === key.toLowerCase())) {
      if (hasExplicitMemoryKey(body.key, text)) {
        bad("The key " + key + " is already used. Promote with a different key or edit the existing entry.", 409);
      }
      key = uniqueMemoryKey(key, text, (target.items || []).map((it) => it.key));
    }
    const itemWritten = appendItem(targetScopeId, {
      key,
      type: body.type || typeMap[category] || "fact",
      text,
      author: { kind: "user", name: "Promoted from mission" },
      source: { missionId, prUrl: body.prUrl || null },
      projectId: target.projectId || body.projectId || null,
      tags: body.tags || [category || "promoted"].filter(Boolean),
    });
    if (missions?.notePromotion) {
      missions.notePromotion(missionId, { category, text, targetScopeId });
    }
    return { ok: true, scope: get(targetScopeId), item: itemWritten };
  }

  function getEvents(opts = {}) {
    return readMemoryEvents(opts);
  }

  return {
    setMissions,
    list,
    get,
    create,
    update,
    remove,
    appendItem,
    updateItem,
    supersedeItem,
    removeItem,
    recordUse,
    recordMissionCompleted,
    search,
    readEntry,
    getHandbooksForRole,
    findMatchingDomainScopes,
    promoteFromMission,
    getEvents,
  };
}

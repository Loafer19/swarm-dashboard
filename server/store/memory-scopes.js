// Layered memory scopes: global, project, and domain bases persisted in SWARM_DATA_DIR.
// Mission blackboards stay on the mission record; promote copies an entry into a durable scope.
import crypto from "node:crypto";
import { readJson, writeJson } from "./data-dir.js";

const FILE = "memory-scopes.json";
const SCOPE_TYPES = new Set(["global", "project", "domain"]);
const CREATABLE = new Set(["project", "domain"]);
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

function cleanItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const text = String(raw.text || "").trim().slice(0, 2000);
  if (!text) return null;
  return {
    id: String(raw.id || uid("mi")).slice(0, 80),
    key: String(raw.key || "note").trim().slice(0, 80) || "note",
    text,
    updatedAt: raw.updatedAt || nowIso(),
  };
}

function item(key, text) {
  return { id: "mi_" + key, key, text, updatedAt: SEED_AT };
}

function globalScope() {
  return {
    id: "global",
    name: "Global Memory",
    scopeType: "global",
    description: "User-wide coding rules, CI expectations, tone, and boundaries.",
    builtin: true,
    items: [
      item("rules", "Prefer small, reviewable changes that match the surrounding module style and ESM imports."),
      item("ci", "Run the project build and the relevant smoke checks before calling the work done."),
      item("tone", "Be concise. State what changed, why, and how it was verified."),
      item("boundaries", "Do not commit, push, or read secrets unless the mission explicitly asks for that."),
    ],
    createdAt: SEED_AT,
    updatedAt: SEED_AT,
  };
}

function defaultScopes() {
  return [
    globalScope(),
    {
      id: "project-swarm-dashboard",
      name: "swarm-dashboard",
      scopeType: "project",
      description: "Architecture, API contracts, build notes, and gotchas for this repo.",
      builtin: false,
      items: [
        item("architecture", "ESM server lives under server/. React UI lives under web/src/. Routes mount from server/routes/index.js."),
        item("persistence", "JSON state is stored in SWARM_DATA_DIR through readJson and writeJson in server/store/data-dir.js."),
        item("contracts", "Mission and playbook routes return the resource on success and { error } with e.status on failure."),
        item("gotcha", "The demo adapter simulates runs. Paperclip and the local CLI dispatch real tasks."),
      ],
      createdAt: SEED_AT,
      updatedAt: SEED_AT,
    },
    {
      id: "domain-ui",
      name: "UI / Design System",
      scopeType: "domain",
      description: "Visual rules for the swarm dashboard surfaces.",
      builtin: false,
      items: [
        item("tokens", "Style with the theme tokens (--surface, --border, --accent) and the existing mono labels."),
        item("verify", "After a layout change, exercise the affected flow. A single screenshot is not enough."),
      ],
      createdAt: SEED_AT,
      updatedAt: SEED_AT,
    },
    {
      id: "domain-qa",
      name: "QA & Review Checklist",
      scopeType: "domain",
      description: "Narrow review base for tests, regressions, and empty states.",
      builtin: false,
      items: [
        item("checklist", "Check the empty, error, and active states of any surface you touch."),
        item("honesty", "Do not claim a check passed unless it actually ran."),
      ],
      createdAt: SEED_AT,
      updatedAt: SEED_AT,
    },
  ];
}

function normalizeScope(raw) {
  if (!raw || typeof raw !== "object") return null;
  const scopeType = SCOPE_TYPES.has(raw.scopeType) ? raw.scopeType : null;
  if (!scopeType) return null;
  const id = String(raw.id || uid("scope")).slice(0, 80);
  return {
    id,
    name: String(raw.name || id).trim().slice(0, 80) || id,
    scopeType,
    description: String(raw.description || "").slice(0, 400),
    builtin: raw.builtin === true || id === "global",
    items: (Array.isArray(raw.items) ? raw.items : []).map(cleanItem).filter(Boolean).slice(0, 200),
    createdAt: raw.createdAt || nowIso(),
    updatedAt: raw.updatedAt || raw.createdAt || nowIso(),
  };
}

export function createMemoryScopes() {
  let scopes = null;
  let missions = null;

  function setMissions(next) {
    missions = next || null;
  }

  function load() {
    if (scopes) return scopes;
    const raw = readJson(FILE, null);
    const stored = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.scopes) ? raw.scopes : null);
    if (!stored) {
      scopes = defaultScopes();
      save();
      return scopes;
    }
    scopes = stored.map(normalizeScope).filter(Boolean);
    if (!scopes.some((s) => s.id === "global")) {
      scopes.unshift(globalScope());
      save();
    }
    return scopes;
  }

  function save() {
    writeJson(FILE, { version: 1, scopes: scopes || [] });
  }

  function find(id) {
    const s = load().find((x) => x.id === id);
    if (!s) bad("memory scope not found", 404);
    return s;
  }

  function list() {
    return load().map(copy);
  }

  function get(id) {
    return copy(find(id));
  }

  function create(payload = {}) {
    const scopeType = String(payload.scopeType || "").trim();
    if (!CREATABLE.has(scopeType)) bad("scopeType must be project or domain");
    const name = String(payload.name || "").trim().slice(0, 80);
    if (!name) bad("name is required");
    const s = normalizeScope({
      id: payload.id || uid("scope"),
      name,
      scopeType,
      description: payload.description || "",
      builtin: false,
      items: Array.isArray(payload.items) ? payload.items : [],
      createdAt: nowIso(),
      updatedAt: nowIso(),
    });
    if (!s) bad("invalid scope");
    if (load().some((x) => x.id === s.id)) bad("scope id already exists", 409);
    load().push(s);
    save();
    return copy(s);
  }

  function update(id, patch = {}) {
    const s = find(id);
    if (patch.name != null) {
      const name = String(patch.name).trim().slice(0, 80);
      if (!name) bad("name is required");
      s.name = name;
    }
    if (patch.description != null) s.description = String(patch.description).slice(0, 400);
    if (patch.scopeType != null && s.id !== "global") {
      const scopeType = String(patch.scopeType).trim();
      if (!CREATABLE.has(scopeType)) bad("scopeType must be project or domain");
      s.scopeType = scopeType;
    }
    if (Array.isArray(patch.items)) {
      s.items = patch.items.map(cleanItem).filter(Boolean).slice(0, 200);
    }
    s.updatedAt = nowIso();
    save();
    return copy(s);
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

  function appendItem(scopeId, payload = {}) {
    const s = find(scopeId);
    const text = String(payload.text || "").trim().slice(0, 2000);
    if (!text) bad("text is required");
    const next = {
      id: uid("mi"),
      key: String(payload.key || "note").trim().slice(0, 80) || "note",
      text,
      updatedAt: nowIso(),
    };
    s.items.push(next);
    if (s.items.length > 200) s.items = s.items.slice(-200);
    s.updatedAt = nowIso();
    save();
    return copy(next);
  }

  function promoteFromMission(body = {}) {
    const missionId = String(body.missionId || "").trim();
    const targetScopeId = String(body.targetScopeId || "").trim();
    if (!missionId) bad("missionId is required");
    if (!targetScopeId) bad("targetScopeId is required");
    const target = find(targetScopeId);
    if (target.scopeType !== "project" && target.scopeType !== "global") {
      bad("promote target must be a project or global scope");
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
    const itemWritten = appendItem(targetScopeId, { key: body.key || category || "promoted", text });
    if (missions?.notePromotion) {
      missions.notePromotion(missionId, { category, text, targetScopeId });
    }
    return { ok: true, scope: get(targetScopeId), item: itemWritten };
  }

  return { setMissions, list, get, create, update, remove, appendItem, promoteFromMission };
}

// Unified Swarm roles registry: single source of truth for role metadata,
// base behaviour type (code / review / research / test), default model tier,
// icon & colour, and linked role handbook in Memory scopes.
import { readJson, writeJson } from "./data-dir.js";

const FILE = "roles.json";
const SEED_AT = "2026-12-30T00:00:00.000Z";

export const BASE_TYPES = [
  { id: "code", label: "Writes code", short: "Code" },
  { id: "review", label: "Reviews", short: "Review" },
  { id: "research", label: "Researches", short: "Research" },
  { id: "test", label: "Tests", short: "Test" },
];
export const BASE_TYPE_IDS = new Set(BASE_TYPES.map((t) => t.id));

export const MODEL_TIERS = new Set(["fast", "balanced", "reasoning"]);

export const ROLE_ICONS = [
  "code", "eye", "search", "check-circle", "compass", "crown",
  "layers", "cpu", "server", "layout", "map", "shield",
  "wrench", "terminal", "bot", "bug", "database", "sparkles", "git-branch",
];
const ICON_SET = new Set(ROLE_ICONS);

export const ROLE_COLORS = [
  "#38bdf8", "#a78bfa", "#34d399", "#f59e0b", "#f472b6",
  "#fb923c", "#c084fc", "#60a5fa", "#22d3ee", "#fb7185",
  "#818cf8", "#facc15",
];

function bad(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  throw e;
}

function copy(v) {
  return JSON.parse(JSON.stringify(v));
}

const nowIso = () => new Date().toISOString();

export function slugifyRole(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

export function inferBaseType(roleId) {
  const r = slugifyRole(roleId);
  if (/review|audit|watchdog|critic|guard/.test(r)) return "review";
  if (/qa|test|verif|check/.test(r)) return "test";
  if (/research|architect|supervisor|lead|plan|design|analyst|strateg|coord|orchestr|doc/.test(r)) return "research";
  return "code";
}

export function inferModelTier(roleId, baseType) {
  const r = slugifyRole(roleId);
  if (/supervisor|architect|lead|planner|watchdog/.test(r)) return "reasoning";
  if (baseType === "test" || /qa|verifier|test/.test(r)) return "fast";
  return "balanced";
}

export function inferIcon(roleId, baseType) {
  const r = slugifyRole(roleId);
  if (r.includes("backend") || r.includes("api") || r.includes("server")) return "server";
  if (r.includes("frontend") || r.includes("ui") || r.includes("web")) return "layout";
  if (r.includes("architect")) return "compass";
  if (r.includes("supervisor")) return "crown";
  if (r.includes("lead")) return "layers";
  if (r.includes("plan")) return "map";
  if (r.includes("watch") || r.includes("sec")) return "shield";
  if (r.includes("data") || r.includes("db")) return "database";
  if (r.includes("bug")) return "bug";
  if (baseType === "review") return "eye";
  if (baseType === "test") return "check-circle";
  if (baseType === "research") return "search";
  return "wrench";
}

function titleFromSlug(slug) {
  return String(slug || "role")
    .split(/[-_]+/)
    .filter(Boolean)
    .map((p) => (p.length <= 2 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1)))
    .join(" ")
    .slice(0, 60) || "Role";
}

function colorForSlug(slug) {
  let h = 0;
  for (let i = 0; i < slug.length; i++) h = (h * 31 + slug.charCodeAt(i)) >>> 0;
  return ROLE_COLORS[h % ROLE_COLORS.length];
}

function seedRole(id, name, icon, color, modelTier, baseType, description) {
  return {
    id,
    name,
    icon,
    color,
    modelTier,
    baseType,
    description: description || "",
    builtin: true,
    createdAt: SEED_AT,
    updatedAt: SEED_AT,
  };
}

export function defaultRoles() {
  return [
    seedRole("coder", "Coder", "code", "#38bdf8", "balanced", "code", "Implements features and fixes in code."),
    seedRole("reviewer", "Reviewer", "eye", "#a78bfa", "balanced", "review", "Reviews diffs, contracts, and edge cases."),
    seedRole("researcher", "Researcher", "search", "#34d399", "balanced", "research", "Investigates codebase, docs, and options."),
    seedRole("qa", "QA", "check-circle", "#f59e0b", "fast", "test", "Runs verification, edge-case checks, and tests."),
    seedRole("architect", "Architect", "compass", "#f472b6", "reasoning", "research", "Designs system structure and partitions work."),
    seedRole("supervisor", "Supervisor", "crown", "#fb923c", "reasoning", "research", "Directs mission execution and delegates subtasks."),
    seedRole("lead", "Lead", "layers", "#c084fc", "reasoning", "research", "Coordinates a domain branch and its workers."),
    seedRole("worker", "Worker", "cpu", "#60a5fa", "balanced", "code", "General-purpose implementation worker."),
    seedRole("backend", "Backend", "server", "#22d3ee", "balanced", "code", "Builds server routes, stores, and APIs."),
    seedRole("frontend", "Frontend", "layout", "#fb7185", "balanced", "code", "Builds UI views, interactions, and styles."),
    seedRole("planner", "Planner", "map", "#818cf8", "reasoning", "research", "Breaks goals into milestones and task plans."),
    seedRole("watchdog", "Watchdog", "shield", "#facc15", "reasoning", "review", "Monitors quality, stability, and regressions."),
  ];
}

// Resolve a worker's base behaviour type cleanly, working for both new workers
// (with stored w.baseType) and historical workers (without w.baseType).
export function workerBaseType(workerOrRole, rolesStore = null) {
  if (!workerOrRole) return "code";
  if (typeof workerOrRole === "object") {
    if (workerOrRole.baseType && BASE_TYPE_IDS.has(workerOrRole.baseType)) return workerOrRole.baseType;
    return workerBaseType(workerOrRole.role, rolesStore);
  }
  const slug = slugifyRole(workerOrRole);
  if (!slug) return "code";
  if (rolesStore?.resolve) {
    const hit = rolesStore.resolve(slug);
    if (hit && BASE_TYPE_IDS.has(hit.baseType)) return hit.baseType;
  }
  return inferBaseType(slug);
}

function cleanColor(raw, fallback) {
  const s = String(raw || "").trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s) || /^#[0-9a-fA-F]{3}$/.test(s)) return s;
  return fallback || ROLE_COLORS[0];
}

function cleanRole(raw, existing = null) {
  const name = String(raw?.name ?? existing?.name ?? "").trim().slice(0, 60);
  if (!name) bad("name is required");
  const id = existing ? existing.id : slugifyRole(raw?.id || name);
  if (!id) bad("role id must contain letters or digits");
  const baseType = String(raw?.baseType ?? existing?.baseType ?? inferBaseType(id)).trim().toLowerCase();
  if (!BASE_TYPE_IDS.has(baseType)) bad("baseType must be one of: code, review, research, test");
  const rawTier = String(raw?.modelTier ?? existing?.modelTier ?? inferModelTier(id, baseType)).trim().toLowerCase();
  if (!MODEL_TIERS.has(rawTier)) bad("modelTier must be one of: fast, balanced, reasoning");
  const rawIcon = String(raw?.icon ?? existing?.icon ?? inferIcon(id, baseType)).trim().toLowerCase();
  const icon = ICON_SET.has(rawIcon) ? rawIcon : inferIcon(id, baseType);
  const color = cleanColor(raw?.color ?? existing?.color, colorForSlug(id));
  const description = String(raw?.description ?? existing?.description ?? "").trim().slice(0, 240);
  const now = nowIso();
  return {
    id,
    name,
    icon,
    color,
    modelTier: rawTier,
    baseType,
    description,
    builtin: Boolean(existing?.builtin),
    ...(existing?.migrated ? { migrated: true } : {}),
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
}

export function createRoles({ memoryScopes = null } = {}) {
  let roles = null;

  function load() {
    if (roles) return roles;
    const saved = readJson(FILE, null);
    const list = Array.isArray(saved?.roles) ? saved.roles : (Array.isArray(saved) ? saved : []);
    if (!list.length) {
      roles = defaultRoles();
      save();
      return roles;
    }
    const byId = new Map();
    for (const r of list) {
      if (!r || !r.id) continue;
      const slug = slugifyRole(r.id);
      if (!slug) continue;
      const bt = BASE_TYPE_IDS.has(r.baseType) ? r.baseType : inferBaseType(slug);
      const tier = MODEL_TIERS.has(r.modelTier) ? r.modelTier : inferModelTier(slug, bt);
      const icon = ICON_SET.has(r.icon) ? r.icon : inferIcon(slug, bt);
      byId.set(slug, {
        id: slug,
        name: String(r.name || titleFromSlug(slug)).slice(0, 60),
        icon,
        color: cleanColor(r.color, colorForSlug(slug)),
        modelTier: tier,
        baseType: bt,
        description: String(r.description || "").slice(0, 240),
        builtin: Boolean(r.builtin),
        ...(r.migrated ? { migrated: true } : {}),
        createdAt: r.createdAt || SEED_AT,
        updatedAt: r.updatedAt || SEED_AT,
      });
    }
    let changed = false;
    for (const d of defaultRoles()) {
      if (!byId.has(d.id)) {
        byId.set(d.id, d);
        changed = true;
      }
    }
    roles = [...byId.values()];
    if (changed) save();
    return roles;
  }

  function save() {
    writeJson(FILE, { version: 1, roles });
  }

  function handbookFor(roleId) {
    if (!memoryScopes?.list) return null;
    const slug = slugifyRole(roleId);
    if (!slug) return null;
    const scopes = memoryScopes.list({ scopeType: "handbook" }) || [];
    return scopes.find((s) => slugifyRole(s.role) === slug)
      || scopes.find((s) => s.id === "handbook-" + slug)
      || null;
  }

  function baseChecksCountFor(baseType, roleId) {
    // Code-writing roles inherit the base self-checks stored in Coder Handbook.
    if (baseType !== "code" || roleId === "coder") return { count: 0, from: null };
    const coderHb = handbookFor("coder");
    if (!coderHb) return { count: 0, from: null };
    const count = (coderHb.items || []).filter((it) => (it.status || "active") === "active" && it.type === "check").length;
    return { count, from: count > 0 ? "coder" : null };
  }

  function decorate(r) {
    const out = copy(r);
    const hb = handbookFor(r.id);
    const ownActive = hb ? (hb.items || []).filter((it) => (it.status || "active") === "active") : [];
    const ownChecks = ownActive.filter((it) => it.type === "check").length;
    const inherited = baseChecksCountFor(r.baseType, r.id);
    out.handbookScopeId = hb ? hb.id : null;
    out.handbookStepCount = ownActive.filter((it) => it.type !== "check").length;
    out.ownCheckCount = ownChecks;
    out.inheritedCheckCount = inherited.count;
    out.inheritedFromRole = inherited.from;
    out.checkCount = ownChecks + inherited.count;
    return out;
  }

  function list() {
    return load().map(decorate);
  }

  function resolve(roleOrName) {
    if (!roleOrName) return null;
    const all = load();
    const raw = String(roleOrName).trim().toLowerCase();
    if (!raw) return null;
    const slug = slugifyRole(raw);
    const hit = all.find((r) => r.id === slug)
      || all.find((r) => r.name.trim().toLowerCase() === raw);
    return hit ? decorate(hit) : null;
  }

  function get(id) {
    const hit = resolve(id);
    if (!hit) bad("role not found", 404);
    return hit;
  }

  function ensureHandbook(roleId) {
    const role = get(roleId);
    if (!memoryScopes) bad("memory scopes store unavailable", 500);
    const existing = handbookFor(role.id);
    if (existing) return existing;
    return memoryScopes.create({
      id: "handbook-" + role.id,
      name: role.name + " Handbook",
      scopeType: "handbook",
      role: role.id,
      description: "Procedure and self-checks for the " + role.name + " role.",
    });
  }

  function create(body) {
    const all = load();
    const next = cleanRole(body, null);
    if (all.some((r) => r.id === next.id)) {
      bad("role '" + next.id + "' already exists", 409);
    }
    all.push(next);
    save();
    if (body?.createHandbook && memoryScopes) {
      ensureHandbook(next.id);
    }
    return decorate(next);
  }

  function update(id, patch) {
    const all = load();
    const slug = slugifyRole(id);
    const idx = all.findIndex((r) => r.id === slug);
    if (idx < 0) bad("role not found", 404);
    const next = cleanRole(patch, all[idx]);
    all[idx] = next;
    save();
    return decorate(next);
  }

  function remove(id) {
    const all = load();
    const slug = slugifyRole(id);
    const hit = all.find((r) => r.id === slug);
    if (!hit) bad("role not found", 404);
    if (hit.builtin) bad("built-in role cannot be deleted");
    roles = all.filter((r) => r.id !== slug);
    save();
    return { deleted: slug };
  }

  // Idempotent, deploy-overlap-safe migration of existing free-text roles from
  // topologies, local agents, and handbook scopes. Writes ONLY when something
  // actually changed; deterministic slugs ensure concurrent startups agree.
  function migrate({ topologies = null, localCli = null, memoryScopes: scopesStore = null } = {}) {
    const all = load();
    const byId = new Map(all.map((r) => [r.id, r]));
    let rolesDirty = false;
    const summary = { addedRoles: [], normalizedTopologies: 0, normalizedAgents: 0, normalizedHandbooks: 0 };

    function ensureRole(rawRole) {
      const slug = slugifyRole(rawRole);
      if (!slug) return null;
      if (byId.has(slug)) return slug;
      const bt = inferBaseType(slug);
      const tier = inferModelTier(slug, bt);
      const created = {
        id: slug,
        name: titleFromSlug(slug),
        icon: inferIcon(slug, bt),
        color: colorForSlug(slug),
        modelTier: tier,
        baseType: bt,
        description: "Migrated from existing free-text role.",
        builtin: false,
        migrated: true,
        createdAt: SEED_AT,
        updatedAt: SEED_AT,
      };
      all.push(created);
      byId.set(slug, created);
      rolesDirty = true;
      summary.addedRoles.push(slug);
      return slug;
    }

    // 1. Handbooks first (preserves any custom role handbooks)
    const ms = scopesStore || memoryScopes;
    if (ms?.list) {
      const handbooks = ms.list({ scopeType: "handbook" }) || [];
      for (const hb of handbooks) {
        if (!hb.role) continue;
        const slug = ensureRole(hb.role);
        if (slug && hb.role !== slug && typeof ms.update === "function") {
          ms.update(hb.id, { role: slug });
          summary.normalizedHandbooks += 1;
        }
      }
    }

    // 2. Topologies (agent nodes)
    if (topologies?.list && topologies?.update) {
      const topos = topologies.list() || [];
      for (const topo of topos) {
        let topoChanged = false;
        const nextNodes = (topo.nodes || []).map((n) => {
          if (n.kind !== "agent") return n;
          const fallback = topo.headNodeId === n.id ? "supervisor" : "worker";
          const slug = ensureRole(n.role) || fallback;
          if (n.role !== slug) {
            topoChanged = true;
            return { ...n, role: slug };
          }
          return n;
        });
        if (topoChanged) {
          topologies.update(topo.id, { nodes: nextNodes });
          summary.normalizedTopologies += 1;
        }
      }
    }

    // 3. Local CLI agents
    if (localCli?.listAgents && localCli?.updateAgent) {
      const agentList = localCli.listAgents() || [];
      for (const ag of agentList) {
        const slug = ensureRole(ag.role) || "worker";
        if (ag.role !== slug) {
          try {
            localCli.updateAgent(ag.id, { role: slug });
            summary.normalizedAgents += 1;
          } catch { /* ignore invalid agent records during startup */ }
        }
      }
    }

    if (rolesDirty) save();
    return summary;
  }

  return {
    list,
    get,
    resolve,
    create,
    update,
    remove,
    ensureHandbook,
    handbookFor,
    migrate,
    baseTypeOf: (w) => workerBaseType(w, { resolve }),
  };
}

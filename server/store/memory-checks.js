// Self-check items stored as memory entries of type "check".
// A check belongs to the scope it is stored in:
// - role handbook (defaults live in the Coder Handbook): applies to every coding task
// - project memory: applies to missions of that project
// - domain memory: applies only when the task touches files matching the domain's fileGlobs
// Worker and reviewer receive the same resolved list (see resolveChecks).

export const DEFAULT_CHECKS = [
  { id: "goal", label: "Goal & acceptance criteria", hint: "every acceptance criterion and existing contract/convention is met (ids, enums, directions, graph edges)" },
  { id: "scope", label: "Diff scoped, no stray files", hint: "only files the task needs; no debug code, temp files, lock files or unrelated edits" },
  { id: "edge", label: "Error, restart & lifecycle paths", hint: "startup order, restart/reload, disconnect/reconnect, shutdown, corrupt or missing input" },
  { id: "security", label: "Security", hint: "auth, input validation, secrets, SSRF/injection incl. encoded forms" },
  { id: "checks", label: "Checks run on the real path", hint: "tests or light checks actually ran and exercise the changed behaviour, not a simplified model of it" },
  { id: "config", label: "Config & deploy", hint: "compose/env/service files still valid for real values (n.a. if untouched)" },
  { id: "ui", label: "UI at desktop and 390px", hint: "UI changes checked in a browser at desktop and 390px, incl. state after actions (n.a. if no UI change)" },
];

export const CHECK_SOFT_CAP = 12;

const DEFAULT_ORDER = new Map(DEFAULT_CHECKS.map((d, i) => [d.id, i]));
const SCOPE_RANK = { handbook: 0, global: 1, project: 2, domain: 3 };

const CYR = { "а": "a", "б": "b", "в": "v", "г": "h", "ґ": "g", "д": "d", "е": "e", "є": "ie", "ж": "zh", "з": "z", "и": "y", "і": "i", "ї": "i", "й": "i", "к": "k", "л": "l", "м": "m", "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u", "ф": "f", "х": "kh", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "shch", "ь": "", "ю": "iu", "я": "ia", "ы": "y", "э": "e", "ъ": "", "ё": "e" };

export function slugCheckId(text) {
  const latin = String(text || "").toLowerCase().replace(/[\u0400-\u04ff]/g, (ch) => (ch in CYR ? CYR[ch] : ""));
  return latin.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/g, "") || "check";
}

// Report id for a new check: its key when it is a real key, else a slug of the text. Unique across memory.
export function uniqueCheckId(scopes, key, text) {
  const k = String(key || "").trim().toLowerCase();
  const base = k && k !== "note" && k !== "check" ? slugCheckId(k) : slugCheckId(String(text || "").split(/\s+/).slice(0, 4).join(" "));
  const used = new Set();
  for (const s of scopes || []) for (const it of s.items || []) if (it.type === "check" && it.checkId) used.add(it.checkId);
  for (const d of DEFAULT_CHECKS) used.add(d.id);
  if (!used.has(base)) return base;
  for (let n = 2; n < 100; n++) if (!used.has(base + "-" + n)) return base + "-" + n;
  return base + "-" + Date.now().toString(36);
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

export function filesMatchGlobs(files, globs) {
  const regs = (globs || []).map(globToRegex).filter(Boolean);
  return (files || []).some((f) => {
    const p = String(f || "").replace(/^\.\//, "");
    return p && regs.some((rx) => rx.test(p));
  });
}

function isLiveCheck(it) {
  return it && it.type === "check" && !it.removed && (it.status || "active") === "active" && it.enabled !== false;
}

function checkView(scope, it) {
  return {
    id: it.checkId || it.key,
    entryId: it.id,
    text: it.text,
    scopeId: scope.id,
    scopeName: scope.name,
    scopeType: scope.scopeType,
    defaultCheck: it.defaultCheck === true,
    fileGlobs: scope.scopeType === "domain" ? (scope.fileGlobs || []) : [],
    createdAt: it.createdAt || null,
  };
}

function orderChecks(list) {
  return list.slice().sort((a, b) => {
    const ra = SCOPE_RANK[a.scopeType] ?? 4;
    const rb = SCOPE_RANK[b.scopeType] ?? 4;
    if (ra !== rb) return ra - rb;
    const da = a.defaultCheck ? DEFAULT_ORDER.get(a.id) ?? 99 : 100;
    const db = b.defaultCheck ? DEFAULT_ORDER.get(b.id) ?? 99 : 100;
    if (da !== db) return da - db;
    if (a.scopeId !== b.scopeId) return String(a.scopeId).localeCompare(String(b.scopeId));
    return String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || String(a.entryId).localeCompare(String(b.entryId));
  });
}

function dedupeById(list) {
  const seen = new Set();
  const out = [];
  for (const c of list) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    out.push(c);
  }
  return out;
}

// Resolve the checks for one task.
// scopes: all memory scopes (decorated or raw).
// projectScopeIds: project memory scopes of the mission/run.
// files: changed files, when known (after the work).
// hints: file paths mentioned in the goal / task prompt (before the work).
// Domain rule:
// - domain matches files or hints -> required
// - files unknown and no hint matched any domain -> domain checks are CONDITIONAL ("only if you touch <globs>")
// - files known and domain not matched -> not applied
// Soft cap: the first CHECK_SOFT_CAP required checks in a fixed order are applied; the rest are listed as
// "over cap" (never silently dropped). Conditional checks do not count toward the cap until they apply.
export function resolveChecks({ scopes = [], projectScopeIds = [], files = null, hints = [] } = {}) {
  const projectIds = new Set((projectScopeIds || []).filter(Boolean).map(String));
  const knownFiles = Array.isArray(files) ? files.filter(Boolean) : null;
  const hintFiles = Array.isArray(hints) ? hints.filter(Boolean) : [];
  const required = [];
  const conditional = [];
  const skippedDomains = [];
  let sawAnyDefault = false;

  for (const scope of scopes || []) {
    const all = scope.items || [];
    if (scope.scopeType === "handbook") {
      for (const it of all) {
        if (it.type === "check" && it.defaultCheck) sawAnyDefault = true;
        if (isLiveCheck(it)) required.push(checkView(scope, it));
      }
      // Tombstoned defaults still count as "seeded" so deleting all defaults does not resurrect them.
      if (all.some((it) => it.type === "check" && it.defaultCheck)) sawAnyDefault = true;
      continue;
    }
    const checks = all.filter(isLiveCheck);
    if (!checks.length) continue;
    if (scope.scopeType === "project" || scope.scopeType === "global") {
      if (scope.scopeType === "global" || projectIds.has(scope.id) || (scope.projectId && projectIds.has("project:" + scope.projectId))) {
        for (const it of checks) required.push(checkView(scope, it));
      }
      continue;
    }
    if (scope.scopeType === "domain") {
      const globs = scope.fileGlobs || [];
      // Once changed files are known they decide alone; hints only matter before the work.
      const matched = globs.length && (knownFiles ? filesMatchGlobs(knownFiles, globs) : filesMatchGlobs(hintFiles, globs));
      if (matched) for (const it of checks) required.push(checkView(scope, it));
      else if (!knownFiles && globs.length) for (const it of checks) conditional.push(checkView(scope, it));
      else skippedDomains.push(scope.id);
    }
  }

  // Memory written before this feature and never loaded through the store: fall back to the built-in list.
  if (!sawAnyDefault && !(scopes || []).some((s) => s.scopeType === "handbook" && (s.checksInitialized || (s.items || []).some((it) => it.type === "check")))) {
    for (const d of DEFAULT_CHECKS) {
      required.push({ id: d.id, entryId: "mi_check_" + d.id, text: d.label + " — " + d.hint, scopeId: "handbook-coder", scopeName: "Coder Handbook", scopeType: "handbook", defaultCheck: true, fileGlobs: [], createdAt: null });
    }
  }

  const orderedRequired = dedupeById(orderChecks(required));
  const applied = orderedRequired.slice(0, CHECK_SOFT_CAP);
  const overCap = orderedRequired.slice(CHECK_SOFT_CAP);
  const appliedIds = new Set(orderedRequired.map((c) => c.id));
  const cond = dedupeById(orderChecks(conditional)).filter((c) => !appliedIds.has(c.id));
  return {
    applied,
    overCap,
    conditional: cond,
    filesKnown: Boolean(knownFiles),
    cap: CHECK_SOFT_CAP,
    total: orderedRequired.length,
  };
}

export function isDefaultResolution(res) {
  if (!res || res.overCap.length || res.conditional.length) return false;
  if (res.applied.length !== DEFAULT_CHECKS.length) return false;
  return res.applied.every((c, i) => c.defaultCheck && c.id === DEFAULT_CHECKS[i].id
    && c.text === DEFAULT_CHECKS[i].label + " — " + DEFAULT_CHECKS[i].hint);
}

export function expectedChecks(res) {
  return [...(res?.applied || []), ...(res?.conditional || [])].map((c) => ({ id: c.id, text: c.text, scopeId: c.scopeId, scopeName: c.scopeName, scopeType: c.scopeType, conditional: false }))
    .map((c, i) => ({ ...c, conditional: i >= (res?.applied || []).length }));
}

function line(c, i) {
  return (i + 1) + ". " + c.id + " — " + c.text;
}

function extraLines(res) {
  const out = [];
  if (res.conditional.length) {
    out.push("DOMAIN CHECKS — required only if your changes touch the listed files (otherwise report n.a.):");
    res.conditional.forEach((c, i) => out.push((res.applied.length + i + 1) + ". " + c.id + " — " + c.text + " [only if files match: " + c.fileGlobs.join(", ") + "]"));
  }
  if (res.overCap.length) {
    out.push("OVER THE " + res.cap + "-CHECK CAP — not required for this task, listed so nothing is dropped silently: " + res.overCap.map((c) => c.id).join(", "));
  }
  return out;
}

export function checklistLinesFor(res) {
  return [...res.applied.map(line), ...extraLines(res)];
}

export function reportIds(res) {
  return [...res.applied, ...res.conditional].map((c) => c.id);
}

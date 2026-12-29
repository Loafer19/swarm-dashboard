// Pure DAG helpers for playbooks: step normalization, cycle checks, and fan-out parsing.
// The scheduler in playbooks.js imports these so save, run, and tests share one definition.

export const MAX_FANOUT = 8;
export const DEFAULT_FANOUT = 6;
export const STEP_TYPES = new Set(["task", "mission", "gate"]);
const AUTONOMY_POLICIES = new Set(["full_auto", "guardrailed", "co_pilot"]);

export function cleanStepType(raw) {
  const t = String(raw || "task").trim().toLowerCase();
  return STEP_TYPES.has(t) ? t : "task";
}

export function cleanMissionConfig(raw) {
  if (!raw || typeof raw !== "object") return {
    topologyId: null,
    goalTemplate: "{{task}}",
    autonomyPolicy: "full_auto",
    budgetCapUsd: null,
    maxCycles: 6,
    maxWorkers: 4,
    requireIntegrationGate: false,
    repoPath: null,
    baseRef: null,
    targetNode: "auto",
  };
  const policy = String(raw.autonomyPolicy || "full_auto").trim().toLowerCase();
  const budgetRaw = raw.budgetCapUsd != null && raw.budgetCapUsd !== "" ? Number(raw.budgetCapUsd) : null;
  return {
    topologyId: raw.topologyId ? String(raw.topologyId).trim().slice(0, 80) : null,
    goalTemplate: String(raw.goalTemplate ?? raw.goal ?? "{{task}}").slice(0, 6000),
    autonomyPolicy: AUTONOMY_POLICIES.has(policy) ? policy : "full_auto",
    budgetCapUsd: budgetRaw != null && Number.isFinite(budgetRaw) && budgetRaw > 0 ? Math.round(clampNum(budgetRaw, 0.1, 10000, 10) * 100) / 100 : null,
    maxCycles: Math.round(clampNum(raw.maxCycles, 1, 50, 6)),
    maxWorkers: Math.round(clampNum(raw.maxWorkers, 1, 12, 4)),
    requireIntegrationGate: Boolean(raw.requireIntegrationGate),
    repoPath: raw.repoPath ? String(raw.repoPath).trim().slice(0, 500) : null,
    baseRef: raw.baseRef ? String(raw.baseRef).trim().slice(0, 120) : null,
    targetNode: raw.targetNode ? String(raw.targetNode).trim().slice(0, 80) : "auto",
  };
}

export function cleanGateConfig(raw) {
  const g = raw && typeof raw === "object" ? raw : {};
  const show = Array.isArray(g.show)
    ? g.show.map((x) => String(x || "").trim().slice(0, 120)).filter(Boolean).slice(0, 12)
    : [];
  return {
    kind: "human",
    show,
    prompt: String(g.prompt || "").trim().slice(0, 1000),
  };
}

export function cleanStepInputs(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 16)) {
    if (!item || typeof item !== "object") continue;
    const from = String(item.from || "").trim().slice(0, 80);
    if (!from) continue;
    const select = String(item.select || "report").trim().slice(0, 120) || "report";
    out.push({ from, select });
  }
  return out;
}

export function bad(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  return e;
}

export function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,78}$/;

export function cleanFanout(raw) {
  if (!raw || raw === false) return null;
  const f = raw === true ? {} : raw;
  if (!f.enabled) return null;
  return {
    enabled: true,
    maxWorkers: Math.round(clampNum(f.maxWorkers, 1, MAX_FANOUT, DEFAULT_FANOUT)),
    defaultAgentId: f.defaultAgentId ? String(f.defaultAgentId).slice(0, 80) : null,
  };
}

// Kahn's algorithm. Throws 400 when the graph contains a cycle or a dangling id.
export function assertAcyclic(steps) {
  const ids = new Set(steps.map((s) => s.id));
  const indeg = new Map();
  const next = new Map();
  for (const s of steps) {
    indeg.set(s.id, 0);
    next.set(s.id, []);
  }
  for (const s of steps) {
    for (const d of s.dependsOn || []) {
      if (d === s.id) throw bad("step " + s.label + " depends on itself");
      if (!ids.has(d)) throw bad("step " + s.label + " depends on unknown step " + d);
      indeg.set(s.id, indeg.get(s.id) + 1);
      next.get(d).push(s.id);
    }
  }
  const queue = [];
  for (const [id, n] of indeg) if (n === 0) queue.push(id);
  let seen = 0;
  while (queue.length) {
    const id = queue.shift();
    seen += 1;
    for (const n of next.get(id)) {
      const left = indeg.get(n) - 1;
      indeg.set(n, left);
      if (left === 0) queue.push(n);
    }
  }
  if (seen !== steps.length) throw bad("playbook graph has a cycle");
}

// Assign stable ids and default a missing dependsOn to the previous step.
// An explicit dependsOn (including []) is kept. Rejects cycles.
export function normalizeSteps(raw, { maxSteps = 12 } = {}) {
  if (!Array.isArray(raw) || !raw.length) throw bad("at least one step is required");
  if (raw.length > maxSteps) throw bad("at most " + maxSteps + " steps");
  const used = new Set();
  const rename = new Map();
  const steps = raw.map((s, i) => {
    const label = String(s?.label || "").trim().slice(0, 60);
    if (!label) throw bad("step " + (i + 1) + " needs a label");
    const requested = String(s?.id || "").trim();
    let id = ID_RE.test(requested) ? requested : ("step-" + (i + 1));
    const base = id;
    let n = 2;
    while (used.has(id)) id = (base + "-" + n++).slice(0, 80);
    used.add(id);
    if (requested && requested !== id) rename.set(requested, id);
    const type = cleanStepType(s?.type);
    const gateBool = type === "gate" ? true : Boolean(s?.gate === true || s?.requireApproval);
    const gateConfig = type === "gate"
      ? cleanGateConfig(s?.gateConfig || (s?.gate && typeof s.gate === "object" ? s.gate : null))
      : null;
    const mission = type === "mission" ? cleanMissionConfig(s?.mission) : null;
    const inputs = type === "mission" ? cleanStepInputs(s?.inputs) : [];
    return {
      id,
      type,
      label,
      agentId: s?.agentId ? String(s.agentId).slice(0, 80) : null,
      promptTemplate: String(s?.promptTemplate ?? (type === "mission" ? (mission?.goalTemplate || "{{task}}") : "{{task}}")).slice(0, 6000),
      requireApproval: gateBool,
      gate: gateBool,
      gateConfig,
      mission,
      inputs,
      estimatedSec: Math.round(clampNum(s?.estimatedSec, 5, 86400, type === "gate" ? 30 : 120)),
      fanout: type === "task" ? cleanFanout(s?.fanout) : null,
      _dependsRaw: s?.dependsOn,
      _index: i,
    };
  });
  const ids = new Set(steps.map((s) => s.id));
  for (const s of steps) {
    const rawDep = s._dependsRaw;
    let deps;
    if (rawDep == null) deps = s._index === 0 ? [] : [steps[s._index - 1].id];
    else if (typeof rawDep === "string") deps = rawDep ? [rawDep] : [];
    else if (Array.isArray(rawDep)) deps = rawDep.map((d) => String(d));
    else throw bad("step " + s.label + " dependsOn must be an array");
    const uniq = [];
    for (const dep of deps) {
      const id = rename.get(dep) || dep;
      if (!id || uniq.includes(id)) continue;
      if (id === s.id) throw bad("step " + s.label + " depends on itself");
      if (!ids.has(id)) throw bad("step " + s.label + " depends on unknown step " + dep);
      uniq.push(id);
    }
    s.dependsOn = uniq;
    if (Array.isArray(s.inputs) && s.inputs.length) {
      s.inputs = s.inputs.map((inp) => ({ ...inp, from: rename.get(inp.from) || inp.from })).filter((inp) => ids.has(inp.from));
    }
    delete s._dependsRaw;
    delete s._index;
  }
  assertAcyclic(steps);
  return steps;
}

function balancedEnd(s, start) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === "\"") inStr = false;
      continue;
    }
    if (c === "\"") inStr = true;
    else if (c === "{") depth += 1;
    else if (c === "[") depth += 1;
    else if (c === "}" || c === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function itemsFrom(chunk) {
  let parsed;
  try { parsed = JSON.parse(String(chunk || "").trim()); } catch { return null; }
  const arr = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.fanout) ? parsed.fanout : null);
  if (!arr) return null;
  const items = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const title = String(item.title || item.label || item.name || "").trim().slice(0, 80);
    const prompt = String(item.prompt || item.task || item.instructions || "").trim().slice(0, 6000);
    if (!title && !prompt) continue;
    items.push({
      title: title || "Worker",
      agent: String(item.agent || item.agentId || item.role || "").trim().slice(0, 80),
      prompt: prompt || ("Implement " + (title || "the task") + ".\n\nTask:\n{{task}}\n\nPlan:\n{{prev_output}}"),
    });
  }
  return items.length ? items : null;
}

// Pull a fan-out list from a fenced ```json block or a raw object/array that contains `fanout`.
export function parseFanoutSpec(text) {
  const raw = String(text || "");
  if (!raw.trim()) return null;
  const chunks = [];
  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fence.exec(raw))) chunks.push(m[1]);
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== "{" && raw[i] !== "[") continue;
    const end = balancedEnd(raw, i);
    if (end > i) {
      const slice = raw.slice(i, end + 1);
      if (slice.includes("fanout") || slice.includes("\"title\"") || slice.includes("\"prompt\"")) chunks.push(slice);
      i = end;
    }
  }
  for (const chunk of chunks) {
    const items = itemsFrom(chunk);
    if (items) return items;
  }
  return null;
}

// Demo mode always offers three parallel slices unless the planner capped workers lower.
export function demoFanoutItems(task, maxWorkers = DEFAULT_FANOUT) {
  const titles = ["API slice", "UI slice", "Test slice"];
  const cap = Math.max(1, Math.min(3, Math.round(clampNum(maxWorkers, 1, MAX_FANOUT, 3))));
  return titles.slice(0, cap).map((title, i) => ({
    title,
    agent: i === 0 ? "Coder" : (i === 2 ? "Reviewer" : ""),
    prompt: "You are a worker. Implement the " + title + " on your own branch and leave a short summary.\n\nTask:\n{{task}}\n\nPlan:\n{{prev_output}}",
  }));
}

// Swarm topology graphs: agent nodes, memory nodes, and control / peer / memory edges.
// Four built-in presets are always present. Coordinates are top-left in a 900×460 view.
// Agent boxes are 168×64 and memory boxes are 160×72 (keep the studio canvas in sync).
import crypto from "node:crypto";
import { readJson, writeJson } from "./data-dir.js";

const FILE = "topologies.json";
const SEED_AT = "2026-12-27T00:00:00.000Z";
const SCOPE_TYPES = new Set(["global", "project", "mission", "domain", "private"]);
const EDGE_KINDS = new Set(["control", "peer", "memory"]);
export const MODEL_TIERS = new Set(["fast", "balanced", "reasoning"]);

export function defaultTierForRole(role) {
  const r = norm(role);
  if (/supervisor|architect|lead|planner|watchdog/.test(r)) return "reasoning";
  if (/qa|verifier|test/.test(r)) return "fast";
  return "balanced";
}

export const TOPO_VIEW = { width: 900, height: 460 };
export const NODE_BOX = { agent: { w: 168, h: 64 }, memory: { w: 160, h: 72 } };

const nowIso = () => new Date().toISOString();
const uid = (prefix) => prefix + "_" + crypto.randomBytes(4).toString("hex");
const num = (v, fb) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : fb;
};

function bad(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  throw e;
}

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function norm(value) {
  return String(value || "").trim().toLowerCase();
}

function agent(id, label, role, x, y, modelTier, model) {
  const node = {
    id,
    kind: "agent",
    label,
    role,
    x,
    y,
    modelTier: MODEL_TIERS.has(modelTier) ? modelTier : defaultTierForRole(role),
  };
  if (model) node.model = String(model).trim().slice(0, 80);
  return node;
}

function memory(id, label, scopeType, x, y, scopeId) {
  const node = { id, kind: "memory", label, scopeType, x, y };
  if (scopeId) node.scopeId = scopeId;
  return node;
}

function edge(id, from, to, kind, access) {
  const e = { id, from, to, kind };
  if (kind === "memory") e.access = access === "RW" ? "RW" : "R";
  return e;
}

function preset(id, name, description, nodes, edges) {
  return {
    id,
    name,
    description,
    builtin: true,
    nodes,
    edges,
    createdAt: SEED_AT,
    updatedAt: SEED_AT,
  };
}

export function presetTopologies() {
  return [
    preset(
      "preset-hub-spoke",
      "Hub & Spoke",
      "Supervisor directs a worker pool. Global memory is read-only, project memory is read/write for the supervisor, and the mission blackboard is shared.",
      [
        memory("mem-global", "Global Memory", "global", 24, 28),
        memory("mem-project", "Project Memory", "project", 370, 28),
        memory("mem-mission", "Mission Blackboard", "mission", 716, 28),
        agent("agent-supervisor", "Supervisor", "supervisor", 366, 176),
        agent("agent-workers", "Worker Pool", "worker", 366, 332),
      ],
      [
        edge("e-control", "agent-supervisor", "agent-workers", "control"),
        edge("e-sup-global", "agent-supervisor", "mem-global", "memory", "R"),
        edge("e-sup-project", "agent-supervisor", "mem-project", "memory", "RW"),
        edge("e-sup-mission", "agent-supervisor", "mem-mission", "memory", "RW"),
        edge("e-pool-global", "agent-workers", "mem-global", "memory", "R"),
        edge("e-pool-project", "agent-workers", "mem-project", "memory", "R"),
        edge("e-pool-mission", "agent-workers", "mem-mission", "memory", "RW"),
      ],
    ),
    preset(
      "preset-hierarchy",
      "Hierarchy (Tree)",
      "Architect directs backend and frontend leads, who direct workers. Each branch has a domain memory plus shared project and mission memory.",
      [
        agent("agent-architect", "Architect", "architect", 366, 16),
        agent("agent-be-lead", "Backend Lead", "lead", 8, 156),
        agent("agent-fe-lead", "Frontend Lead", "lead", 724, 156),
        memory("mem-project", "Project Memory", "project", 370, 152),
        memory("mem-domain-be", "QA & Review", "domain", 8, 248, "domain-qa"),
        memory("mem-domain-fe", "UI / Design System", "domain", 724, 248, "domain-ui"),
        agent("agent-be-workers", "Backend Workers", "worker", 8, 348),
        agent("agent-fe-workers", "Frontend Workers", "worker", 724, 348),
        memory("mem-mission", "Mission Blackboard", "mission", 370, 344),
      ],
      [
        edge("e-arch-be", "agent-architect", "agent-be-lead", "control"),
        edge("e-arch-fe", "agent-architect", "agent-fe-lead", "control"),
        edge("e-be-workers", "agent-be-lead", "agent-be-workers", "control"),
        edge("e-fe-workers", "agent-fe-lead", "agent-fe-workers", "control"),
        edge("e-arch-project", "agent-architect", "mem-project", "memory", "RW"),
        edge("e-arch-mission", "agent-architect", "mem-mission", "memory", "R"),
        edge("e-be-domain", "agent-be-lead", "mem-domain-be", "memory", "RW"),
        edge("e-be-project", "agent-be-lead", "mem-project", "memory", "R"),
        edge("e-be-mission", "agent-be-lead", "mem-mission", "memory", "R"),
        edge("e-fe-domain", "agent-fe-lead", "mem-domain-fe", "memory", "RW"),
        edge("e-fe-project", "agent-fe-lead", "mem-project", "memory", "R"),
        edge("e-fe-mission", "agent-fe-lead", "mem-mission", "memory", "R"),
        edge("e-bew-domain", "agent-be-workers", "mem-domain-be", "memory", "R"),
        edge("e-bew-project", "agent-be-workers", "mem-project", "memory", "R"),
        edge("e-bew-mission", "agent-be-workers", "mem-mission", "memory", "RW"),
        edge("e-few-domain", "agent-fe-workers", "mem-domain-fe", "memory", "R"),
        edge("e-few-project", "agent-fe-workers", "mem-project", "memory", "R"),
        edge("e-few-mission", "agent-fe-workers", "mem-mission", "memory", "RW"),
      ],
    ),
    preset(
      "preset-mesh-pair",
      "Mesh / Pair",
      "Coder, reviewer, and QA share peer channels. A watchdog observes from the side. Mission blackboard is read/write and project memory is read-only.",
      [
        agent("agent-coder", "Coder", "coder", 240, 28),
        agent("agent-reviewer", "Reviewer", "reviewer", 520, 28),
        agent("agent-watchdog", "Watchdog", "watchdog", 24, 176),
        agent("agent-qa", "QA", "qa", 380, 176),
        memory("mem-project", "Project Memory", "project", 200, 340),
        memory("mem-mission", "Mission Blackboard", "mission", 540, 340),
      ],
      [
        edge("e-peer-cr", "agent-coder", "agent-reviewer", "peer"),
        edge("e-peer-rq", "agent-reviewer", "agent-qa", "peer"),
        edge("e-peer-cq", "agent-coder", "agent-qa", "peer"),
        edge("e-watch-c", "agent-watchdog", "agent-coder", "control"),
        edge("e-watch-r", "agent-watchdog", "agent-reviewer", "control"),
        edge("e-watch-q", "agent-watchdog", "agent-qa", "control"),
        edge("e-coder-project", "agent-coder", "mem-project", "memory", "R"),
        edge("e-review-project", "agent-reviewer", "mem-project", "memory", "R"),
        edge("e-qa-project", "agent-qa", "mem-project", "memory", "R"),
        edge("e-watch-project", "agent-watchdog", "mem-project", "memory", "R"),
        edge("e-coder-mission", "agent-coder", "mem-mission", "memory", "RW"),
        edge("e-review-mission", "agent-reviewer", "mem-mission", "memory", "RW"),
        edge("e-qa-mission", "agent-qa", "mem-mission", "memory", "RW"),
        edge("e-watch-mission", "agent-watchdog", "mem-mission", "memory", "R"),
      ],
    ),
    preset(
      "preset-pipeline-bus",
      "Pipeline + Memory Bus",
      "Planner, builders, and verifier form a control chain and share a mission blackboard plus project memory instead of passing long prompts.",
      [
        agent("agent-planner", "Planner", "planner", 28, 56),
        agent("agent-builders", "Builders", "worker", 366, 56),
        agent("agent-verifier", "Verifier", "qa", 704, 56),
        memory("mem-mission", "Mission Blackboard", "mission", 196, 292),
        memory("mem-project", "Project Memory", "project", 544, 292),
      ],
      [
        edge("e-plan-build", "agent-planner", "agent-builders", "control"),
        edge("e-build-ver", "agent-builders", "agent-verifier", "control"),
        edge("e-plan-mission", "agent-planner", "mem-mission", "memory", "RW"),
        edge("e-build-mission", "agent-builders", "mem-mission", "memory", "RW"),
        edge("e-ver-mission", "agent-verifier", "mem-mission", "memory", "RW"),
        edge("e-plan-project", "agent-planner", "mem-project", "memory", "RW"),
        edge("e-build-project", "agent-builders", "mem-project", "memory", "RW"),
        edge("e-ver-project", "agent-verifier", "mem-project", "memory", "RW"),
      ],
    ),
  ];
}

function cleanNode(raw, index) {
  if (!raw || typeof raw !== "object") return null;
  const kind = raw.kind === "memory" ? "memory" : raw.kind === "agent" ? "agent" : null;
  if (!kind) return null;
  const id = String(raw.id || (kind === "memory" ? "mem_" : "agent_") + (index + 1)).slice(0, 80);
  const node = {
    id,
    kind,
    label: String(raw.label || (kind === "agent" ? "Agent" : "Memory")).trim().slice(0, 80) || (kind === "agent" ? "Agent" : "Memory"),
    x: num(raw.x, 40),
    y: num(raw.y, 40),
  };
  if (raw.positioned === true) node.positioned = true;
  if (kind === "agent") {
    node.role = String(raw.role || "worker").trim().slice(0, 40) || "worker";
    const tier = norm(raw.modelTier);
    node.modelTier = MODEL_TIERS.has(tier) ? tier : defaultTierForRole(node.role);
    const model = String(raw.model || "").trim().slice(0, 80);
    if (model) node.model = model;
    if (raw.agentId) node.agentId = String(raw.agentId).slice(0, 80);
  } else {
    node.scopeType = SCOPE_TYPES.has(raw.scopeType) ? raw.scopeType : "project";
    if (raw.scopeId) node.scopeId = String(raw.scopeId).slice(0, 80);
  }
  return node;
}

function cleanGraph(payload = {}) {
  const seen = new Set();
  const nodes = [];
  for (const raw of Array.isArray(payload.nodes) ? payload.nodes : []) {
    const node = cleanNode(raw, nodes.length);
    if (!node || seen.has(node.id)) continue;
    seen.add(node.id);
    nodes.push(node);
  }
  const edges = [];
  const edgeIds = new Set();
  for (const raw of Array.isArray(payload.edges) ? payload.edges : []) {
    if (!raw || typeof raw !== "object") continue;
    const kind = EDGE_KINDS.has(raw.kind) ? raw.kind : null;
    if (!kind) continue;
    const from = nodes.find((n) => n.id === raw.from);
    const to = nodes.find((n) => n.id === raw.to);
    if (!from || !to || from.id === to.id) continue;
    const memorySide = from.kind === "memory" || to.kind === "memory";
    if (kind === "memory" && !memorySide) continue;
    if (kind !== "memory" && memorySide) continue;
    if (kind === "memory" && from.kind === "memory" && to.kind === "memory") continue;
    let id = String(raw.id || uid("e")).slice(0, 80);
    if (edgeIds.has(id)) id = uid("e");
    edgeIds.add(id);
    const e = { id, from: from.id, to: to.id, kind };
    if (kind === "memory") e.access = String(raw.access || "R").toUpperCase() === "RW" ? "RW" : "R";
    edges.push(e);
  }
  return { nodes, edges };
}

function normalizeTopo(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || uid("topo")).slice(0, 80);
  const graph = cleanGraph(raw);
  return {
    id,
    name: String(raw.name || "Topology").trim().slice(0, 80) || "Topology",
    description: String(raw.description || "").slice(0, 400),
    builtin: raw.builtin === true || id.startsWith("preset-"),
    nodes: graph.nodes,
    edges: graph.edges,
    ...(raw.headNodeId && agentIds(graph.nodes).has(String(raw.headNodeId)) ? { headNodeId: String(raw.headNodeId) } : {}),
    createdAt: raw.createdAt || nowIso(),
    updatedAt: raw.updatedAt || raw.createdAt || nowIso(),
  };
}

export function resolveScopeId(memoryNode, missionCtx = {}) {
  if (!memoryNode || memoryNode.kind !== "memory") return null;
  if (memoryNode.scopeType === "global") return "global";
  if (memoryNode.scopeType === "mission") return "mission";
  if (memoryNode.scopeType === "project") return memoryNode.scopeId || missionCtx.projectScopeId || null;
  return memoryNode.scopeId || null;
}

// Head agent: the one node that receives the mission goal and delivers the result.
// Stored explicitly as topology.headNodeId. Topologies saved before the field existed
// keep the old supervisor guess (resolveAgentNode); when nothing matches (Mesh / Pair)
// fall back to the agent that directs others but is not directed itself, then the first agent.
export function guessHeadNode(topology) {
  const nodes = (topology?.nodes || []).filter((n) => n.kind === "agent");
  if (!nodes.length) return null;
  const guessed = resolveAgentNode(topology, { kind: "supervisor", role: "supervisor", label: "Supervisor" });
  if (guessed) return guessed;
  const ids = new Set(nodes.map((n) => n.id));
  const control = (topology.edges || []).filter((e) => e.kind === "control" && ids.has(e.from) && ids.has(e.to));
  const directed = new Set(control.map((e) => e.to));
  const directs = new Set(control.map((e) => e.from));
  return nodes.find((n) => directs.has(n.id) && !directed.has(n.id))
    || nodes.find((n) => !directed.has(n.id))
    || nodes[0];
}

export function resolveHeadNode(topology) {
  const nodes = (topology?.nodes || []).filter((n) => n.kind === "agent");
  if (!nodes.length) return null;
  if (topology.headNodeId) {
    const hit = nodes.find((n) => n.id === topology.headNodeId);
    if (hit) return hit;
  }
  return guessHeadNode(topology);
}

function agentIds(nodes) {
  return new Set((nodes || []).filter((n) => n.kind === "agent").map((n) => n.id));
}

// Validate an explicit headNodeId from a client. Empty/null means "pick the default".
function checkHead(value, nodes) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !agentIds(nodes).has(value)) bad("headNodeId must be an agent node of this topology");
  return value;
}

// Exactly one head whenever the topology has agents. A head that was deleted is replaced
// by the default guess among the remaining agents.
function settleHead(current, nodes, edges) {
  const ids = agentIds(nodes);
  if (!ids.size) return null;
  if (current && ids.has(current)) return current;
  return guessHeadNode({ nodes, edges })?.id || null;
}

function labelTokens(text) {
  return String(text || "").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
}

function bestByLabel(candidates, label) {
  if (candidates.length <= 1) return candidates[0] || null;
  const tokens = labelTokens(label);
  if (!tokens.length) return candidates[0];
  let best = candidates[0];
  let bestScore = -1;
  for (const n of candidates) {
    const nLabel = norm(n.label);
    const nTokens = new Set(labelTokens(n.label));
    let score = 0;
    if (nLabel && norm(label).includes(nLabel)) score += 10;
    for (const t of tokens) {
      if (nTokens.has(t)) score += 3;
      else if (nLabel.includes(t)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = n;
    }
  }
  return best;
}

export function resolveAgentNode(topology, actor = {}, trace = null) {
  const nodes = (topology?.nodes || []).filter((n) => n.kind === "agent");
  if (!nodes.length) return null;
  // 1. Explicit topology node assignment
  const id = actor.nodeId || actor.topologyNodeId || actor.id || null;
  if (id) {
    const hit = nodes.find((n) => n.id === id);
    if (hit) return hit;
  }
  const role = norm(actor.role);
  const label = norm(actor.label);
  // 2. Explicit agent-to-node binding (fixes multiple nodes sharing the same role).
  // Respect an explicit role match when the bound node has a different specific role.
  const agentId = actor.agentId ? String(actor.agentId).trim() : "";
  if (agentId) {
    const byAgent = nodes.filter((n) => n.agentId && String(n.agentId).trim() === agentId);
    if (byAgent.length) {
      if (!role) { if (trace) trace.candidates = byAgent; return bestByLabel(byAgent, label); }
      const roleCompat = byAgent.filter((n) => {
        const nr = norm(n.role);
        return !nr || nr === role || nr === "worker";
      });
      if (roleCompat.length) { if (trace) trace.candidates = roleCompat; return bestByLabel(roleCompat, label); }
      const hasRoleNode = nodes.some((n) => norm(n.role) === role || norm(n.label) === role);
      if (!hasRoleNode) { if (trace) trace.candidates = byAgent; return bestByLabel(byAgent, label); }
    }
  }
  // 3. Role match, disambiguated by label when multiple nodes share a role
  if (role) {
    const matches = nodes.filter((n) => norm(n.role) === role || norm(n.label) === role);
    if (matches.length) { if (trace) trace.candidates = matches; return bestByLabel(matches, label); }
  }
  if (label) {
    const hit = nodes.find((n) => norm(n.label) === label || norm(n.role) === label);
    if (hit) return hit;
  }
  const supervisorish = actor.kind === "supervisor" || role === "supervisor" || (!role && /supervisor|architect|planner/.test(label));
  if (supervisorish) {
    const hit = nodes.find((n) => /supervisor|architect|planner/.test(norm(n.role) + " " + norm(n.label)));
    if (hit) return hit;
  }
  if (actor.kind === "worker" || /coder|reviewer|qa|researcher|worker|builder|backend|frontend/.test(role)) {
    const exact = role ? nodes.filter((n) => norm(n.role) === role || norm(n.label).includes(role)) : [];
    if (exact.length) { if (trace) trace.candidates = exact; return bestByLabel(exact, label); }
    const generic = nodes.filter((n) => /worker|pool|builder/.test(norm(n.role) + " " + norm(n.label)));
    if (generic.length) { if (trace) trace.candidates = generic; return bestByLabel(generic, label); }
  }
  return null;
}

export function describeNodeLinks(topology, node, missionCtx = {}) {
  if (!topology || !node) return { node: node || null, controls: [], peers: [], memories: [] };
  const byId = new Map((topology.nodes || []).map((n) => [n.id, n]));
  const controls = [];
  const peers = [];
  const memories = [];
  for (const e of topology.edges || []) {
    const touches = e.from === node.id || e.to === node.id;
    if (!touches) continue;
    if (e.kind === "control") {
      const a = byId.get(e.from);
      const b = byId.get(e.to);
      if (a && b) controls.push({ fromLabel: a.label, toLabel: b.label, from: a.id, to: b.id });
    } else if (e.kind === "peer") {
      const other = byId.get(e.from === node.id ? e.to : e.from);
      if (other) peers.push({ aLabel: node.label, bLabel: other.label, from: e.from, to: e.to });
    } else if (e.kind === "memory") {
      const other = byId.get(e.from === node.id ? e.to : e.from);
      const mem = other?.kind === "memory" ? other : null;
      if (!mem) continue;
      const scopeId = resolveScopeId(mem, missionCtx);
      if (!scopeId) continue;
      const access = e.access === "RW" ? "RW" : "R";
      const prev = memories.find((x) => x.scopeId === scopeId);
      if (prev) {
        if (access === "RW") prev.access = "RW";
        continue;
      }
      memories.push({ scopeId, scopeType: mem.scopeType, access, label: mem.label, nodeId: mem.id });
    }
  }
  return { node, controls, peers, memories };
}

export function hasPeerEdge(topology, fromActor, toActor) {
  if (!topology) return true;
  const a = resolveAgentNode(topology, fromActor || {});
  const b = resolveAgentNode(topology, toActor || {});
  if (!a || !b || a.id === b.id) return false;
  return (topology.edges || []).some(
    (e) => e.kind === "peer" && ((e.from === a.id && e.to === b.id) || (e.from === b.id && e.to === a.id)),
  );
}

export function controlParents(topology, nodeId) {
  const out = [];
  for (const e of topology?.edges || []) {
    if (e.kind !== "control" || e.to !== nodeId) continue;
    const p = (topology.nodes || []).find((n) => n.kind === "agent" && n.id === e.from);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

const BRANCH_IGNORE = new Set([
  "slave", "slaves", "lead", "leads", "master", "worker", "workers", "team", "node", "nodes",
  "npc", "npcs", "agent", "agents", "the", "and", "for", "of", "to", "in", "on", "supervisor",
  "pool", "builder", "builders", "coder", "reviewer", "review", "task", "with", "fix", "add",
]);
const BRANCH_ALIAS = new Map(Object.entries({
  front: "frontend", frontend: "frontend", fe: "frontend", ui: "frontend",
  "фронт": "frontend", "фронтенд": "frontend", "фронтенду": "frontend",
  back: "backend", backend: "backend", be: "backend",
  "бек": "backend", "бекенд": "backend", "бекенду": "backend",
}));

function branchTokens(text) {
  const normalized = String(text || "").toLowerCase()
    .replace(/front[\s_-]*end/g, "frontend")
    .replace(/back[\s_-]*end/g, "backend");
  const out = new Set();
  for (const raw of normalized.match(/[\p{L}\p{N}]+/gu) || []) {
    const t = BRANCH_ALIAS.get(raw) || raw;
    if (t.length >= 2 && !/^\d+$/.test(t) && !BRANCH_IGNORE.has(t)) out.add(t);
  }
  return out;
}

function nodeAccessKey(topology, node, ctx) {
  const byId = new Map((topology.nodes || []).map((n) => [n.id, n]));
  const keys = new Set();
  for (const e of topology.edges || []) {
    if (e.kind !== "memory" || (e.from !== node.id && e.to !== node.id)) continue;
    const other = byId.get(e.from === node.id ? e.to : e.from);
    if (other?.kind !== "memory") continue;
    keys.add((resolveScopeId(other, ctx) || other.id) + ":" + (e.access === "RW" ? "RW" : "R"));
  }
  return [...keys].sort().join("|");
}

// Only for newly spawned workers: stored assignments of existing workers stay unchanged.
export function resolveSpawnNode(topology, actor = {}, ctx = {}, fallbackHint = "") {
  if (!topology) return { node: null, ambiguous: [] };
  const trace = {};
  let legacy = resolveAgentNode(topology, actor, trace);
  let candidates = trace.candidates || [];
  // A role such as "backend" can partially match a lead's label ("Backend - Slave 0").
  // Send the worker to that lead's worker nodes instead of granting the lead's memory access.
  const role = norm(actor.role);
  const explicit = (topology.nodes || []).some((n) => n.kind === "agent" && (n.id === (actor.nodeId || actor.topologyNodeId || actor.id)));
  if (!explicit && role && candidates.length && !actor.agentId) {
    const partialLead = (n) => norm(n.role) !== role && norm(n.label) !== role && /lead/.test(norm(n.role));
    const mapped = candidates.flatMap((n) => {
      if (!partialLead(n)) return [n];
      const children = (topology.edges || []).filter((e) => e.kind === "control" && e.from === n.id)
        .map((e) => (topology.nodes || []).find((x) => x.kind === "agent" && x.id === e.to))
        .filter((x) => x && /worker|pool|builder/.test(norm(x.role)));
      return children.length ? children : [n];
    });
    candidates = [...new Set(mapped)];
    if (candidates.length && candidates.includes(legacy) === false) legacy = candidates[0];
  }
  if (candidates.length <= 1) return { node: legacy, ambiguous: [] };
  const finish = (list, chosen) => {
    const access = new Set(list.map((n) => nodeAccessKey(topology, n, ctx)));
    return { node: chosen, ambiguous: access.size > 1 ? list : [] };
  };
  const sets = [false, true].map((deep) => candidates.map((n) => {
    const seen = new Set([n.id]);
    const parents = [];
    const queue = [...controlParents(topology, n.id)];
    while (queue.length) {
      const p = queue.shift();
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      parents.push(p);
      if (deep) queue.push(...controlParents(topology, p.id));
    }
    return branchTokens([n.label, ...parents.map((p) => p.label)].join(" "));
  }));
  for (const input of [branchTokens(String(actor.role || "") + " " + String(actor.label || "")), branchTokens(fallbackHint)]) {
    for (const level of sets) {
      const scores = level.map((s) => [...input].filter((t) => s.has(t)).length);
      const max = Math.max(...scores);
      if (max > 0 && scores.some((v) => v < max)) {
        const best = candidates.filter((_, i) => scores[i] === max);
        return finish(best, best[0]);
      }
    }
  }
  const own = candidates.filter((n) => actor.label && norm(n.label) === norm(actor.label));
  if (own.length === 1) return { node: own[0], ambiguous: [] };
  return finish(candidates, legacy);
}

export function resolveModelConfig(topology, actor = {}, { roles = null } = {}) {
  const node = topology ? resolveAgentNode(topology, actor) : null;
  const roleDef = roles?.resolve ? roles.resolve(actor.role || node?.role || "") : null;
  const tier = node?.modelTier && MODEL_TIERS.has(node.modelTier)
    ? node.modelTier
    : (roleDef?.modelTier && MODEL_TIERS.has(roleDef.modelTier)
      ? roleDef.modelTier
      : defaultTierForRole(actor.role || node?.role || "worker"));
  return {
    modelTier: tier,
    model: node?.model || null,
    nodeId: node?.id || null,
  };
}

export function createTopologies() {
  let topologies = null;

  function load() {
    if (topologies) return topologies;
    const raw = readJson(FILE, null);
    const stored = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.topologies) ? raw.topologies : null);
    if (!stored) {
      topologies = presetTopologies();
      save();
      return topologies;
    }
    topologies = stored.map(normalizeTopo).filter(Boolean);
    let changed = false;
    for (const p of presetTopologies()) {
      if (!topologies.some((t) => t.id === p.id)) {
        topologies.push(p);
        changed = true;
      }
    }
    if (changed) save();
    return topologies;
  }

  function save() {
    writeJson(FILE, { version: 1, topologies: topologies || [] });
  }

  function find(id) {
    const t = load().find((x) => x.id === id);
    if (!t) bad("topology not found", 404);
    return t;
  }

  function list() {
    return load().map(copy);
  }

  function get(id) {
    return copy(find(id));
  }

  function create(payload = {}) {
    const name = String(payload.name || "").trim().slice(0, 80);
    if (!name) bad("name is required");
    const graph = cleanGraph(payload);
    const head = checkHead(payload.headNodeId, graph.nodes) || settleHead(null, graph.nodes, graph.edges);
    const t = {
      id: payload.id ? String(payload.id).slice(0, 80) : uid("topo"),
      name,
      description: String(payload.description || "").slice(0, 400),
      builtin: false,
      nodes: graph.nodes,
      edges: graph.edges,
      ...(head ? { headNodeId: head } : {}),
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    if (load().some((x) => x.id === t.id)) bad("topology id already exists", 409);
    load().push(t);
    save();
    return copy(t);
  }

  function update(id, patch = {}) {
    const t = find(id);
    // Validate the head before changing anything: a rejected update must not alter the topology.
    if (patch.headNodeId !== undefined) {
      const next = patch.nodes || patch.edges
        ? cleanGraph({ nodes: patch.nodes || t.nodes, edges: patch.edges || t.edges }).nodes
        : t.nodes;
      const asked = patch.headNodeId;
      const deletedCurrent = typeof asked === "string" && asked !== "" && asked === t.headNodeId && !agentIds(next).has(asked);
      if (!deletedCurrent) checkHead(asked, next);
    }
    if (patch.name != null) {
      const name = String(patch.name).trim().slice(0, 80);
      if (!name) bad("name is required");
      t.name = name;
    }
    if (patch.description != null) t.description = String(patch.description).slice(0, 400);
    if (patch.nodes || patch.edges) {
      const graph = cleanGraph({
        nodes: patch.nodes || t.nodes,
        edges: patch.edges || t.edges,
      });
      t.nodes = graph.nodes;
      t.edges = graph.edges;
    }
    if (patch.headNodeId !== undefined || patch.nodes || t.headNodeId) {
      let wanted = t.headNodeId || null;
      if (patch.headNodeId !== undefined) {
        const asked = patch.headNodeId == null || patch.headNodeId === "" ? null : patch.headNodeId;
        // The stored head was deleted in this same save: pick a replacement instead of failing.
        if (asked && !agentIds(t.nodes).has(asked) && asked === t.headNodeId) wanted = null;
        else wanted = checkHead(patch.headNodeId, t.nodes);
      }
      const head = settleHead(wanted, t.nodes, t.edges);
      if (head) t.headNodeId = head;
      else delete t.headNodeId;
    }
    t.updatedAt = nowIso();
    save();
    return copy(t);
  }

  function remove(id) {
    const all = load();
    const t = all.find((x) => x.id === id);
    if (!t) bad("topology not found", 404);
    if (t.builtin) bad("built-in topology cannot be deleted");
    topologies = all.filter((x) => x.id !== id);
    save();
    return { deleted: id };
  }

  function clone(id) {
    const src = find(id);
    const t = {
      id: uid("topo"),
      name: ("Copy of " + src.name).slice(0, 80),
      description: src.description || "",
      builtin: false,
      nodes: copy(src.nodes),
      edges: copy(src.edges),
      ...(resolveHeadNode(src) ? { headNodeId: resolveHeadNode(src).id } : {}),
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    load().push(t);
    save();
    return copy(t);
  }

  return { list, get, create, update, remove, clone };
}

// Shared helpers for the topology chart + access matrix (TopologyStudio).
// Head resolution mirrors server/store/topologies.js (resolveHeadNode / guessHeadNode).

export const SCOPE_TYPES = ["global", "project", "mission", "domain", "private"];
export const SCOPE_LABEL = { global: "Global", project: "Project", mission: "Mission", domain: "Domain", private: "Private" };
export const SCOPE_ORDER = SCOPE_TYPES;

const norm = (v) => String(v || "").trim().toLowerCase();

export const agentsOf = (t) => (t?.nodes || []).filter((n) => n.kind === "agent");
export const memoriesOf = (t) => {
  const list = (t?.nodes || []).filter((n) => n.kind === "memory");
  return [...list].sort((a, b) => SCOPE_ORDER.indexOf(a.scopeType || "project") - SCOPE_ORDER.indexOf(b.scopeType || "project"));
};

export function memoryLink(edges, agentId, memoryId) {
  return (edges || []).find((e) => e.kind === "memory" && ((e.from === agentId && e.to === memoryId) || (e.to === agentId && e.from === memoryId))) || null;
}

export function accessOf(edges, agentId, memoryId) {
  const e = memoryLink(edges, agentId, memoryId);
  return e ? (e.access === "RW" ? "RW" : "R") : null;
}

export const nextAccess = (cur) => (cur == null ? "R" : cur === "R" ? "RW" : null);
export const accessWord = (a) => (a === "RW" ? "read and write" : a === "R" ? "read" : "no access");

export function parentsOf(t, id) {
  const agents = new Set(agentsOf(t).map((n) => n.id));
  return (t?.edges || []).filter((e) => e.kind === "control" && e.to === id && agents.has(e.from)).map((e) => e.from);
}
export function childrenOf(t, id) {
  const agents = new Set(agentsOf(t).map((n) => n.id));
  return (t?.edges || []).filter((e) => e.kind === "control" && e.from === id && agents.has(e.to)).map((e) => e.to);
}

export function ancestors(t, id, out = new Set()) {
  for (const p of parentsOf(t, id)) if (!out.has(p)) { out.add(p); ancestors(t, p, out); }
  return out;
}
export function descendants(t, id, out = new Set()) {
  for (const c of childrenOf(t, id)) if (!out.has(c)) { out.add(c); descendants(t, c, out); }
  return out;
}

export function depthOf(t, id, seen = new Set()) {
  if (seen.has(id)) return 0;
  seen.add(id);
  const ps = parentsOf(t, id);
  return ps.length ? 1 + Math.min(...ps.map((p) => depthOf(t, p, seen))) : 0;
}

// Agents in tree order (roots first, then their subtrees), with depth.
export function rowAgents(t) {
  const agents = agentsOf(t);
  const byId = new Map(agents.map((a) => [a.id, a]));
  const out = [];
  const seen = new Set();
  const walk = (a, depth) => {
    if (seen.has(a.id)) return;
    seen.add(a.id);
    out.push({ a, depth });
    for (const c of childrenOf(t, a.id)) { const n = byId.get(c); if (n) walk(n, depth + 1); }
  };
  agents.filter((a) => parentsOf(t, a.id).length === 0).forEach((r) => walk(r, 0));
  for (const a of agents) if (!seen.has(a.id)) { seen.add(a.id); out.push({ a, depth: depthOf(t, a.id) }); }
  return out;
}

// Columns of the chart: one per branch under each root.
export function branchColumns(t) {
  const agents = agentsOf(t);
  const byId = new Map(agents.map((a) => [a.id, a]));
  const roots = agents.filter((a) => parentsOf(t, a.id).length === 0);
  const cols = [];
  const seen = new Set();
  const collect = (id, items) => {
    if (seen.has(id) || !byId.has(id)) return;
    seen.add(id);
    items.push(id);
    for (const c of childrenOf(t, id)) collect(c, items);
  };
  for (const r of roots) {
    seen.add(r.id);
    const kids = childrenOf(t, r.id);
    if (!kids.length) cols.push({ root: r.id, items: [r.id] });
    for (const k of kids) {
      const items = [];
      collect(k, items);
      if (items.length) cols.push({ root: r.id, items });
    }
  }
  // Agents only reachable through cycles.
  for (const a of agents) if (!seen.has(a.id) && !roots.some((r) => r.id === a.id)) { seen.add(a.id); cols.push({ root: null, items: [a.id] }); }
  return { roots, cols };
}

// Legacy supervisor guess, same rules as resolveAgentNode on the server.
function legacySupervisorGuess(t) {
  const nodes = agentsOf(t);
  if (!nodes.length) return null;
  const role = "supervisor";
  const hit = nodes.find((n) => norm(n.role) === role || norm(n.label) === role);
  if (hit) return hit;
  return nodes.find((n) => /supervisor|architect|planner/.test(norm(n.role) + " " + norm(n.label))) || null;
}

export function guessHeadNode(t) {
  const nodes = agentsOf(t);
  if (!nodes.length) return null;
  const guessed = legacySupervisorGuess(t);
  if (guessed) return guessed;
  const ids = new Set(nodes.map((n) => n.id));
  const control = (t.edges || []).filter((e) => e.kind === "control" && ids.has(e.from) && ids.has(e.to));
  const directed = new Set(control.map((e) => e.to));
  const directs = new Set(control.map((e) => e.from));
  return nodes.find((n) => directs.has(n.id) && !directed.has(n.id))
    || nodes.find((n) => !directed.has(n.id))
    || nodes[0];
}

export function effectiveHeadId(t) {
  const nodes = agentsOf(t);
  if (t?.headNodeId && nodes.some((n) => n.id === t.headNodeId)) return t.headNodeId;
  return guessHeadNode(t)?.id || null;
}

// Handbooks attach at runtime by exact role match (getHandbooksForRole), case-insensitive.
// The supervisor actor has role "supervisor" and receives the handbook of its head node's role.
export function handbooksForRole(scopes, role) {
  const r = norm(role);
  if (!r) return [];
  return (scopes || []).filter((s) => s.scopeType === "handbook" && norm(s.role) === r);
}

// Role whose handbook an agent node gets at runtime.
export function runtimeHandbookRole(node) {
  return node?.role || "";
}

const ROLE_KIND = [
  [/architect|supervisor|planner/, "architect"],
  [/lead/, "lead"],
  [/review/, "reviewer"],
  [/qa|test|verif/, "qa"],
  [/watch/, "watchdog"],
];
export function roleKind(role) {
  const r = norm(role);
  for (const [rx, kind] of ROLE_KIND) if (rx.test(r)) return kind;
  return "worker";
}

// Quiet colour per parent, so two children with the same name under different leads differ.
export function parentStripes(t) {
  const parents = [];
  for (const a of agentsOf(t)) for (const p of parentsOf(t, a.id)) if (!parents.includes(p)) parents.push(p);
  const stripeOfParent = new Map(parents.map((p, i) => [p, "var(--tm-parent-" + (i % 6) + ")"]));
  const out = new Map();
  for (const a of agentsOf(t)) {
    const p = parentsOf(t, a.id)[0];
    if (p) out.set(a.id, { parentId: p, color: stripeOfParent.get(p) });
  }
  return out;
}

export function labelCounts(t) {
  const counts = new Map();
  for (const a of agentsOf(t)) counts.set(norm(a.label), (counts.get(norm(a.label)) || 0) + 1);
  return counts;
}

import React, { useEffect, useId, useMemo, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { listTopologies } from "../api.js";
import "./topology-explain.css";

const norm = (v) => String(v || "").trim().toLowerCase();
const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");

const PRESETS = {
  "preset-hub-spoke": {
    description: "One supervisor distributes work across a shared worker pool.",
    when: "General tasks that split into independent parallel jobs.",
  },
  "preset-hierarchy": {
    description: "An architect delegates to leads, each managing its own workers.",
    when: "Large changes spanning several areas, such as backend and frontend.",
  },
  "preset-mesh-pair": {
    description: "Coder, reviewer, and QA exchange feedback while a watchdog observes.",
    when: "Changes where review cycles and quality matter most.",
  },
  "preset-pipeline-bus": {
    description: "Planner, builders, and verifier work in sequence over shared memory.",
    when: "Work with clear stages: plan, build, then verify.",
  },
};

function shorten(text, max = 120) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  const first = s.split(/(?<=[.!?])\s+/)[0] || s;
  return first.length > max ? first.slice(0, max - 1).trimEnd() + "…" : first;
}

const DEFAULT_DESCRIPTIONS = {
  "preset-hub-spoke": "Supervisor directs a worker pool. Global memory is read-only, project memory is read/write for the supervisor, and the mission blackboard is shared.",
  "preset-hierarchy": "Architect directs backend and frontend leads, who direct workers. Each branch has a domain memory plus shared project and mission memory.",
  "preset-mesh-pair": "Coder, reviewer, and QA share peer channels. A watchdog observes from the side. Mission blackboard is read/write and project memory is read-only.",
  "preset-pipeline-bus": "Planner, builders, and verifier form a control chain and share a mission blackboard plus project memory instead of passing long prompts.",
};

export function explainTopology(t) {
  if (PRESETS[t?.id]) return PRESETS[t.id];
  const nodes = t?.nodes || [];
  const edges = t?.edges || [];
  const agents = nodes.filter((n) => n.kind === "agent");
  const memories = nodes.filter((n) => n.kind === "memory");
  const control = edges.filter((e) => e.kind === "control");
  const peers = edges.filter((e) => e.kind === "peer");

  let when = "Your own mix of agents and memory permissions.";
  if (!agents.length) {
    when = "Starting a new design; add agents to begin.";
  } else if (peers.length && peers.length >= control.length) {
    when = "Agents that exchange feedback directly with one another.";
  } else if (control.length) {
    const branching = control.some((e) => control.filter((c) => c.from === e.from).length > 1);
    const nested = control.some((e) => control.some((c) => c.from === e.to));
    if (branching && nested) when = "Multi-level delegation across several groups of agents.";
    else if (branching) when = "Central coordination of parallel work across agents.";
    else when = "Sequential work passed from one agent to the next.";
  } else if (memories.length) {
    when = "Independent agents coordinating through shared memory.";
  }
  const custom = String(t?.description || "").trim();
  const generated = plural(agents.length, "agent") + ", " + plural(memories.length, "memory scope") + ", and " + plural(edges.length, "connection") + ".";
  const known = Object.keys(PRESETS).find((id) => DEFAULT_DESCRIPTIONS[id] === custom);
  const description = known
    ? PRESETS[known].description
    : custom && custom !== "Custom agent and memory graph." ? shorten(custom) : generated;
  return { description, when };
}

export function MissionModeHint() {
  return (
    <div className="mission-mode-hint" data-mission-mode-hint="1">
      <strong>Mission</strong> = a goal-driven supervisor loop that spawns workers dynamically · <strong>DAG/playbook</strong> = fixed steps.
    </div>
  );
}

function clip(text, n) {
  const s = String(text || "");
  return s.length > n ? s.slice(0, Math.max(1, n - 1)) + "…" : s;
}

function layoutGraph(nodes, W, H, live) {
  const count = nodes.length;
  const agentW = live ? (count > 12 ? 150 : 190) : 26;
  const agentH = live ? 48 : 12;
  const memW = live ? Math.min(agentW, 150) : 12;
  const memH = live ? 38 : 12;
  let pts = nodes.map((n) => ({
    node: n,
    x: (Number.isFinite(Number(n.x)) ? Number(n.x) : 0) + (n.kind === "memory" ? 80 : 84),
    y: (Number.isFinite(Number(n.y)) ? Number(n.y) : 0) + (n.kind === "memory" ? 36 : 32),
  }));

  const bounds = () => {
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
  };
  if (count > 1) {
    const b = bounds();
    if (b.maxX - b.minX < 1 && b.maxY - b.minY < 1) {
      pts = pts.map((p, i) => ({
        ...p,
        x: Math.cos((i / count) * Math.PI * 2 - Math.PI / 2),
        y: Math.sin((i / count) * Math.PI * 2 - Math.PI / 2),
      }));
    }
  }
  const out = new Map();
  if (!count) return out;
  const b = bounds();
  const padX = live ? agentW / 2 + 14 : 18;
  const padY = live ? agentH / 2 + 24 : 12;
  for (const p of pts) {
    const mem = p.node.kind === "memory";
    const cx = b.maxX - b.minX < 0.001 ? W / 2 : padX + ((p.x - b.minX) / (b.maxX - b.minX)) * (W - padX * 2);
    const cy = b.maxY - b.minY < 0.001 ? H / 2 : padY + ((p.y - b.minY) / (b.maxY - b.minY)) * (H - padY * 2);
    out.set(p.node.id, { node: p.node, cx, cy, w: mem ? memW : agentW, h: mem ? memH : agentH });
  }
  return out;
}

function boundary(r, angle) {
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  const tx = Math.abs(dx) < 1e-6 ? Infinity : (r.w / 2) / Math.abs(dx);
  const ty = Math.abs(dy) < 1e-6 ? Infinity : (r.h / 2) / Math.abs(dy);
  const t = Math.min(tx, ty);
  return { x: r.cx + dx * t, y: r.cy + dy * t };
}

function lineBetween(a, b, curve = 0) {
  let dx = b.cx - a.cx;
  let dy = b.cy - a.cy;
  let len = Math.hypot(dx, dy);
  if (len < 0.001) { dx = 1; dy = 0; len = 1; }
  const qx = (a.cx + b.cx) / 2 - (dy / len) * curve;
  const qy = (a.cy + b.cy) / 2 + (dx / len) * curve;
  const start = boundary(a, Math.atan2(qy - a.cy, qx - a.cx));
  const end = boundary(b, Math.atan2(qy - b.cy, qx - b.cx));
  return { d: "M " + start.x + " " + start.y + " Q " + qx + " " + qy + " " + end.x + " " + end.y, qx, qy };
}

function GraphSvg({ topology, live = false, stateByNode = null, handoffs = [], onNodeClick = null, onLiveNode = null, supervisorId = null, W, H }) {
  const uid = "tx" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const nodes = topology?.nodes || [];
  const layout = useMemo(() => layoutGraph(nodes, W, H, live), [nodes, W, H, live]);
  if (!nodes.length) {
    return <div className="tx-empty">Empty topology — add an agent or memory node.</div>;
  }
  return (
    <svg className={live ? "tx-svg tx-svg-live" : "tx-svg"} viewBox={"0 0 " + W + " " + H} role="img" aria-label={(topology.name || "Topology") + (live ? " live topology map" : " diagram")}>
      <defs>
        {["control", "handoff"].map((k) => (
          <marker key={k} id={uid + "-" + k} viewBox="0 0 10 10" refX="9" refY="5" markerWidth={live ? 7 : 5} markerHeight={live ? 7 : 5} orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" className={"tx-arrow tx-arrow-" + k} />
          </marker>
        ))}
      </defs>
      {(topology.edges || []).map((e, i) => {
        const a = layout.get(e.from);
        const b = layout.get(e.to);
        if (!a || !b) return null;
        const g = lineBetween(a, b);
        return (
          <path key={e.id || i} d={g.d} className={"tx-edge tx-edge-" + (e.kind || "control")} markerEnd={e.kind === "control" ? "url(#" + uid + "-control)" : undefined} data-tx-edge={e.kind || "control"}>
            <title>{(a.node.label || a.node.id) + " → " + (b.node.label || b.node.id) + " · " + (e.kind === "memory" ? "memory " + (e.access || "R") : e.kind)}</title>
          </path>
        );
      })}
      {handoffs.map((h, i) => {
        const a = layout.get(h.from);
        const b = layout.get(h.to);
        if (!a || !b) return null;
        const g = lineBetween(a, b, 34 + (i % 3) * 10);
        const lx = (a.cx + 2 * g.qx + b.cx) / 4;
        const ly = (a.cy + 2 * g.qy + b.cy) / 4;
        return (
          <g key={"h" + h.from + ">" + h.to} data-tx-handoff={h.from + ">" + h.to}>
            <path d={g.d} className="tx-edge tx-edge-handoff" markerEnd={"url(#" + uid + "-handoff)"}>
              <title>{a.node.label + " → " + b.node.label + "\n" + h.labels.join("\n")}</title>
            </path>
            {h.count > 1 && (
              <g className="tx-handoff-count">
                <circle cx={lx} cy={ly} r="9" />
                <text x={lx} y={ly + 3.5} textAnchor="middle">{h.count}</text>
              </g>
            )}
          </g>
        );
      })}
      {nodes.map((n) => {
        const r = layout.get(n.id);
        if (!r) return null;
        const mem = n.kind === "memory";
        const info = stateByNode?.get(n.id);
        const status = info?.status || "idle";
        const workers = info?.workers || [];
        const isSupervisor = live && supervisorId != null && n.id === supervisorId;
        const clickable = live ? Boolean(onLiveNode) : false;
        const activate = () => {
          if (!onLiveNode) return;
          if (mem) return onLiveNode({ kind: "blackboard", node: n });
          if (isSupervisor) return onLiveNode({ kind: "supervisor", node: n });
          if (workers.length === 1) return onLiveNode({ kind: "worker", node: n, worker: workers[0] });
          return onLiveNode({ kind: "group", node: n, workers });
        };
        const actionLabel = mem ? "Open shared notes" : isSupervisor ? "Open supervisor details" : workers.length === 1 ? "Open worker details" : "Open workers";
        const title = (n.label || n.id) + (mem ? " · " + (n.scopeType || "memory") + " memory" : " · " + (n.role || "agent")) +
          (workers.length ? "\n" + workers.map((w) => (w.title || w.role) + ": " + w.status).join("\n") : "");
        return (
          <g
            key={n.id}
            className={"tx-node " + (mem ? "tx-memory" : "tx-agent") + (live ? " tx-" + status : "") + (clickable ? " tx-clickable" : "")}
            data-tx-node={n.id}
            data-tx-status={live && !mem ? status : undefined}
            role={clickable ? "button" : undefined}
            tabIndex={clickable ? 0 : undefined}
            aria-label={clickable ? (n.label || n.id) + ", " + (info?.label || status) + ". " + actionLabel : undefined}
            onClick={clickable ? activate : undefined}
            onKeyDown={clickable ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                activate();
              }
            } : undefined}
          >
            <title>{title}</title>
            {mem && !live ? (
              <rect x={r.cx - 5.5} y={r.cy - 5.5} width="11" height="11" rx="1.5" transform={"rotate(45 " + r.cx + " " + r.cy + ")"} />
            ) : (
              <rect x={r.cx - r.w / 2} y={r.cy - r.h / 2} width={r.w} height={r.h} rx={mem ? 18 : live ? 7 : 4} />
            )}
            {live && (
              <>
                <text x={r.cx} y={mem ? r.cy - 2 : r.cy - 4} textAnchor="middle" className="tx-node-label">{clip(n.label || n.id, r.w > 140 ? 21 : 16)}</text>
                <text x={r.cx} y={mem ? r.cy + 11 : r.cy + 13} textAnchor="middle" className="tx-node-sub">
                  {mem ? "shared memory" : clip(info?.label || "idle", r.w > 140 ? 27 : 20)}
                </text>
              </>
            )}
          </g>
        );
      })}
    </svg>
  );
}

export function TopologyCards({ topologies, draft, onSelect }) {
  return (
    <div className="tx-cards" role="tablist" aria-label="Topologies">
      {topologies.map((saved) => {
        const selected = draft?.id === saved.id;
        const t = selected ? draft : saved;
        const info = explainTopology(t);
        return (
          <button
            key={saved.id}
            type="button"
            role="tab"
            aria-selected={selected}
            className={"tx-card" + (selected ? " on" : "")}
            onClick={() => onSelect(saved)}
            data-topology={saved.id}
            title={t.description || t.name}
          >
            <span className="tx-card-head">
              <span className="tx-card-name">{t.name}</span>
              <span className="tx-card-kind">{saved.builtin ? "Preset" : "Custom"}</span>
            </span>
            <span className="tx-card-diagram"><GraphSvg topology={t} W={300} H={78} /></span>
            <span className="tx-card-when"><strong>When to use:</strong> {info.when}</span>
            <span className="tx-card-desc">{info.description}</span>
          </button>
        );
      })}
    </div>
  );
}

export function workerState(s) {
  const v = norm(s);
  if (["running", "starting", "queued", "pending", "in_progress", "stuck"].includes(v)) return "active";
  if (["succeeded", "completed", "done"].includes(v)) return "succeeded";
  if (["failed", "error"].includes(v)) return "failed";
  return "idle";
}

// Mirrors resolveAgentNode on the server.
function resolveNode(topology, actor) {
  const nodes = (topology?.nodes || []).filter((n) => n.kind === "agent");
  if (!nodes.length) return null;
  if (actor.nodeId) {
    const hit = nodes.find((n) => n.id === actor.nodeId);
    if (hit) return hit;
  }
  const role = norm(actor.role);
  const label = norm(actor.label);
  if (role) {
    const hit = nodes.find((n) => norm(n.role) === role || norm(n.label) === role);
    if (hit) return hit;
  }
  if (label) {
    const hit = nodes.find((n) => norm(n.label) === label || norm(n.role) === label);
    if (hit) return hit;
  }
  if (actor.kind === "supervisor" || role === "supervisor") {
    const hit = nodes.find((n) => /supervisor|architect|planner/.test(norm(n.role) + " " + norm(n.label)));
    if (hit) return hit;
  }
  if (actor.kind === "worker" || /coder|reviewer|qa|researcher|worker|builder/.test(role)) {
    const exact = role ? nodes.find((n) => norm(n.role) === role || norm(n.label).includes(role)) : null;
    if (exact) return exact;
    const generic = nodes.find((n) => /worker|pool|builder/.test(norm(n.role) + " " + norm(n.label)));
    if (generic) return generic;
  }
  return null;
}

function workerActor(w) {
  return { kind: "worker", role: w.role, label: w.title, nodeId: w.topologyNodeId || null };
}

function fallbackGraph(mission) {
  const workers = mission.workers || [];
  const shown = workers.slice(-8);
  const nodes = [{ id: "__supervisor", kind: "agent", label: mission.supervisorAgentName || "Supervisor", role: "supervisor", x: 366, y: 0 }];
  shown.forEach((w, i) => {
    const row = Math.floor(i / 4);
    const inRow = Math.min(4, shown.length - row * 4);
    const col = i % 4;
    nodes.push({
      id: "__worker_" + w.id,
      workerId: w.id,
      kind: "agent",
      label: w.title || w.agentName || "Worker",
      role: w.role || "worker",
      x: (col - (inRow - 1) / 2) * 220 + 366,
      y: (row + 1) * 180,
    });
  });
  return {
    id: "__fallback",
    name: "Supervisor & workers",
    nodes,
    edges: shown.map((w) => ({ id: "__e_" + w.id, from: "__supervisor", to: "__worker_" + w.id, kind: "control" })),
  };
}

function aggregate(workers) {
  const counts = { active: 0, succeeded: 0, failed: 0, idle: 0 };
  for (const w of workers) counts[workerState(w.status)]++;
  const status = counts.active ? "active" : counts.failed ? "failed" : counts.succeeded ? "succeeded" : "idle";
  const parts = [];
  for (const k of ["active", "succeeded", "failed"]) if (counts[k]) parts.push(counts[k] + " " + k);
  if (counts.idle) parts.push(counts.idle + " stopped");
  return { status, workers, label: parts.join(" · ") || "idle" };
}

function buildLiveGraph(mission, topology, state) {
  const workers = mission.workers || [];
  const fallback = !topology;
  let graph = topology || fallbackGraph(mission);
  const mapped = new Map();
  let supervisor = fallback ? graph.nodes[0] : null;

  if (fallback) {
    for (const n of graph.nodes) if (n.workerId) mapped.set(n.workerId, n.id);
  } else {
    supervisor = resolveNode(graph, {
      kind: "supervisor",
      role: "supervisor",
      label: mission.supervisorAgentName || "Supervisor",
      nodeId: mission.supervisorNodeId || null,
    });
    const unmatched = [];
    for (const w of workers) {
      const n = resolveNode(graph, workerActor(w));
      if (n) mapped.set(w.id, n.id);
      else unmatched.push(w);
    }
    if (unmatched.length) {
      const nodes = [...(graph.nodes || [])];
      const edges = [...(graph.edges || [])];
      const ys = nodes.map((n) => Number(n.y) || 0);
      const bottom = (ys.length ? Math.max(...ys) : 0) + 180;
      const extra = { id: "__other_workers", kind: "agent", label: "Other workers", role: "worker", x: 366, y: bottom };
      nodes.push(extra);
      if (supervisor) edges.push({ id: "__other_edge", from: supervisor.id, to: extra.id, kind: "control" });
      for (const w of unmatched) mapped.set(w.id, extra.id);
      graph = { ...graph, nodes, edges };
    }
  }

  const stateByNode = new Map();
  for (const n of graph.nodes || []) {
    if (n.kind !== "agent") continue;
    const list = workers.filter((w) => mapped.get(w.id) === n.id);
    if (list.length) {
      stateByNode.set(n.id, aggregate(list));
    } else if (supervisor && supervisor.id === n.id) {
      const status = workerState(mission.status) === "active" ? "active" : workerState(mission.status);
      stateByNode.set(n.id, {
        status,
        workers: [],
        label: mission.supervisorBusy ? "thinking…" : status === "active" ? "coordinating" : status === "idle" ? String(mission.status || "idle") : status,
      });
    }
  }

  const handoffs = new Map();
  let internalHandoffs = 0;
  const add = (from, to, label) => {
    if (!from || !to) return;
    if (from === to) { internalHandoffs++; return; }
    const key = from + ">" + to;
    const prev = handoffs.get(key);
    if (prev) { prev.count++; prev.labels.push(label); }
    else handoffs.set(key, { from, to, count: 1, labels: [label] });
  };
  const resolveRef = (ref) => {
    const raw = String(ref || "");
    const w = workers.find((x) => x.id === raw || norm(x.title) === norm(raw));
    if (w) return mapped.get(w.id) || null;
    if (raw === "supervisor") return supervisor?.id || null;
    const sameRole = workers.filter((x) => norm(x.role) === norm(raw));
    if (sameRole.length) return mapped.get(sameRole[sameRole.length - 1].id) || null;
    return fallback ? null : resolveNode(graph, { role: raw, label: raw })?.id || null;
  };

  for (const w of workers) {
    if (!w.parentWorkerId) continue;
    const parent = workers.find((x) => x.id === w.parentWorkerId);
    add(mapped.get(w.parentWorkerId), mapped.get(w.id), (w.role === "reviewer" ? "Review handoff: " : "Handoff: ") + (parent?.title || w.parentWorkerId) + " → " + (w.title || w.id));
  }
  for (const m of mission.mailbox || []) {
    add(resolveRef(m.from), resolveRef(m.to), "Message: " + clip(m.message || "", 140));
  }

  const issueIds = new Set(workers.map((w) => w.issueId).filter(Boolean));
  for (const id of mission.supervisorIssueIds || []) issueIds.add(id);
  for (const h of state?.handoffs || []) {
    if (!h.issueId || !issueIds.has(h.issueId)) continue;
    const target = workers.find((w) => w.issueId === h.issueId);
    const endpoint = (agentId, preferTarget) => {
      if (preferTarget && target && target.agentId === agentId) return mapped.get(target.id);
      if (agentId && agentId === mission.supervisorAgentId) return supervisor?.id || null;
      const candidates = workers.filter((w) => w.agentId === agentId);
      if (target && preferTarget === false && target.parentWorkerId) {
        const p = workers.find((w) => w.id === target.parentWorkerId);
        if (p?.agentId === agentId) return mapped.get(p.id);
      }
      return candidates.length ? mapped.get(candidates[candidates.length - 1].id) : null;
    };
    const from = endpoint(h.fromAgentId, false);
    const to = endpoint(h.toAgentId, true);
    // Supervisor assignments are already represented by topology control edges.
    if (from && supervisor && from === supervisor.id && ["subtask", "delegation"].includes(h.kind)) continue;
    // Review/parent relationships have already been added above.
    if (target?.parentWorkerId && mapped.get(target.parentWorkerId) === from && mapped.get(target.id) === to) continue;
    add(from, to, (h.kind || "handoff") + (h.title ? ": " + clip(h.title, 120) : ""));
  }

  return { graph, stateByNode, handoffs: [...handoffs.values()], internalHandoffs, fallback, supervisorId: supervisor?.id || null };
}

export function MissionTopologyMap({ mission, state, onSelectWorker, onSelectSupervisor, onSelectGroup, onOpenBlackboard }) {
  const [loaded, setLoaded] = useState({ id: null, topology: null, error: false });
  const [open, setOpen] = useState(true);
  const topologyId = mission?.topologyId || null;

  useEffect(() => {
    let cancelled = false;
    if (!topologyId) {
      setLoaded({ id: null, topology: null, error: false });
      return undefined;
    }
    listTopologies()
      .then((res) => {
        if (!cancelled) setLoaded({ id: topologyId, topology: (res.topologies || []).find((t) => t.id === topologyId) || null, error: false });
      })
      .catch(() => {
        if (!cancelled) setLoaded({ id: topologyId, topology: null, error: true });
      });
    return () => { cancelled = true; };
  }, [topologyId, mission?.id]);

  const waiting = Boolean(topologyId && loaded.id !== topologyId);
  const topology = loaded.id === topologyId ? loaded.topology : null;
  const live = useMemo(() => buildLiveGraph(mission, topology, state), [mission, topology, state]);
  const workers = mission.workers || [];
  const totals = { active: 0, succeeded: 0, failed: 0, idle: 0 };
  for (const w of workers) totals[workerState(w.status)]++;
  const fallbackOmitted = live.fallback ? Math.max(0, workers.length - 8) : 0;

  return (
    <section className="tx-live" data-mission-minimap={mission.id} aria-label="Live topology map">
      <div className="tx-live-head">
        <button type="button" className="tx-live-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          <span>Live topology</span>
          <span className="tx-live-name">{waiting ? "Loading…" : live.graph.name}</span>
        </button>
        <div className="tx-counts">
          {["active", "succeeded", "failed"].map((k) => (
            <span key={k} className={"tx-count tx-count-" + k}><i />{totals[k]} {k}</span>
          ))}
        </div>
      </div>
      {open && (
        <>
          {(live.fallback || loaded.error) && !waiting && (
            <div className="tx-note">
              {topologyId
                ? loaded.error ? "Could not load the topology. Showing the supervisor and workers." : "The original topology is no longer available. Showing the supervisor and workers."
                : "No topology selected. Showing the supervisor and workers."}
            </div>
          )}
          {waiting ? <div className="tx-empty">Loading topology…</div> : (
            <div className="tx-live-scroll scroll-thin">
              <GraphSvg topology={live.graph} live stateByNode={live.stateByNode} handoffs={live.handoffs} supervisorId={live.supervisorId} onLiveNode={(hit) => {
                if (hit.kind === "worker") onSelectWorker?.(hit.worker);
                else if (hit.kind === "supervisor") onSelectSupervisor?.();
                else if (hit.kind === "blackboard") onOpenBlackboard?.();
                else if (hit.kind === "group") {
                  if (hit.workers.length === 1) onSelectWorker?.(hit.workers[0]);
                  else onSelectGroup?.({ label: hit.node.label || "Workers", workers: hit.workers });
                }
              }} W={1200} H={(live.graph.nodes || []).length > 9 ? 340 : 280} />
            </div>
          )}
          <div className="tx-legend">
            <span><i className="tx-key tx-key-control" />Control</span>
            <span><i className="tx-key tx-key-peer" />Peer</span>
            <span><i className="tx-key tx-key-memory" />Memory</span>
            <span><i className="tx-key tx-key-handoff" />Handoff{live.handoffs.length ? " (" + live.handoffs.reduce((n, h) => n + h.count, 0) + ")" : ""}</span>
            {live.internalHandoffs > 0 && <span>{plural(live.internalHandoffs, "handoff")} within a worker group</span>}
            {fallbackOmitted > 0 && <span>Showing latest 8 of {workers.length} workers</span>}
            <span className="tx-legend-hint">Click a node: supervisor details, worker output, or shared notes</span>
          </div>
        </>
      )}
    </section>
  );
}

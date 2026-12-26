import React, { useEffect, useMemo, useRef, useState } from "react";
import { statusColor } from "../App.jsx";
import SceneSwitch from "./SceneSwitch.jsx";

function layout(state) {
  const W = 960;
  const H = 640;
  const cx = W / 2;
  const cy = H / 2 + 8;
  const projects = state.projects.length ? state.projects : [{ id: "_company", name: state.company?.name || "Swarm", color: "#ff5500" }];
  const hubPos = new Map();
  const hubR = projects.length > 1 ? 120 : 0;
  const nodes = [];
  projects.forEach((p, idx) => {
    const ang = (idx / projects.length) * Math.PI * 2 - Math.PI / 2;
    const x = cx + Math.cos(ang) * hubR;
    const y = cy + Math.sin(ang) * hubR * 0.86;
    hubPos.set(p.id, { x, y, ang });
    nodes.push({ kind: "project", id: p.id, x, y, label: p.name, color: p.color || "#ff5500", r: 18 });
  });

  const agentProject = (a) => {
    if (a.currentIssue?.projectId && hubPos.has(a.currentIssue.projectId)) return a.currentIssue.projectId;
    const pid = (a.projectIds || []).find((x) => hubPos.has(x));
    if (pid) return pid;
    const lead = projects.find((p) => p.leadAgentId === a.id);
    if (lead) return lead.id;
    return projects[0].id;
  };
  const byHub = new Map();
  state.agents.forEach((a) => {
    const hp = agentProject(a);
    if (!byHub.has(hp)) byHub.set(hp, []);
    byHub.get(hp).push(a);
  });
  const agentPos = new Map();
  const edges = [];
  for (const [hp, list] of byHub) {
    const hub = hubPos.get(hp);
    const base = hub.ang ?? -Math.PI / 2;
    const spread = Math.min(Math.PI * 0.85, 0.42 * list.length);
    list.forEach((a, idx) => {
      const t = list.length === 1 ? base : base - spread / 2 + (spread * idx) / (list.length - 1);
      const rad = 230 + (idx % 2) * 18;
      const x = cx + Math.cos(t) * rad;
      const y = cy + Math.sin(t) * rad * 0.86;
      agentPos.set(a.id, { x, y });
      nodes.push({ kind: "agent", id: a.id, x, y, label: a.name, sub: a.status + (a.currentIssue ? " · " + a.currentIssue.identifier : ""), color: statusColor(a.status), r: 11, pulse: a.status === "running" });
      edges.push({ from: hub, to: { x, y }, color: statusColor(a.status), active: a.status === "running" });
    });
  }
  state.agents.forEach((a) => {
    if (a.reportsTo && agentPos.has(a.reportsTo) && agentPos.has(a.id)) {
      edges.push({ from: agentPos.get(a.reportsTo), to: agentPos.get(a.id), color: "#ff5500", dash: true });
    }
  });

  const open = state.issues.filter((i) => !["done", "cancelled"].includes(i.status)).slice(0, 40);
  const per = new Map();
  const issuePos = new Map();
  open.forEach((i) => {
    const anchor = (i.assigneeAgentId && agentPos.get(i.assigneeAgentId)) || hubPos.get(i.projectId) || hubPos.get(projects[0].id);
    const k = i.assigneeAgentId || i.projectId || "x";
    const n = per.get(k) || 0;
    per.set(k, n + 1);
    const ang = n * 0.9 + 0.4;
    const x = anchor.x + Math.cos(ang) * 46;
    const y = anchor.y + Math.sin(ang) * 36;
    issuePos.set(i.id, { x, y });
    const running = state.runs.some((r) => r.issueId === i.id && ["running", "queued"].includes(r.status));
    nodes.push({ kind: "issue", id: i.id, x, y, label: i.identifier, sub: i.title, color: statusColor(i.status), r: running ? 6 : 4.5, diamond: true, running });
    edges.push({ from: anchor, to: { x, y }, color: statusColor(i.status), thin: true, active: running });
  });
  state.relations.filter((r) => r.type === "blocks").forEach((r) => {
    if (issuePos.has(r.issueId) && issuePos.has(r.relatedIssueId)) {
      edges.push({ from: issuePos.get(r.issueId), to: issuePos.get(r.relatedIssueId), color: "#f5c542", dash: true, thin: true });
    }
  });
  return { W, H, nodes, edges };
}

export default function Swarm2D({ state, setSelected, sceneMode, setSceneMode, showLabels, setShowLabels }) {
  const geom = useMemo(() => layout(state), [state]);
  const [cam, setCam] = useState({ x: 0, y: 0, k: 1 });
  const drag = useRef(null);
  const wrap = useRef(null);
  const [hover, setHover] = useState(null);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const onWheel = (e) => {
      e.preventDefault();
      const next = Math.min(2.4, Math.max(0.45, cam.k * (e.deltaY > 0 ? 0.92 : 1.08)));
      setCam((c) => ({ ...c, k: next }));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [cam.k]);

  const onPointerDown = (e) => {
    if (e.target.closest("[data-node]")) return;
    drag.current = { x: e.clientX, y: e.clientY, ox: cam.x, oy: cam.y };
  };
  const onPointerMove = (e) => {
    if (!drag.current) return;
    setCam((c) => ({ ...c, x: drag.current.ox + (e.clientX - drag.current.x), y: drag.current.oy + (e.clientY - drag.current.y) }));
  };
  const onPointerUp = () => { drag.current = null; };

  return (
    <div className="h-full relative swarm3d-bg overflow-hidden">
      <div className="absolute top-3 left-3 right-3 flex flex-wrap gap-1.5 z-10">
        <SceneSwitch sceneMode={sceneMode} setSceneMode={setSceneMode} showLabels={showLabels} setShowLabels={setShowLabels} />
        <button onClick={() => setCam({ x: 0, y: 0, k: 1 })} className="mono text-[11px] px-2.5 py-1 rounded-md glass text-white/60 hover:text-white">reset</button>
      </div>
      <div ref={wrap} className="absolute inset-0 touch-none" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerLeave={onPointerUp}>
        <svg viewBox={`0 0 ${geom.W} ${geom.H}`} className="w-full h-full" role="img" aria-label="Swarm graph">
          <g transform={`translate(${geom.W / 2 + cam.x} ${geom.H / 2 + cam.y}) scale(${cam.k}) translate(${-geom.W / 2} ${-geom.H / 2})`}>
            {geom.edges.map((e, i) => (
              <line key={i} x1={e.from.x} y1={e.from.y} x2={e.to.x} y2={e.to.y} stroke={e.color} strokeWidth={e.thin ? 1 : 1.4} strokeOpacity={e.active ? 0.85 : 0.35} strokeDasharray={e.dash ? "4 3" : undefined} />
            ))}
            {geom.nodes.map((n) => (
              <g key={n.kind + n.id} data-node="1" className={n.kind === "project" ? "" : "cursor-pointer"} onClick={(ev) => { if (n.kind === "project") return; ev.stopPropagation(); setSelected({ kind: n.kind, id: n.id }); }} onMouseEnter={() => setHover(n)} onMouseLeave={() => setHover(null)}>
                {n.diamond ? (
                  <rect x={n.x - n.r} y={n.y - n.r} width={n.r * 2} height={n.r * 2} transform={`rotate(45 ${n.x} ${n.y})`} fill={n.color} fillOpacity="0.9" />
                ) : n.kind === "project" ? (
                  <>
                    <circle cx={n.x} cy={n.y} r={28} fill={n.color} fillOpacity="0.12" />
                    <circle cx={n.x} cy={n.y} r={n.r} fill="none" stroke={n.color} strokeWidth="1.5" />
                    <circle cx={n.x} cy={n.y} r="5" fill={n.color} />
                  </>
                ) : (
                  <>
                    <circle cx={n.x} cy={n.y} r={n.pulse ? 18 : 15} fill={n.color} fillOpacity={n.pulse ? 0.22 : 0.1} />
                    <circle cx={n.x} cy={n.y} r={n.r} fill={n.color} />
                  </>
                )}
                {showLabels && (n.kind !== "issue" || n.running) && (
                  <text x={n.x} y={n.y + n.r + 12} textAnchor="middle" fill="#e6e8ee" fontSize={n.kind === "project" ? 12 : 10} fontFamily="JetBrains Mono, monospace">
                    {n.label}
                    {n.sub && n.kind === "agent" && <tspan x={n.x} dy="12" fill="#8b90a0" fontSize="9">{n.sub}</tspan>}
                  </text>
                )}
              </g>
            ))}
          </g>
        </svg>
      </div>
      <div className="absolute bottom-3 left-3 right-3 sm:right-auto glass px-3 py-2 mono text-[10px] text-white/50 z-10 max-w-full">
        2D · no WebGL · drag to pan · scroll to zoom · click a node
        {state.projects.length === 1 && <span> · {state.projects[0].name}</span>}
      </div>
      {hover && hover.kind !== "project" && (
        <div className="absolute top-14 right-3 glass px-3 py-1.5 mono text-[11px] z-10 max-w-[calc(100%-1.5rem)] truncate">{hover.kind}: {hover.label}</div>
      )}
    </div>
  );
}

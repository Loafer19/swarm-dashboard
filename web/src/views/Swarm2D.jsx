import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, RotateCcw } from "lucide-react";
import { statusColor, timeKyiv } from "../App.jsx";
import { heatColor, pickHandoffs, HANDOFF_COLORS, scoreAgents } from "../heatmap.js";
import SceneSwitch from "./SceneSwitch.jsx";
import { agentSubtitle, getCanvasTheme, useTheme } from "../theme.js";

function layout(state, { heatmap, theme } = {}) {
  const ct = getCanvasTheme(theme);
  const W = 960;
  const H = 640;
  const cx = W / 2;
  const cy = H / 2 + 8;
  const projects = state.projects.length ? state.projects : [{ id: "_company", name: state.company?.name || "Swarm", color: ct.hub }];
  const hubPos = new Map();
  const hubR = projects.length > 1 ? 120 : 0;
  const nodes = [];
  projects.forEach((p, idx) => {
    const ang = (idx / projects.length) * Math.PI * 2 - Math.PI / 2;
    const x = cx + Math.cos(ang) * hubR;
    const y = cy + Math.sin(ang) * hubR * 0.86;
    hubPos.set(p.id, { x, y, ang });
    nodes.push({ kind: "project", id: p.id, x, y, label: p.name, color: p.color || ct.hub, r: 18 });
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
  const scored = heatmap && !state._heatDecorated ? scoreAgents(state) : null;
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
      const heatT = heatmap ? (a.heatT ?? scored?.get(a.id)?.heatT ?? 0) : null;
      const color = heatmap ? heatColor(heatT) : statusColor(a.status);
      nodes.push({ kind: "agent", id: a.id, x, y, label: a.name, sub: agentSubtitle(a), color, r: 11, pulse: a.status === "running", heat: heatT });
      edges.push({ from: hub, to: { x, y }, color, active: a.status === "running" });
    });
  }
  state.agents.forEach((a) => {
    if (a.reportsTo && agentPos.has(a.reportsTo) && agentPos.has(a.id)) {
      edges.push({ from: agentPos.get(a.reportsTo), to: agentPos.get(a.id), color: ct.report, dash: true });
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
      edges.push({ from: issuePos.get(r.issueId), to: issuePos.get(r.relatedIssueId), color: ct.blocks, dash: true, thin: true });
    }
  });
  const names = new Map(state.agents.map((a) => [a.id, a.name]));
  const handoffs = [];
  for (const h of pickHandoffs(state)) {
    const from = agentPos.get(h.fromAgentId);
    const to = agentPos.get(h.toAgentId);
    if (!from || !to) continue;
    const mx = (from.x + to.x) / 2;
    const my = Math.min(from.y, to.y) - 42;
    const age = Date.now() - new Date(h.at || 0).getTime();
    const fade = state.replayAt ? 0.95 : Math.max(0.28, 1 - Math.max(0, age) / (6 * 3600000));
    handoffs.push({
      ...h,
      d: `M ${from.x} ${from.y} Q ${mx} ${my} ${to.x} ${to.y}`,
      color: HANDOFF_COLORS[h.kind] || HANDOFF_COLORS.handoff,
      fade,
      fromName: names.get(h.fromAgentId) || "agent",
      toName: names.get(h.toAgentId) || "agent",
    });
  }
  placeGraphLabels(nodes, cx, cy, W, H);
  return { W, H, nodes, edges, handoffs };
}

function visualRadius(o) {
  if (o.kind === "project") return 30;
  if (o.kind === "issue") return o.r * 1.6 + 4;
  if (o.heat != null) return 18 + o.heat * 12;
  return (o.pulse ? 20 : 16);
}

function placeGraphLabels(nodes, cx, cy, W, H) {
  const padL = 8, padR = 8, padT = 40, padB = 20;
  const rank = { project: 0, agent: 1, issue: 2 };
  const visible = nodes.filter((n) => n.kind !== "issue" || n.running);
  const order = [...visible].sort((a, b) => (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9));
  const placed = [];
  const hitsNode = (box) => nodes.some((o) => {
    const rad = visualRadius(o);
    const nx = Math.max(box.left, Math.min(o.x, box.right));
    const ny = Math.max(box.top, Math.min(o.y, box.bottom));
    return (nx - o.x) ** 2 + (ny - o.y) ** 2 < rad * rad;
  });
  const hitsLabel = (box) => placed.some((p) => box.left < p.right + 4 && box.right > p.left - 4 && box.top < p.bottom + 3 && box.bottom > p.top - 3);
  const inside = (box) => box.left >= padL && box.right <= W - padR && box.top >= padT && box.bottom <= H - padB;

  for (const n of order) {
    const lines = [n.label || ""];
    if (n.kind === "agent" && n.sub) lines.push(n.sub);
    const textW = Math.min(160, Math.max(42, ...lines.map((s) => s.length * 6.2)));
    const h = lines.length > 1 ? 26 : 14;
    const boxAt = (x, y, anchor) => {
      const left = anchor === "start" ? x : anchor === "end" ? x - textW : x - textW / 2;
      const top = y - 10;
      return { left, top, right: left + textW, bottom: top + h };
    };
    let chosen;
    if (n.kind === "project") {
      chosen = { x: n.x, y: n.y + 44, anchor: "middle", box: boxAt(n.x, n.y + 44, "middle") };
    } else {
      const dx = n.x - cx;
      const dy = n.y - cy;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uy = dy / len;
      const vr = visualRadius(n);
      const specs = [
        { x: n.x + ux * (vr + 20), y: n.y + uy * (vr + 20) + 2, anchor: ux > 0.3 ? "start" : ux < -0.3 ? "end" : "middle" },
        { x: n.x + (ux >= 0 ? vr + 12 : -(vr + 12)), y: n.y + 4, anchor: ux >= 0 ? "start" : "end" },
        { x: n.x, y: n.y - vr - 8, anchor: "middle" },
        { x: n.x, y: n.y + vr + 20, anchor: "middle" },
        { x: n.x - ux * (vr + 18), y: n.y - uy * (vr + 18), anchor: ux > 0.3 ? "end" : ux < -0.3 ? "start" : "middle" },
      ];
      let best = null;
      let bestScore = 1e9;
      for (const spec of specs) {
        let { x, y, anchor } = spec;
        for (let pass = 0; pass < 5; pass++) {
          const box = boxAt(x, y, anchor);
          const badNode = hitsNode(box);
          const badLabel = hitsLabel(box);
          const badEdge = !inside(box);
          const score = (badNode ? 200 : 0) + (badLabel ? 80 : 0) + (badEdge ? 120 : 0);
          if (score < bestScore) { bestScore = score; best = { x, y, anchor, box }; }
          if (score === 0) break;
          if (box.left < padL) x += 14;
          if (box.right > W - padR) x -= 14;
          if (box.top < padT) y += 14;
          if (box.bottom > H - padB) y -= 14;
          if (!badEdge && (badNode || badLabel)) { x += ux * 12; y += uy * 10; }
        }
        if (bestScore === 0) break;
      }
      chosen = best;
    }
    n.lx = chosen.x;
    n.ly = chosen.y;
    n.anchor = chosen.anchor;
    placed.push(chosen.box);
  }
}

export default function Swarm2D({ state, setSelected, sceneMode, setSceneMode, showLabels, setShowLabels, heatmap, setHeatmap, allow3d = false }) {
  const theme = useTheme();
  const ct = getCanvasTheme(theme);
  const geom = useMemo(() => layout(state, { heatmap, theme }), [state, heatmap, theme]);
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
      <div className="graph-toolbar select-none">
        <SceneSwitch allow3d={allow3d} sceneMode={sceneMode} setSceneMode={setSceneMode} showLabels={showLabels} setShowLabels={setShowLabels} heatmap={heatmap} setHeatmap={setHeatmap} />
        <button type="button" onClick={() => setCam({ x: 0, y: 0, k: 1 })} className="inline-flex items-center gap-1 mono text-[11px] h-7 px-2.5 rounded-md glass text-white/60 hover:text-white"><RotateCcw size={14} strokeWidth={1.75} />reset</button>
      </div>
      <div ref={wrap} className="graph-stage touch-none cursor-grab active:cursor-grabbing" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerLeave={onPointerUp}>
        <svg viewBox={`0 0 ${geom.W} ${geom.H}`} className="w-full h-full" role="img" aria-label="Swarm graph">
          <g transform={`translate(${geom.W / 2 + cam.x} ${geom.H / 2 + cam.y}) scale(${cam.k}) translate(${-geom.W / 2} ${-geom.H / 2})`}>
            {geom.edges.map((e, i) => (
              <line key={i} x1={e.from.x} y1={e.from.y} x2={e.to.x} y2={e.to.y} stroke={e.color} strokeWidth={e.thin ? 1 : 1.4} strokeOpacity={e.active ? 0.85 : 0.35} strokeDasharray={e.dash ? "4 3" : undefined} />
            ))}
            {geom.handoffs.map((h) => (
              <g key={h.id} data-node="1" className="pick-node" onClick={(ev) => { ev.stopPropagation(); if (h.issueId) setSelected({ kind: "issue", id: h.issueId }); }} onMouseEnter={() => setHover({ kind: "handoff", ...h })} onMouseLeave={() => setHover(null)}>
                <path d={h.d} fill="none" stroke={h.color} strokeWidth="8" strokeOpacity="0" />
                <path d={h.d} fill="none" stroke={h.color} strokeWidth="1.7" strokeOpacity={0.85 * h.fade} />
                <path d={h.d} fill="none" stroke={h.color} strokeWidth="2.4" strokeOpacity={h.fade} className="handoff-flow" />
              </g>
            ))}
            {geom.nodes.map((n) => (
              <g key={n.kind + n.id} data-node="1" className={n.kind === "project" ? "" : "pick-node"} onClick={(ev) => { if (n.kind === "project") return; ev.stopPropagation(); setSelected({ kind: n.kind, id: n.id }); }} onMouseEnter={() => setHover(n)} onMouseLeave={() => setHover(null)}>
                {n.diamond ? (
                  <rect x={n.x - n.r} y={n.y - n.r} width={n.r * 2} height={n.r * 2} transform={`rotate(45 ${n.x} ${n.y})`} fill={n.color} fillOpacity="0.9" stroke={ct.ink ? "#1e1629" : undefined} strokeWidth={ct.ink ? 1.6 : undefined} />
                ) : n.kind === "project" ? (
                  <>
                    <circle cx={n.x} cy={n.y} r={28} fill={n.color} fillOpacity="0.12" />
                    <circle cx={n.x} cy={n.y} r={n.r} fill="none" stroke={ct.ink ? "#1e1629" : n.color} strokeWidth={ct.ink ? 2.2 : 1.5} />
                    <circle cx={n.x} cy={n.y} r="5" fill={n.color} />
                  </>
                ) : (
                  <>
                    <circle cx={n.x} cy={n.y} r={n.heat != null ? 16 + n.heat * 10 : (n.pulse ? 18 : 15)} fill={n.color} fillOpacity={n.heat != null ? 0.12 + n.heat * 0.28 : (n.pulse ? 0.22 : 0.1)} />
                    {n.heat != null && <circle cx={n.x} cy={n.y} r={n.r + 7 + n.heat * 7} fill="none" stroke={n.color} strokeWidth={1 + n.heat * 2.2} strokeOpacity={0.35 + n.heat * 0.5} />}
                    <circle cx={n.x} cy={n.y} r={n.r} fill={n.color} stroke={ct.ink ? "#1e1629" : undefined} strokeWidth={ct.ink ? 2 : undefined} />
                  </>
                )}
              </g>
            ))}
            {showLabels && geom.nodes.filter((n) => n.lx != null).map((n) => (
              <text key={"l" + n.kind + n.id} x={n.lx} y={n.ly} textAnchor={n.anchor || "middle"} fill={n.kind === "project" ? ct.hubLabel : ct.label} fontSize={n.kind === "project" ? 11 : n.kind === "issue" ? 9 : 10} fontFamily="JetBrains Mono, monospace" fontWeight={n.kind === "project" ? 700 : 400} stroke={ct.labelHalo} strokeWidth="3" paintOrder="stroke" style={{ pointerEvents: "none" }}>
                {n.label}
                {n.sub && n.kind === "agent" && <tspan x={n.lx} dy="12" fill={ct.labelSub} stroke={ct.labelHalo} fontSize="9" fontWeight="400">{n.sub}</tspan>}
              </text>
            ))}
          </g>
        </svg>
      </div>
      <div className="graph-hint">
        {state.mode === "idle" && <div className="glass graph-chip px-3 py-1.5 mono text-[10px] text-white/70">{state.adapter?.id === "local" ? "swarm idle — local CLI runner" : state.adapter?.id === "demo" ? "swarm idle — demo sandbox" : "swarm idle — live Paperclip topology"}</div>}
        <div className="glass graph-chip px-3 py-2 mono text-[10px] text-white/60" title={"2D · no WebGL · drag to pan · scroll to zoom · click a node" + (heatmap ? " · heatmap on" : "") + (state.projects.length === 1 ? " · " + state.projects[0].name : "")}>
          2D · no WebGL · drag to pan · scroll to zoom · click a node
          {heatmap ? " · heatmap on" : ""}
          {state.projects.length === 1 && <span> · {state.projects[0].name}</span>}
        </div>
      </div>
      {hover?.kind === "handoff" && (
        <div className="graph-hover glass px-3 py-2 mono text-[11px] space-y-0.5" role="tooltip">
          <div className="inline-flex items-center gap-1">{hover.fromName} <ArrowRight size={14} strokeWidth={1.75} /> {hover.toName}</div>
          <div className="text-accent">{hover.kind} · {hover.issueIdentifier}</div>
          <div className="text-white/80 truncate" title={hover.title}>{hover.title}</div>
          <div className="text-white/40">{timeKyiv(hover.at)}</div>
        </div>
      )}
      {hover && hover.kind !== "project" && hover.kind !== "handoff" && (
        <div className="graph-hover glass px-3 py-1.5 mono text-[11px] truncate">{hover.kind}: {hover.label}</div>
      )}
    </div>
  );
}

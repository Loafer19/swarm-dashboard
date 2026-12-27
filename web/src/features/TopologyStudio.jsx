import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy, Database, Plus, Rocket, Save, Trash2, UserRound } from "lucide-react";
import { Button, Input, Select } from "../ui/index.js";
import { pushToast } from "../toast.js";
import {
  cloneTopology, createMemoryScope, createTopology, deleteMemoryScope, deleteTopology,
  listMemoryScopes, listTopologies, updateMemoryScope, updateTopology,
} from "../api.js";

// Keep in sync with NODE_BOX / TOPO_VIEW in server/store/topologies.js.
const VIEW = { w: 900, h: 460 };
const BOX = { agent: { w: 168, h: 64 }, memory: { w: 160, h: 72 } };
const SCOPE_TYPES = ["global", "project", "mission", "domain", "private"];
const SCOPE_LABEL = { global: "Global", project: "Project", mission: "Mission", domain: "Domain", private: "Private" };

const uid = (prefix) => prefix + "_" + Math.random().toString(36).slice(2, 8);
const snapOf = (t) => JSON.stringify({
  name: t?.name || "",
  description: t?.description || "",
  nodes: t?.nodes || [],
  edges: t?.edges || [],
});

function rectOf(node) {
  const box = node.kind === "memory" ? BOX.memory : BOX.agent;
  return { x: node.x, y: node.y, w: box.w, h: box.h };
}

function borderPoint(from, to) {
  const dx = (to.x + to.w / 2) - (from.x + from.w / 2);
  const dy = (to.y + to.h / 2) - (from.y + from.h / 2);
  const tx = dx === 0 ? Infinity : (from.w / 2) / Math.abs(dx);
  const ty = dy === 0 ? Infinity : (from.h / 2) / Math.abs(dy);
  const t = Math.min(tx, ty);
  return { x: from.x + from.w / 2 + dx * t, y: from.y + from.h / 2 + dy * t };
}

function edgeGeometry(edge, nodes) {
  const a = nodes.find((n) => n.id === edge.from);
  const b = nodes.find((n) => n.id === edge.to);
  if (!a || !b) return null;
  const ra = rectOf(a);
  const rb = rectOf(b);
  const p1 = borderPoint(ra, rb);
  const p2 = borderPoint(rb, ra);
  return { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, mx: (p1.x + p2.x) / 2, my: (p1.y + p2.y) / 2 };
}

// Memory access pills are 32x18, centred on the point they are placed at.
const PILL = { w: 32, h: 18 };
const PILL_GAP = 4;
// Candidate positions along an edge, as a fraction of its length. Midpoint first, then staggered.
const PILL_STOPS = [0.5, 0.38, 0.62, 0.3, 0.7, 0.22, 0.78];

function pointAlong(geo, t) {
  return { x: geo.x1 + (geo.x2 - geo.x1) * t, y: geo.y1 + (geo.y2 - geo.y1) * t };
}

function pillsOverlap(a, b) {
  return Math.abs(a.x - b.x) < PILL.w + PILL_GAP && Math.abs(a.y - b.y) < PILL.h + PILL_GAP;
}

function pillHitsNode(p, rects) {
  return rects.some((r) =>
    p.x + PILL.w / 2 + 2 > r.x && p.x - PILL.w / 2 - 2 < r.x + r.w &&
    p.y + PILL.h / 2 + 2 > r.y && p.y - PILL.h / 2 - 2 < r.y + r.h);
}

// Place each memory pill on its own edge so that no two pills overlap (e.g. the two R pills
// that cross near the centre of Mesh / Pair). Deterministic: edges are processed in order and
// each takes the first candidate slot that is free; if every slot collides, the pill is nudged
// perpendicular to its edge until it clears the others.
function placeMemoryPills(edges, nodes) {
  const rects = nodes.map(rectOf);
  const placed = [];
  const out = new Map();
  for (const edge of edges) {
    if (edge.kind !== "memory") continue;
    const geo = edgeGeometry(edge, nodes);
    if (!geo) continue;
    const free = (p) => !placed.some((q) => pillsOverlap(p, q));
    let chosen = null;
    let fallback = null;
    for (const t of PILL_STOPS) {
      const p = pointAlong(geo, t);
      if (!free(p)) continue;
      if (!pillHitsNode(p, rects)) { chosen = p; break; }
      if (!fallback) fallback = p;
    }
    if (!chosen) chosen = fallback;
    if (!chosen) {
      const dx = geo.x2 - geo.x1;
      const dy = geo.y2 - geo.y1;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      const mid = pointAlong(geo, 0.5);
      chosen = mid;
      for (let step = 1; step <= 8 && !free(chosen); step++) {
        const dist = step * (PILL.h + PILL_GAP);
        const a = { x: mid.x + nx * dist, y: mid.y + ny * dist };
        const b = { x: mid.x - nx * dist, y: mid.y - ny * dist };
        chosen = free(a) ? a : free(b) ? b : a;
      }
    }
    placed.push(chosen);
    out.set(edge.id, chosen);
  }
  return out;
}

function memoryLink(edges, agentId, memoryId) {
  return edges.find((e) => e.kind === "memory" && ((e.from === agentId && e.to === memoryId) || (e.to === agentId && e.from === memoryId))) || null;
}

function MemoryScopesTab({ scopes, setScopes }) {
  const [name, setName] = useState("");
  const [scopeType, setScopeType] = useState("project");
  const [description, setDescription] = useState("");
  const [drafts, setDrafts] = useState({});
  const [busy, setBusy] = useState(false);

  const grouped = useMemo(() => {
    const order = ["global", "project", "domain"];
    return order.map((type) => ({ type, items: scopes.filter((s) => s.scopeType === type) })).filter((g) => g.items.length || g.type !== "global");
  }, [scopes]);

  const replace = (scope) => setScopes((prev) => prev.map((s) => (s.id === scope.id ? scope : s)));

  const addScope = async (e) => {
    e?.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      const res = await createMemoryScope({ name: name.trim(), scopeType, description: description.trim() });
      setScopes((prev) => [...prev, res.scope]);
      setName("");
      setDescription("");
      pushToast({ ok: true, text: "Created " + res.scope.name });
    } catch (err) { pushToast({ ok: false, text: err.message }); }
    finally { setBusy(false); }
  };

  const saveMeta = async (scope, patch) => {
    try {
      const res = await updateMemoryScope(scope.id, patch);
      replace(res.scope);
    } catch (err) { pushToast({ ok: false, text: err.message }); }
  };

  const addItem = async (scope) => {
    const draft = drafts[scope.id] || { key: "", text: "" };
    if (!draft.text?.trim()) return;
    try {
      const items = [...(scope.items || []), { key: draft.key.trim() || "note", text: draft.text.trim() }];
      const res = await updateMemoryScope(scope.id, { items });
      replace(res.scope);
      setDrafts((prev) => ({ ...prev, [scope.id]: { key: "", text: "" } }));
    } catch (err) { pushToast({ ok: false, text: err.message }); }
  };

  const removeItem = async (scope, itemId) => {
    try {
      const res = await updateMemoryScope(scope.id, { items: (scope.items || []).filter((it) => it.id !== itemId) });
      replace(res.scope);
    } catch (err) { pushToast({ ok: false, text: err.message }); }
  };

  const editItem = async (scope, item, text) => {
    const next = text.trim();
    if (!next || next === item.text) return;
    try {
      const items = (scope.items || []).map((it) => (it.id === item.id ? { ...it, text: next } : it));
      const res = await updateMemoryScope(scope.id, { items });
      replace(res.scope);
    } catch (err) { pushToast({ ok: false, text: err.message }); }
  };

  const removeScope = async (scope) => {
    if (scope.builtin || scope.id === "global") return;
    if (!window.confirm("Delete memory scope “" + scope.name + "”?")) return;
    try {
      await deleteMemoryScope(scope.id);
      setScopes((prev) => prev.filter((s) => s.id !== scope.id));
      pushToast({ ok: true, text: "Deleted " + scope.name });
    } catch (err) { pushToast({ ok: false, text: err.message }); }
  };

  return (
    <div className="topo-scopes scroll-thin">
      <form onSubmit={addScope} className="topo-scope-create">
        <div className="mono text-[10px] tracking-[0.16em] text-white/45">NEW SCOPE</div>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Scope name" aria-label="New scope name" />
        <Select ariaLabel="Scope type" value={scopeType} onValueChange={setScopeType} options={[{ value: "project", label: "Project" }, { value: "domain", label: "Domain" }]} />
        <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Short description" aria-label="New scope description" />
        <Button variant="primary" type="submit" disabled={busy || !name.trim()} data-action="new-scope"><Plus size={13} strokeWidth={2} /> New Scope</Button>
      </form>
      {grouped.map((group) => (
        <div key={group.type} className="topo-scope-group">
          <div className="mono text-[10px] tracking-[0.16em] text-white/45">{SCOPE_LABEL[group.type] || group.type} MEMORY</div>
          {group.items.map((scope) => (
            <section key={scope.id} className="topo-scope-card" data-scope={scope.id}>
              <div className="topo-scope-head">
                <span className={"topo-scope-pill topo-scope-" + scope.scopeType}>{SCOPE_LABEL[scope.scopeType]}</span>
                <input
                  className="topo-inline"
                  defaultValue={scope.name}
                  aria-label={"Scope name " + scope.name}
                  onBlur={(e) => { if (e.target.value.trim() && e.target.value.trim() !== scope.name) saveMeta(scope, { name: e.target.value }); }}
                />
                {!scope.builtin && scope.id !== "global" && (
                  <button type="button" className="topo-icon-btn" onClick={() => removeScope(scope)} aria-label={"Delete " + scope.name}><Trash2 size={13} /></button>
                )}
              </div>
              <input
                className="topo-inline topo-inline-muted"
                defaultValue={scope.description || ""}
                placeholder="Description"
                aria-label={"Description for " + scope.name}
                onBlur={(e) => { if (e.target.value !== (scope.description || "")) saveMeta(scope, { description: e.target.value }); }}
              />
              <ul className="topo-scope-items">
                {(scope.items || []).map((item) => (
                  <li key={item.id}>
                    <span className="mono topo-item-key">{item.key}</span>
                    <input
                      className="topo-inline"
                      defaultValue={item.text}
                      aria-label={item.key}
                      onBlur={(e) => editItem(scope, item, e.target.value)}
                    />
                    <button type="button" className="topo-icon-btn" onClick={() => removeItem(scope, item.id)} aria-label={"Delete entry " + item.key}><Trash2 size={12} /></button>
                  </li>
                ))}
                {!(scope.items || []).length && <li className="mono text-[10px] text-white/40">No entries yet.</li>}
              </ul>
              <div className="topo-item-add">
                <Input
                  value={drafts[scope.id]?.key || ""}
                  onChange={(e) => setDrafts((prev) => ({ ...prev, [scope.id]: { ...prev[scope.id], key: e.target.value } }))}
                  placeholder="key"
                  aria-label={"New key for " + scope.name}
                />
                <Input
                  value={drafts[scope.id]?.text || ""}
                  onChange={(e) => setDrafts((prev) => ({ ...prev, [scope.id]: { ...prev[scope.id], text: e.target.value } }))}
                  placeholder="Memory entry"
                  aria-label={"New entry for " + scope.name}
                />
                <Button variant="ghost" type="button" onClick={() => addItem(scope)} disabled={!drafts[scope.id]?.text?.trim()} data-action="add-scope-item"><Plus size={13} /></Button>
              </div>
            </section>
          ))}
          {!group.items.length && <div className="mono text-[10px] text-white/40">None yet.</div>}
        </div>
      ))}
    </div>
  );
}

export default function TopologyStudio({ onLaunchMission }) {
  const [topologies, setTopologies] = useState([]);
  const [scopes, setScopes] = useState([]);
  const [draft, setDraft] = useState(null);
  const [savedSnap, setSavedSnap] = useState("");
  const [selected, setSelected] = useState(null);
  const [inspectorTab, setInspectorTab] = useState("node");
  const [busy, setBusy] = useState(false);
  const svgRef = useRef(null);
  const dragRef = useRef(null);
  const draftRef = useRef(null);
  draftRef.current = draft;

  const pillPositions = useMemo(() => placeMemoryPills(draft?.edges || [], draft?.nodes || []), [draft]);

  const dirty = Boolean(draft) && snapOf(draft) !== savedSnap;

  const adopt = useCallback((topo) => {
    const next = JSON.parse(JSON.stringify(topo));
    setDraft(next);
    setSavedSnap(snapOf(next));
    setSelected(null);
  }, []);

  useEffect(() => {
    let cancel = false;
    (async () => {
      try {
        const [t, s] = await Promise.all([listTopologies(), listMemoryScopes()]);
        if (cancel) return;
        const list = t.topologies || [];
        setTopologies(list);
        setScopes(s.scopes || []);
        if (list[0]) adopt(list[0]);
      } catch (err) { pushToast({ ok: false, text: err.message }); }
    })();
    return () => { cancel = true; };
  }, [adopt]);

  const requestSelect = (topo) => {
    if (!topo || topo.id === draft?.id) return;
    if (dirty && !window.confirm("Discard unsaved changes to this topology?")) return;
    adopt(topo);
  };

  const svgPoint = (event) => {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const pt = svg.createSVGPoint();
    pt.x = event.clientX;
    pt.y = event.clientY;
    const ctm = svg.getScreenCTM();
    if (!ctm) return { x: 0, y: 0 };
    const p = pt.matrixTransform(ctm.inverse());
    return { x: p.x, y: p.y };
  };

  const onNodePointerDown = (event, node) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    const p = svgPoint(event);
    dragRef.current = { id: node.id, x: node.x, y: node.y, px: p.x, py: p.y };
    setSelected({ type: "node", id: node.id });
    const move = (ev) => {
      const drag = dragRef.current;
      if (!drag) return;
      const point = svgPoint(ev);
      const current = draftRef.current?.nodes?.find((n) => n.id === drag.id);
      if (!current) return;
      const box = current.kind === "memory" ? BOX.memory : BOX.agent;
      const x = Math.max(0, Math.min(VIEW.w - box.w, drag.x + (point.x - drag.px)));
      const y = Math.max(0, Math.min(VIEW.h - box.h, drag.y + (point.y - drag.py)));
      setDraft((d) => d && ({ ...d, nodes: d.nodes.map((n) => (n.id === drag.id ? { ...n, x: Math.round(x), y: Math.round(y) } : n)) }));
    };
    const up = () => {
      dragRef.current = null;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  useEffect(() => {
    const onKey = (event) => {
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || document.activeElement?.isContentEditable) return;
      if (!selected || !draftRef.current) return;
      event.preventDefault();
      const id = selected.id;
      if (selected.type === "node") {
        setDraft((d) => ({
          ...d,
          nodes: d.nodes.filter((n) => n.id !== id),
          edges: d.edges.filter((e) => e.from !== id && e.to !== id),
        }));
      } else {
        setDraft((d) => ({ ...d, edges: d.edges.filter((e) => e.id !== id) }));
      }
      setSelected(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected]);

  const persistLocal = (topo) => {
    setTopologies((prev) => prev.map((t) => (t.id === topo.id ? topo : t)));
    adopt(topo);
  };

  const save = async () => {
    if (!draft) return null;
    setBusy(true);
    try {
      const res = await updateTopology(draft.id, {
        name: draft.name,
        description: draft.description,
        nodes: draft.nodes,
        edges: draft.edges,
      });
      persistLocal(res.topology);
      pushToast({ ok: true, text: "Saved " + res.topology.name });
      return res.topology;
    } catch (err) {
      pushToast({ ok: false, text: err.message });
      return null;
    } finally { setBusy(false); }
  };

  const clone = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      let sourceId = draft.id;
      if (dirty) {
        const saved = await updateTopology(draft.id, { name: draft.name, description: draft.description, nodes: draft.nodes, edges: draft.edges });
        persistLocal(saved.topology);
        sourceId = saved.topology.id;
      }
      const res = await cloneTopology(sourceId);
      setTopologies((prev) => [...prev.filter((t) => t.id !== res.topology.id), res.topology]);
      adopt(res.topology);
      pushToast({ ok: true, text: "Cloned " + res.topology.name });
    } catch (err) { pushToast({ ok: false, text: err.message }); }
    finally { setBusy(false); }
  };

  const createNew = async () => {
    if (dirty && !window.confirm("Discard unsaved changes?")) return;
    setBusy(true);
    try {
      const res = await createTopology({
        name: "Custom topology",
        description: "Custom agent and memory graph.",
        nodes: [{ id: "agent_supervisor", kind: "agent", label: "Supervisor", role: "supervisor", x: 366, y: 188 }],
        edges: [],
      });
      setTopologies((prev) => [...prev, res.topology]);
      adopt(res.topology);
    } catch (err) { pushToast({ ok: false, text: err.message }); }
    finally { setBusy(false); }
  };

  const remove = async () => {
    if (!draft || draft.builtin) return;
    if (!window.confirm("Delete topology “" + draft.name + "”?")) return;
    setBusy(true);
    try {
      await deleteTopology(draft.id);
      const next = topologies.filter((t) => t.id !== draft.id);
      setTopologies(next);
      if (next[0]) adopt(next[0]);
      else setDraft(null);
      pushToast({ ok: true, text: "Deleted topology" });
    } catch (err) { pushToast({ ok: false, text: err.message }); }
    finally { setBusy(false); }
  };

  const launch = async () => {
    if (!draft) return;
    const topo = dirty ? await save() : draft;
    if (!topo) return;
    onLaunchMission?.(topo.id);
  };

  const addNode = (kind) => {
    const id = uid(kind === "memory" ? "mem" : "agent");
    const count = draft.nodes.length;
    const box = kind === "memory" ? BOX.memory : BOX.agent;
    const node = kind === "memory"
      ? { id, kind, label: "Project Memory", scopeType: "project", x: 24 + (count % 4) * 28, y: 24 + (count % 3) * 24 }
      : { id, kind, label: "Agent", role: "coder", x: 48 + (count % 4) * 28, y: 80 + (count % 3) * 24 };
    node.x = Math.min(node.x, VIEW.w - box.w);
    node.y = Math.min(node.y, VIEW.h - box.h);
    setDraft((d) => ({ ...d, nodes: [...d.nodes, node] }));
    setSelected({ type: "node", id });
    setInspectorTab("node");
  };

  const cyclePill = (edge, event) => {
    event.stopPropagation();
    if (edge.access === "RW") {
      setDraft((d) => ({ ...d, edges: d.edges.filter((e) => e.id !== edge.id) }));
      setSelected((cur) => (cur?.id === edge.id ? null : cur));
      return;
    }
    const access = edge.access === "R" ? "RW" : "R";
    setDraft((d) => ({ ...d, edges: d.edges.map((e) => (e.id === edge.id ? { ...e, access } : e)) }));
  };

  const patchNode = (id, patch) => {
    setDraft((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)) }));
  };

  const setMemoryAccess = (agentId, memoryId, access) => {
    setDraft((d) => {
      const edges = d.edges.filter((e) => !(e.kind === "memory" && ((e.from === agentId && e.to === memoryId) || (e.to === agentId && e.from === memoryId))));
      if (access === "R" || access === "RW") edges.push({ id: uid("e"), from: agentId, to: memoryId, kind: "memory", access });
      return { ...d, edges };
    });
  };

  const toggleControl = (from, to) => {
    setDraft((d) => {
      const exists = d.edges.some((e) => e.kind === "control" && e.from === from && e.to === to);
      const edges = d.edges.filter((e) => !(e.kind === "control" && e.from === from && e.to === to));
      if (!exists) edges.push({ id: uid("e"), from, to, kind: "control" });
      return { ...d, edges };
    });
  };

  const togglePeer = (a, b) => {
    setDraft((d) => {
      const exists = d.edges.some((e) => e.kind === "peer" && ((e.from === a && e.to === b) || (e.from === b && e.to === a)));
      const edges = d.edges.filter((e) => !(e.kind === "peer" && ((e.from === a && e.to === b) || (e.from === b && e.to === a))));
      if (!exists) edges.push({ id: uid("e"), from: a, to: b, kind: "peer" });
      return { ...d, edges };
    });
  };

  const selectedNode = selected?.type === "node" ? draft?.nodes?.find((n) => n.id === selected.id) : null;
  const selectedEdge = selected?.type === "edge" ? draft?.edges?.find((e) => e.id === selected.id) : null;
  const scopeOptions = (type) => scopes.filter((s) => s.scopeType === type).map((s) => ({ value: s.id, label: s.name }));

  return (
    <div className="topo-studio" data-topology-studio="1">
      <div className="topo-top">
        <div className="topo-pills scroll-thin" role="tablist" aria-label="Topologies">
          {topologies.map((topo) => (
            <button
              key={topo.id}
              type="button"
              role="tab"
              aria-selected={draft?.id === topo.id}
              className={"topo-pill" + (draft?.id === topo.id ? " on" : "")}
              onClick={() => requestSelect(topo)}
              data-topology={topo.id}
            >
              {topo.name}
            </button>
          ))}
        </div>
        <div className="topo-actions">
          <Button variant="ghost" onClick={clone} disabled={!draft || busy} data-action="clone-topology"><Copy size={13} /> Clone</Button>
          <Button variant="ghost" onClick={createNew} disabled={busy} data-action="new-topology"><Plus size={13} /> New</Button>
          <Button variant={dirty ? "primary" : "secondary"} onClick={save} disabled={!draft || !dirty || busy} data-action="save-topology">
            <Save size={13} /> {dirty ? "Save *" : "Save"}
          </Button>
          <Button variant="ghost" onClick={remove} disabled={!draft || draft.builtin || busy} data-action="delete-topology"><Trash2 size={13} /> Delete</Button>
          <Button variant="primary" onClick={launch} disabled={!draft || busy} data-action="launch-topology">
            <Rocket size={13} /> Launch Mission with Topology
          </Button>
        </div>
      </div>

      <div className="topo-body">
        <div className="topo-canvas-col">
          <div className="topo-toolbar">
            <Button variant="secondary" onClick={() => addNode("agent")} disabled={!draft} data-action="add-agent"><UserRound size={13} /> Add Agent</Button>
            <Button variant="secondary" onClick={() => addNode("memory")} disabled={!draft} data-action="add-memory"><Database size={13} /> Add Memory</Button>
            <Button variant="ghost" onClick={() => {
              if (!selected) return;
              const id = selected.id;
              if (selected.type === "node") {
                setDraft((d) => ({ ...d, nodes: d.nodes.filter((n) => n.id !== id), edges: d.edges.filter((e) => e.from !== id && e.to !== id) }));
              } else setDraft((d) => ({ ...d, edges: d.edges.filter((e) => e.id !== id) }));
              setSelected(null);
            }} disabled={!selected} data-action="delete-selected"><Trash2 size={13} /> Delete selected</Button>
            <div className="topo-legend" aria-label="Edge legend">
              <span><i className="topo-swatch topo-swatch-control" /> Control</span>
              <span><i className="topo-swatch topo-swatch-peer" /> Peer</span>
              <span><i className="topo-swatch topo-swatch-memory" /> Memory R / RW</span>
            </div>
          </div>
          <svg
            ref={svgRef}
            className="topo-svg"
            viewBox={"0 0 " + VIEW.w + " " + VIEW.h}
            role="img"
            aria-label="Topology canvas"
            data-topology-canvas="1"
            onPointerDown={() => setSelected(null)}
          >
            <defs>
              <pattern id="topo-grid" width="24" height="24" patternUnits="userSpaceOnUse">
                <path d="M 24 0 L 0 0 0 24" className="topo-grid-line" />
              </pattern>
              <marker id="topo-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 1.2 L 8.5 5 L 0 8.8 Z" className="topo-arrow-head" />
              </marker>
              <marker id="topo-peer" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 1.2 L 8.5 5 L 0 8.8 Z" className="topo-peer-head" />
              </marker>
            </defs>
            <rect width={VIEW.w} height={VIEW.h} className="topo-bg" />
            <rect width={VIEW.w} height={VIEW.h} fill="url(#topo-grid)" />
            {(draft?.edges || []).map((edge) => {
              const geo = edgeGeometry(edge, draft.nodes);
              if (!geo) return null;
              const cls = "topo-edge topo-edge-" + edge.kind + (edge.kind === "memory" ? " topo-edge-" + (edge.access === "RW" ? "rw" : "r") : "") + (selected?.id === edge.id ? " topo-edge-on" : "");
              const marker = edge.kind === "control" ? "url(#topo-arrow)" : edge.kind === "peer" ? "url(#topo-peer)" : undefined;
              return (
                <g key={edge.id} data-edge={edge.id}>
                  <path d={"M " + geo.x1 + " " + geo.y1 + " L " + geo.x2 + " " + geo.y2} className={cls} markerEnd={marker} markerStart={edge.kind === "peer" ? marker : undefined} />
                  <path d={"M " + geo.x1 + " " + geo.y1 + " L " + geo.x2 + " " + geo.y2} className="topo-edge-hit" onClick={(event) => { event.stopPropagation(); setSelected({ type: "edge", id: edge.id }); }} />
                  {edge.kind === "memory" && (
                    <g
                      className={"topo-pill topo-pill-" + (edge.access === "RW" ? "rw" : "r")}
                      transform={(() => { const at = pillPositions.get(edge.id) || { x: geo.mx, y: geo.my }; return "translate(" + (at.x - 16) + " " + (at.y - 9) + ")"; })()}
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => cyclePill(edge, event)}
                      data-access-pill={edge.id}
                      data-access={edge.access || "R"}
                    >
                      <rect width="32" height="18" rx="9" />
                      <text x="16" y="12.5" textAnchor="middle">{edge.access === "RW" ? "RW" : "R"}</text>
                    </g>
                  )}
                </g>
              );
            })}
            {(draft?.nodes || []).map((node) => {
              const box = node.kind === "memory" ? BOX.memory : BOX.agent;
              const on = selected?.id === node.id;
              if (node.kind === "agent") {
                return (
                  <g
                    key={node.id}
                    className={"topo-node topo-agent" + (on ? " topo-node-on" : "")}
                    transform={"translate(" + node.x + " " + node.y + ")"}
                    onPointerDown={(event) => onNodePointerDown(event, node)}
                    data-node={node.id}
                    data-kind="agent"
                  >
                    <rect width={box.w} height={box.h} rx="8" />
                    <text className="topo-kicker" x="12" y="18">{String(node.role || "agent").slice(0, 12).toUpperCase()}</text>
                    <text className={"topo-tier topo-tier-" + (node.modelTier || "balanced")} x={box.w - 10} y="18" textAnchor="end">{String(node.modelTier || "balanced").toUpperCase()}</text>
                    <text className="topo-label" x="12" y="40">{String(node.label || "").slice(0, 18)}</text>
                    {node.model && <text className="topo-model" x="12" y="55">{String(node.model).slice(0, 22)}</text>}
                  </g>
                );
              }
              return (
                <g
                  key={node.id}
                  className={"topo-node topo-memory topo-mem-" + (node.scopeType || "project") + (on ? " topo-node-on" : "")}
                  transform={"translate(" + node.x + " " + node.y + ")"}
                  onPointerDown={(event) => onNodePointerDown(event, node)}
                  data-node={node.id}
                  data-kind="memory"
                >
                  <rect x="0" y="12" width={box.w} height="48" rx="6" />
                  <ellipse cx={box.w / 2} cy="14" rx={box.w / 2} ry="12" />
                  <ellipse cx={box.w / 2} cy="58" rx={box.w / 2 - 1} ry="10" className="topo-cyl-foot" />
                  <text className="topo-kicker" x="12" y="32">{SCOPE_LABEL[node.scopeType] || "Memory"}</text>
                  <text className="topo-label" x="12" y="46">{String(node.label || "").slice(0, 20)}</text>
                </g>
              );
            })}
          </svg>
        </div>

        <aside className="topo-inspector" data-inspector="1">
          <div className="topo-inspector-tabs" role="tablist" aria-label="Inspector">
            <button type="button" role="tab" aria-selected={inspectorTab === "node"} className={inspectorTab === "node" ? "on" : ""} onClick={() => setInspectorTab("node")} data-inspector-tab="node">Node & Links</button>
            <button type="button" role="tab" aria-selected={inspectorTab === "scopes"} className={inspectorTab === "scopes" ? "on" : ""} onClick={() => setInspectorTab("scopes")} data-inspector-tab="scopes">Memory Scopes</button>
          </div>
          {inspectorTab === "scopes" ? (
            <MemoryScopesTab scopes={scopes} setScopes={setScopes} />
          ) : !draft ? (
            <div className="mono text-[11px] text-white/45 p-3">Loading topologies…</div>
          ) : (
            <div className="topo-inspector-body scroll-thin">
              <label className="pb-field">
                <span>Topology name</span>
                <Input value={draft.name} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} aria-label="Topology name" />
              </label>
              <label className="pb-field">
                <span>Description</span>
                <Input value={draft.description || ""} onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))} aria-label="Topology description" />
              </label>
              {!selectedNode && !selectedEdge && (
                <p className="mono text-[11px] text-white/45">Select a node to edit its role and links, or click an R / RW pill to cycle access. Off removes the memory edge.</p>
              )}
              {selectedEdge && (
                <div className="topo-link-card">
                  <div className="mono text-[10px] tracking-[0.14em] text-white/45">EDGE · {selectedEdge.kind.toUpperCase()}</div>
                  <div className="text-[12px]">{selectedEdge.from} → {selectedEdge.to}</div>
                  {selectedEdge.kind === "memory" && (
                    <div className="topo-seg" role="group" aria-label="Edge access">
                      {["R", "RW"].map((access) => (
                        <button key={access} type="button" className={selectedEdge.access === access ? "on" : ""} onClick={() => setDraft((d) => ({ ...d, edges: d.edges.map((e) => e.id === selectedEdge.id ? { ...e, access } : e) }))}>{access}</button>
                      ))}
                      <button type="button" onClick={() => { setDraft((d) => ({ ...d, edges: d.edges.filter((e) => e.id !== selectedEdge.id) })); setSelected(null); }}>Off</button>
                    </div>
                  )}
                </div>
              )}
              {selectedNode && (
                <div className="topo-link-card" data-selected-node={selectedNode.id}>
                  <div className="mono text-[10px] tracking-[0.14em] text-white/45">{selectedNode.kind === "agent" ? "AGENT" : "MEMORY"}</div>
                  <label className="pb-field">
                    <span>Label</span>
                    <Input value={selectedNode.label} onChange={(e) => patchNode(selectedNode.id, { label: e.target.value })} aria-label="Node label" />
                  </label>
                  {selectedNode.kind === "agent" ? (
                    <>
                      <label className="pb-field">
                        <span>Role</span>
                        <Input value={selectedNode.role || ""} onChange={(e) => patchNode(selectedNode.id, { role: e.target.value })} aria-label="Node role" />
                      </label>
                      <label className="pb-field">
                        <span>Agent id (optional)</span>
                        <Input value={selectedNode.agentId || ""} onChange={(e) => patchNode(selectedNode.id, { agentId: e.target.value || undefined })} aria-label="Agent id" />
                      </label>
                      <label className="pb-field">
                        <span>Model tier</span>
                        <Select
                          ariaLabel="Model tier"
                          value={selectedNode.modelTier || "balanced"}
                          onValueChange={(modelTier) => patchNode(selectedNode.id, { modelTier })}
                          options={[
                            { value: "reasoning", label: "Reasoning (Lead / Architect)" },
                            { value: "balanced", label: "Balanced (Coder / Reviewer)" },
                            { value: "fast", label: "Fast (QA / Verifier)" },
                          ]}
                        />
                      </label>
                      <label className="pb-field">
                        <span>Model override (optional)</span>
                        <Input value={selectedNode.model || ""} onChange={(e) => patchNode(selectedNode.id, { model: e.target.value || undefined })} placeholder="e.g. grok-4, claude-sonnet-4" aria-label="Model override" />
                      </label>
                      <div className="mono text-[10px] tracking-[0.14em] text-white/45 mt-2">MEMORY ACCESS</div>
                      {(draft.nodes || []).filter((n) => n.kind === "memory").map((mem) => {
                        const link = memoryLink(draft.edges, selectedNode.id, mem.id);
                        const access = link ? (link.access === "RW" ? "RW" : "R") : "off";
                        return (
                          <div key={mem.id} className="topo-link-row">
                            <span className="truncate">{mem.label}</span>
                            <div className="topo-seg" role="group" aria-label={"Access to " + mem.label}>
                              {[["off", "Off"], ["R", "R"], ["RW", "RW"]].map(([value, label]) => (
                                <button key={value} type="button" className={access === value ? "on" : ""} onClick={() => setMemoryAccess(selectedNode.id, mem.id, value)}>{label}</button>
                              ))}
                            </div>
                          </div>
                        );
                      })}
                      <div className="mono text-[10px] tracking-[0.14em] text-white/45 mt-2">AGENT LINKS</div>
                      {(draft.nodes || []).filter((n) => n.kind === "agent" && n.id !== selectedNode.id).map((other) => {
                        const control = draft.edges.some((e) => e.kind === "control" && e.from === selectedNode.id && e.to === other.id);
                        const peer = draft.edges.some((e) => e.kind === "peer" && ((e.from === selectedNode.id && e.to === other.id) || (e.from === other.id && e.to === selectedNode.id)));
                        return (
                          <div key={other.id} className="topo-link-row">
                            <span className="truncate">{other.label}</span>
                            <div className="topo-seg">
                              <button type="button" className={control ? "on" : ""} onClick={() => toggleControl(selectedNode.id, other.id)}>Control</button>
                              <button type="button" className={peer ? "on" : ""} onClick={() => togglePeer(selectedNode.id, other.id)}>Peer</button>
                            </div>
                          </div>
                        );
                      })}
                    </>
                  ) : (
                    <>
                      <label className="pb-field">
                        <span>Scope type</span>
                        <Select
                          ariaLabel="Scope type"
                          value={selectedNode.scopeType || "project"}
                          onValueChange={(scopeType) => patchNode(selectedNode.id, { scopeType, scopeId: scopeType === "global" ? undefined : selectedNode.scopeId })}
                          options={SCOPE_TYPES.map((value) => ({ value, label: SCOPE_LABEL[value] }))}
                        />
                      </label>
                      {(selectedNode.scopeType === "project" || selectedNode.scopeType === "domain") && (
                        <label className="pb-field">
                          <span>Scope</span>
                          <Select
                            ariaLabel="Scope id"
                            value={selectedNode.scopeId || ""}
                            onValueChange={(scopeId) => patchNode(selectedNode.id, { scopeId: scopeId || undefined })}
                            options={[{ value: "", label: selectedNode.scopeType === "project" ? "Use mission project" : "Unbound" }, ...scopeOptions(selectedNode.scopeType)]}
                          />
                        </label>
                      )}
                      {selectedNode.scopeType === "global" && <div className="mono text-[11px] text-white/50">Resolves to scopeId global.</div>}
                      {selectedNode.scopeType === "mission" && <div className="mono text-[11px] text-white/50">Resolves to the mission blackboard.</div>}
                      {selectedNode.scopeType === "private" && (
                        <label className="pb-field">
                          <span>Private scope id</span>
                          <Input value={selectedNode.scopeId || ""} onChange={(e) => patchNode(selectedNode.id, { scopeId: e.target.value || undefined })} aria-label="Private scope id" />
                        </label>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

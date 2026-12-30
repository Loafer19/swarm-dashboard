import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Copy, Crown, Plus, Rocket, Save, Trash2 } from "lucide-react";
import { Button, ConfirmDeleteButton, Input, Select } from "../ui/index.js";
import { pushToast } from "../toast.js";
import MemoryManager from "./MemoryManager.jsx";
import { TopologyCards } from "./TopologyExplain.jsx";
import {
  cloneTopology, createMemoryScope, createTopology, deleteMemoryScope, deleteTopology,
  listMemoryScopes, listRoles, listTopologies, localAgents as fetchLocalAgents, updateMemoryScope, updateTopology,
} from "../api.js";
import {
  AccessLegend, AccessMatrix, AddButton, HandbookPopover, LinkLegend, MobileAgents, RoleIcon, ScopeIcon,
  TopologyChart, useTopologyLayout,
} from "./TopologyMatrix.jsx";
import {
  accessOf, agentsOf, effectiveHeadId, guessHeadNode, memoryLink, SCOPE_LABEL, SCOPE_TYPES,
} from "./topologyMatrixModel.js";

const uid = (prefix) => prefix + "_" + Math.random().toString(36).slice(2, 8);
const snapOf = (t) => JSON.stringify({
  name: t?.name || "",
  description: t?.description || "",
  headNodeId: t?.headNodeId || null,
  nodes: t?.nodes || [],
  edges: t?.edges || [],
});

function revealInspector(panel) {
  let top = 0, bottom = window.innerHeight;
  let scroller = null;
  for (let el = panel.parentElement; el && el !== document.body; el = el.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(el).overflowY)) {
      scroller = el;
      const r = el.getBoundingClientRect();
      top = Math.max(top, r.top + el.clientTop);
      bottom = Math.min(bottom, r.top + el.clientTop + el.clientHeight);
      break;
    }
  }
  const nav = document.querySelector(".mobile-bottom-nav");
  if (nav) {
    const r = nav.getBoundingClientRect();
    if (r.height > 0 && r.top > top && r.top < bottom) bottom = r.top;
  }
  const r = panel.getBoundingClientRect();
  const visiblePart = Math.min(r.height, 140);
  if (r.top >= top - 1 && r.top + visiblePart <= bottom + 1) return;
  // The user may be viewing the lower part of an already open panel.
  if (r.top < top && Math.min(r.bottom, bottom) - top >= visiblePart) return;
  let delta;
  if (r.top < top) delta = r.top - top - 8;
  else {
    const target = Math.min(r.height, Math.max(180, (bottom - top) * 0.6));
    delta = r.top + target - bottom + 8;
    delta = Math.min(delta, r.top - top - 8);
  }
  if (Math.abs(delta) < 1) return;
  (scroller || window).scrollBy({ top: delta, behavior: "instant" });
}

function MemoryScopesTab({ scopes, setScopes }) {
  const reload = async () => {
    try {
      const s = await listMemoryScopes();
      setScopes(s.scopes || []);
    } catch {}
  };
  return (
    <div className="p-3 flex-1 min-w-0">
      <MemoryManager scopes={scopes} onRefresh={reload} showScopeCrud />
    </div>
  );
}

export default function TopologyStudio({ onLaunchMission }) {
  const [topologies, setTopologies] = useState([]);
  const [scopes, setScopes] = useState([]);
  const [roles, setRoles] = useState([]);
  const [agents, setAgents] = useState([]);
  const [draft, setDraft] = useState(null);
  const [savedSnap, setSavedSnap] = useState("");
  const [selected, setSelected] = useState(null);
  const [inspectorTab, setInspectorTab] = useState("node");
  const [busy, setBusy] = useState(false);
  const [hover, setHover] = useState(null);
  const [manual, setManual] = useState({});
  const [handbookPop, setHandbookPop] = useState(null);
  const stageRef = useRef(null);
  const inspectorRef = useRef(null);
  const [reveal, setReveal] = useState(0);
  const draftRef = useRef(null);
  draftRef.current = draft;

  const dirty = Boolean(draft) && snapOf(draft) !== savedSnap;

  const adopt = useCallback((topo) => {
    const next = JSON.parse(JSON.stringify(topo));
    const seeded = {};
    for (const n of next.nodes || []) {
      if (n.positioned && Number.isFinite(n.x) && Number.isFinite(n.y)) seeded[n.id] = { x: n.x, y: n.y };
    }
    setManual(seeded);
    setHover(null);
    setDraft(next);
    setSavedSnap(snapOf(next));
    setSelected(null);
  }, []);

  useEffect(() => {
    let cancel = false;
    (async () => {
      try {
        const [t, s, r, a] = await Promise.all([listTopologies(), listMemoryScopes(), listRoles().catch(() => ({ roles: [] })), fetchLocalAgents().catch(() => ({ agents: [] }))]);
        if (cancel) return;
        const list = t.topologies || [];
        setTopologies(list);
        setScopes(s.scopes || []);
        setRoles(r?.roles || []);
        setAgents(a?.agents || []);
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

  useEffect(() => {
    const onKey = (event) => {
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || document.activeElement?.isContentEditable) return;
      if (!selected || !draftRef.current) return;
      event.preventDefault();
      const id = selected.id;
      deleteSelection(selected);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected]);

  const deleteSelection = (sel) => {
    if (!sel) return;
    setDraft((d) => {
      if (!d) return d;
      if (sel.type !== "node") return { ...d, edges: d.edges.filter((e) => e.id !== sel.id) };
      const nodes = d.nodes.filter((n) => n.id !== sel.id);
      const edges = d.edges.filter((e) => e.from !== sel.id && e.to !== sel.id);
      const next = { ...d, nodes, edges };
      const head = effectiveHeadId(d);
      if (head === sel.id || (d.headNodeId && !nodes.some((n) => n.id === d.headNodeId))) {
        const replacement = guessHeadNode(next)?.id || null;
        if (replacement) next.headNodeId = replacement;
        else delete next.headNodeId;
        const label = nodes.find((n) => n.id === replacement)?.label;
        if (label) pushToast({ ok: true, text: "Head moved to " + label });
      }
      return next;
    });
    setSelected(null);
  };

  const persistLocal = (topo) => {
    setTopologies((prev) => prev.map((t) => (t.id === topo.id ? topo : t)));
    adopt(topo);
    // Saving the same topology should not undo positions the user just dragged.
    if (draftRef.current?.id === topo.id) setManual(manual);
  };

  const save = async () => {
    if (!draft) return null;
    setBusy(true);
    try {
      const res = await updateTopology(draft.id, {
        name: draft.name,
        description: draft.description,
        headNodeId: effectiveHeadId(draft),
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
        const saved = await updateTopology(draft.id, { name: draft.name, description: draft.description, headNodeId: effectiveHeadId(draft), nodes: draft.nodes, edges: draft.edges });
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
    const node = kind === "memory"
      ? { id, kind, label: "Project Memory", scopeType: "project", x: 24 + (count % 4) * 28, y: 24 + (count % 3) * 24 }
      : { id, kind, label: "Agent", role: "coder", x: 48 + (count % 4) * 28, y: 80 + (count % 3) * 24 };
    if (kind === "agent" && !agentsOf(draft).length) node.role = "architect";
    setDraft((d) => ({ ...d, nodes: [...d.nodes, node] }));
    setSelected({ type: "node", id });
    setInspectorTab("node");
    setReveal((n) => n + 1);
  };

  const cycleCell = (agentId, memoryId, access) => setMemoryAccess(agentId, memoryId, access || "off");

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

  const panelOpen = Boolean(selected);
  const headId = draft ? effectiveHeadId(draft) : null;

  const selectFromView = (id, type = "node") => {
    if (!id) { setSelected(null); return; }
    setSelected({ type, id });
    setInspectorTab("node");
    setReveal((n) => n + 1);
  };

  useLayoutEffect(() => {
    if (reveal && inspectorRef.current) revealInspector(inspectorRef.current);
  }, [reveal]);

  const layout = useTopologyLayout(stageRef, draft);

  const moveNode = (id, pos, done) => {
    if (done || !pos) return;
    setManual((m) => ({ ...m, [id]: pos }));
    setDraft((d) => d && ({ ...d, nodes: d.nodes.map((n) => (n.id === id ? { ...n, x: pos.x, y: pos.y, positioned: true } : n)) }));
  };

  const openHandbook = (books, el) => {
    const r = el.getBoundingClientRect();
    setHandbookPop({ books, x: r.left, y: r.bottom + 6 });
  };

  const setHead = (id) => setDraft((d) => d && ({ ...d, headNodeId: id }));

  const selectedNode = selected?.type === "node" ? draft?.nodes?.find((n) => n.id === selected.id) : null;
  const selectedEdge = selected?.type === "edge" ? draft?.edges?.find((e) => e.id === selected.id) : null;
  const scopeOptions = (type) => scopes.filter((s) => s.scopeType === type).map((s) => ({ value: s.id, label: s.name }));

  return (
    <div className="topo-studio" data-topology-studio="1">
      <div className="topo-top topo-top-actions">
        <div className="tx-studio-intro">Select a topology to inspect or edit its agents and memory access.</div>
        <div className="topo-actions">
          <Button variant="ghost" onClick={clone} disabled={!draft || busy} data-action="clone-topology"><Copy size={13} /> Clone</Button>
          <Button variant="ghost" onClick={createNew} disabled={busy} data-action="new-topology"><Plus size={13} /> New</Button>
          <Button variant={dirty ? "primary" : "secondary"} onClick={save} disabled={!draft || !dirty || busy} data-action="save-topology">
            <Save size={13} /> {dirty ? "Save *" : "Save"}
          </Button>
          <ConfirmDeleteButton label="Delete" tooltip={draft?.builtin ? "Built-in presets cannot be deleted" : "Delete custom topology"} disabled={!draft || draft.builtin || busy} dataAction="delete-topology" onConfirm={remove} />
          <Button variant="primary" onClick={launch} disabled={!draft || busy} data-action="launch-topology">
            <Rocket size={13} /> Launch Mission with Topology
          </Button>
        </div>
      </div>

      <TopologyCards topologies={topologies} draft={draft} onSelect={requestSelect} />

      <div
        ref={stageRef}
        className={"tm-stage" + (layout.side ? " side" : "")}
        data-layout={layout.side ? "side" : "stack"}
        style={{ "--tm-chart-cols": layout.chart + "fr", "--tm-matrix-cols": layout.matrix + "fr" }}
      >
        <section className="tm-chart-pane">
          <div className="tm-pane-bar">
            <AddButton kind="agent" onClick={() => addNode("agent")} disabled={!draft} />
            <span className="spacer" />
            <LinkLegend />
          </div>
          {draft && (
            <TopologyChart
              draft={draft}
              selectedId={selected?.id || null}
              hover={hover}
              onHover={setHover}
              onSelect={selectFromView}
              onMove={moveNode}
              onOpenHandbook={openHandbook}
              scopes={scopes}
              manual={manual}
            />
          )}
        </section>

        <section className="tm-matrix-pane">
          <div className="tm-pane-bar">
            <span className="tm-mobile-add"><AddButton kind="agent" onClick={() => addNode("agent")} disabled={!draft} /></span>
            <AddButton kind="memory" onClick={() => addNode("memory")} disabled={!draft} />
            <button type="button" className={"tm-scopes-btn" + (selected?.type === "scopes" ? " on" : "")} onClick={() => { setSelected({ type: "scopes", id: "scopes" }); setInspectorTab("scopes"); setReveal((n) => n + 1); }} aria-label="Memory scopes" title="Memory scopes" data-action="memory-scopes">
              <ScopeIcon scopeType="domain" size={14} />
            </button>
            <span className="spacer" />
            <AccessLegend />
          </div>
          {draft && (
            <>
              <div className="tm-matrix-scroll">
                <AccessMatrix
                  draft={draft}
                  selectedId={selected?.type === "node" ? selected.id : null}
                  hover={hover}
                  onHover={setHover}
                  onSelect={selectFromView}
                  onCycle={cycleCell}
                  onOpenHandbook={openHandbook}
                  scopes={scopes}
                />
              </div>
              <MobileAgents
                draft={draft}
                selectedId={selected?.type === "node" ? selected.id : null}
                onSelect={selectFromView}
                onCycle={cycleCell}
                onOpenHandbook={openHandbook}
                scopes={scopes}
              />
            </>
          )}
        </section>

        {panelOpen && <aside ref={inspectorRef} className="topo-inspector tm-inspector" data-inspector="1" aria-label="Topology settings">
          <div className="topo-inspector-tabs" role="tablist" aria-label="Inspector">
            <button type="button" role="tab" aria-selected={inspectorTab === "node"} className={inspectorTab === "node" ? "on" : ""} onClick={() => setInspectorTab("node")} data-inspector-tab="node">Node & Links</button>
            <button type="button" role="tab" aria-selected={inspectorTab === "scopes"} className={inspectorTab === "scopes" ? "on" : ""} onClick={() => setInspectorTab("scopes")} data-inspector-tab="scopes">Memory Scopes</button>
            <button type="button" className="tm-del" onClick={() => setSelected(null)} data-action="close-inspector" aria-label="Close settings" title="Close settings">×</button>
          </div>
          {inspectorTab === "scopes" ? (
            <MemoryScopesTab scopes={scopes} setScopes={setScopes} />
          ) : !draft ? (
            <div className="mono text-[11px] text-white/45 p-3">Loading topologies…</div>
          ) : (
            <div className="topo-inspector-body scroll-thin">
              <div className="tm-inspector-meta">
                <label className="pb-field">
                  <span>Topology name</span>
                  <Input value={draft.name} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} aria-label="Topology name" />
                </label>
                <label className="pb-field">
                  <span>Description</span>
                  <Input value={draft.description || ""} onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))} aria-label="Topology description" />
                </label>
              </div>
              {!selectedNode && !selectedEdge && (
                <p className="mono text-[11px] text-white/45">Select a node to edit its role and links, or click a matrix cell or mobile chip to cycle access. Off removes the memory edge.</p>
              )}
              {selectedEdge && (
                <div className="topo-link-card">
                  <div className="tm-insp-actions"><span className="mono text-[10px] tracking-[0.14em] text-white/45">EDGE · {selectedEdge.kind.toUpperCase()}</span><span className="spacer" /><button type="button" className="tm-del" onClick={() => deleteSelection(selected)} data-action="delete-selected" aria-label="Delete selected" title="Delete selected"><Trash2 size={13} aria-hidden="true" /></button></div>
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
                  <div className="tm-insp-actions">
                    <div className="mono text-[10px] tracking-[0.14em] text-white/45">{selectedNode.kind === "agent" ? "AGENT" : "MEMORY"}</div>
                    {selectedNode.kind === "agent" && (headId === selectedNode.id ? (
                      <span className="tm-head-state" data-head-state="1"><Crown size={13} aria-hidden="true" /> Head</span>
                    ) : (
                      <button type="button" className="tm-make-head" onClick={() => setHead(selectedNode.id)} data-action="make-head" title="Receives the goal and delivers the result">
                        <Crown size={13} aria-hidden="true" /> Make head
                      </button>
                    ))}
                    <span className="spacer" />
                    <button type="button" className="tm-del" onClick={() => deleteSelection(selected)} data-action="delete-selected" aria-label="Delete selected" title="Delete selected"><Trash2 size={13} aria-hidden="true" /></button>
                  </div>
                  <label className="pb-field">
                    <span>Label</span>
                    <Input value={selectedNode.label} onChange={(e) => patchNode(selectedNode.id, { label: e.target.value })} aria-label="Node label" />
                  </label>
                  {selectedNode.kind === "agent" ? (
                    <>
                      <label className="pb-field">
                        <span>Role</span>
                        <Select
                          ariaLabel="Node role"
                          value={selectedNode.role || "worker"}
                          onValueChange={(roleId) => {
                            const found = roles.find((r) => r.id === roleId);
                            patchNode(selectedNode.id, {
                              role: roleId,
                              ...(found?.modelTier ? { modelTier: found.modelTier } : {}),
                            });
                          }}
                          options={(() => {
                            const cur = selectedNode.role || "worker";
                            const list = roles.map((r) => ({ value: r.id, label: r.name + " · " + r.baseType }));
                            if (cur && !list.some((o) => o.value === cur)) list.unshift({ value: cur, label: cur });
                            return list.length ? list : [{ value: cur || "worker", label: cur || "worker" }];
                          })()}
                        />
                      </label>
                      <label className="pb-field">
                        <span>Assigned agent (optional)</span>
                        <Select
                          ariaLabel="Assigned agent"
                          value={selectedNode.agentId || "__any__"}
                          onValueChange={(v) => patchNode(selectedNode.id, { agentId: v === "__any__" ? undefined : v })}
                          options={(() => {
                            const cur = selectedNode.agentId || "";
                            const opts = [
                              { value: "__any__", label: "Any agent matching role" },
                              ...agents.map((ag) => ({ value: ag.id, label: ag.name + (ag.role ? " (" + ag.role + ")" : "") })),
                            ];
                            if (cur && !opts.some((o) => o.value === cur)) opts.push({ value: cur, label: cur });
                            return opts;
                          })()}
                        />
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
                      <div className="tm-inspector-groups">
                        <div className="tm-inspector-group">
                          <div className="mono text-[10px] tracking-[0.14em] text-white/45">MEMORY ACCESS</div>
                          <div className="tm-inspector-links">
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
                          </div>
                        </div>
                        <div className="tm-inspector-group">
                          <div className="mono text-[10px] tracking-[0.14em] text-white/45">AGENT LINKS</div>
                          <div className="tm-inspector-links">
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
                          </div>
                        </div>
                      </div>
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
        </aside>}
      </div>
      <HandbookPopover pop={handbookPop} onClose={() => setHandbookPop(null)} />
    </div>
  );
}

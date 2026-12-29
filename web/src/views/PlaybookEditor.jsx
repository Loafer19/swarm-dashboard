import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle, ArrowDown, ArrowLeft, ArrowUp, Check, ChevronDown, ChevronRight,
  Cpu, Hand, Link2, Maximize2, Plus, Split, Trash2, User, Workflow, X, ZoomIn, ZoomOut,
} from "lucide-react";
import { api } from "../api.js";
import { Button, Input, Select, Textarea, Toggle } from "../ui/index.js";
import { pushToast } from "../toast.js";
import "./playbook-editor.css";

const TYPE_META = {
  task: { label: "Task", icon: User },
  mission: { label: "Mission", icon: Cpu },
  gate: { label: "Gate", icon: Hand },
};

const AUTONOMY_OPTIONS = [
  { value: "full_auto", label: "Full auto (implement + PR)" },
  { value: "pr_only", label: "PR only (no merge)" },
  { value: "pr_with_approval", label: "PR + human approval" },
  { value: "plan_only", label: "Plan only (no code edits)" },
];

const STEP_TYPE_OPTIONS = [
  { value: "task", label: "Task (single agent)" },
  { value: "mission", label: "Mission (multi-agent squad)" },
  { value: "gate", label: "Human approval gate" },
];

function uid() {
  return "step_" + Math.random().toString(36).slice(2, 9);
}

function makeStep(label = "", dependsOn = [], type = "task") {
  return {
    id: uid(),
    type,
    label,
    agentId: "",
    promptTemplate: label ? "{{task}}\n\nUpstream:\n{{upstream_outputs}}" : "{{task}}",
    requireApproval: type === "gate",
    gate: type === "gate",
    gateConfig: type === "gate" ? { kind: "human", show: [], prompt: "" } : null,
    mission: type === "mission" ? {
      topologyId: "",
      goalTemplate: "{{task}}",
      autonomyPolicy: "full_auto",
      budgetCapUsd: "",
      maxCycles: 6,
      maxWorkers: 4,
      requireIntegrationGate: false,
    } : null,
    inputs: [],
    estimatedSec: type === "gate" ? 30 : 120,
    dependsOn,
    fanout: null,
  };
}

function blankPlaybook() {
  const a = { ...makeStep("Planner", [], "task"), promptTemplate: "{{task}}" };
  const b = makeStep("Coder", [a.id], "task");
  return {
    name: "",
    description: "",
    projectId: "",
    budgetCapUsd: 10,
    approveBeforePush: true,
    steps: [a, b],
  };
}

function normalize(pb) {
  if (!pb) return blankPlaybook();
  return {
    ...pb,
    name: pb.name || "",
    description: pb.description || "",
    projectId: pb.projectId || "",
    budgetCapUsd: pb.budgetCapUsd ?? 10,
    approveBeforePush: Boolean(pb.approveBeforePush),
    steps: (pb.steps || []).map((s, i) => ({
      ...s,
      id: s.id || ("step-" + (i + 1)),
      type: s.type || "task",
      label: s.label || "",
      agentId: s.agentId || "",
      promptTemplate: s.promptTemplate || "{{task}}",
      requireApproval: s.type === "gate" ? true : Boolean(s.requireApproval || s.gate),
      gate: s.type === "gate" ? true : Boolean(s.requireApproval || s.gate),
      estimatedSec: s.estimatedSec ?? (s.type === "gate" ? 30 : 120),
      dependsOn: Array.isArray(s.dependsOn) ? [...s.dependsOn] : (i === 0 ? [] : [pb.steps[i - 1].id]),
      inputs: Array.isArray(s.inputs) ? s.inputs.map((x) => ({ ...x })) : [],
      mission: s.type === "mission" ? {
        topologyId: s.mission?.topologyId || "",
        goalTemplate: s.mission?.goalTemplate || s.promptTemplate || "{{task}}",
        autonomyPolicy: s.mission?.autonomyPolicy || "full_auto",
        budgetCapUsd: s.mission?.budgetCapUsd ?? "",
        maxCycles: s.mission?.maxCycles ?? 6,
        maxWorkers: s.mission?.maxWorkers ?? 4,
        requireIntegrationGate: Boolean(s.mission?.requireIntegrationGate),
      } : null,
      gateConfig: s.type === "gate" ? {
        kind: "human",
        show: Array.isArray(s.gateConfig?.show) ? [...s.gateConfig.show] : [],
        prompt: s.gateConfig?.prompt || "",
      } : null,
      fanout: s.fanout?.enabled
        ? { enabled: true, maxWorkers: s.fanout.maxWorkers || 6, defaultAgentId: s.fanout.defaultAgentId || "" }
        : null,
    })),
  };
}

function reaches(steps, from, target) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const seen = new Set();
  const stack = [from];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === target) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const d of byId.get(cur)?.dependsOn || []) stack.push(d);
  }
  return false;
}

function fmtDur(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  if (sec < 60) return sec + "s";
  return Math.floor(sec / 60) + "m" + (sec % 60 ? " " + (sec % 60) + "s" : "");
}

function layout(steps, box) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const memo = new Map();
  const depth = (id, stack) => {
    if (memo.has(id)) return memo.get(id);
    if (stack.has(id)) return 0;
    stack.add(id);
    const deps = (byId.get(id)?.dependsOn || []).filter((d) => byId.has(d));
    const d = deps.length ? 1 + Math.max(...deps.map((x) => depth(x, stack))) : 0;
    stack.delete(id);
    memo.set(id, d);
    return d;
  };
  const cols = new Map();
  steps.forEach((s) => {
    const d = depth(s.id, new Set());
    if (!cols.has(d)) cols.set(d, []);
    cols.get(d).push(s);
  });
  const keys = [...cols.keys()].sort((a, b) => a - b);
  const maxRows = Math.max(1, ...keys.map((k) => cols.get(k).length));
  const pos = new Map();
  const height = box.pad * 2 + maxRows * box.h + (maxRows - 1) * box.rowGap;
  keys.forEach((k, ci) => {
    const list = cols.get(k);
    const colH = list.length * box.h + (list.length - 1) * box.rowGap;
    const startY = (height - colH) / 2;
    list.forEach((s, ri) => {
      pos.set(s.id, {
        x: box.pad + ci * (box.w + box.colGap),
        y: startY + ri * (box.h + box.rowGap),
        col: ci,
        s,
      });
    });
  });
  const edges = [];
  for (const s of steps) {
    for (const dep of s.dependsOn || []) {
      const from = pos.get(dep);
      const to = pos.get(s.id);
      if (!from || !to) continue;
      const x1 = from.x + box.w;
      const y1 = from.y + box.h / 2;
      const x2 = to.x;
      const y2 = to.y + box.h / 2;
      const c = Math.max(24, Math.abs(x2 - x1) / 2);
      const skipsCol = Math.abs(to.col - from.col) > 1 && Math.abs(y2 - y1) < box.h * 0.75;
      const arch = skipsCol ? -Math.round(box.h * 1.25) : 0;
      const cy1 = y1 + arch;
      const cy2 = y2 + arch;
      const mx = (x1 + x2) / 2;
      const my = 0.125 * y1 + 0.375 * cy1 + 0.375 * cy2 + 0.125 * y2;
      edges.push({
        id: dep + ">" + s.id,
        from: dep,
        to: s.id,
        mx,
        my,
        d: "M " + x1 + " " + y1 + " C " + (x1 + c) + " " + cy1 + ", " + (x2 - c) + " " + cy2 + ", " + x2 + " " + y2,
      });
    }
  }
  const width = box.pad * 2 + Math.max(1, keys.length) * box.w + Math.max(0, keys.length - 1) * box.colGap;
  return { pos, edges, width, height, cols: keys.length };
}

function criticalPath(steps) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const memo = new Map();
  const t = (id, stack) => {
    if (memo.has(id)) return memo.get(id);
    if (stack.has(id)) return 0;
    stack.add(id);
    const s = byId.get(id);
    const deps = (s?.dependsOn || []).filter((d) => byId.has(d));
    const v = (Number(s?.estimatedSec) || 0) + (deps.length ? Math.max(...deps.map((d) => t(d, stack))) : 0);
    stack.delete(id);
    memo.set(id, v);
    return v;
  };
  return Math.max(0, ...steps.map((s) => t(s.id, new Set())));
}

function useEditorModel(initial, agents, projects, topologies) {
  const initialForm = useMemo(() => normalize(initial), [initial]);
  const initialSnapshot = useMemo(() => JSON.stringify(initialForm), [initialForm]);

  const [form, setForm] = useState(initialForm);
  const [selectedId, setSelectedId] = useState(() => {
    const join = initialForm.steps.find((s) => (s.dependsOn || []).length > 1);
    return (join || initialForm.steps[0])?.id || null;
  });
  const [selectedEdge, setSelectedEdge] = useState(null);
  const [errors, setErrors] = useState({ name: "", steps: {}, submit: "" });

  useEffect(() => {
    setForm(initialForm);
    const join = initialForm.steps.find((s) => (s.dependsOn || []).length > 1);
    setSelectedId((join || initialForm.steps[0])?.id || null);
    setSelectedEdge(null);
    setErrors({ name: "", steps: {}, submit: "" });
  }, [initialForm]);

  const dirty = useMemo(() => JSON.stringify(form) !== initialSnapshot, [form, initialSnapshot]);

  const set = (patch) => {
    setForm((f) => ({ ...f, ...patch }));
    if ("name" in patch) {
      setErrors((e) => (e.name ? { ...e, name: "", submit: "" } : e));
    }
  };

  const setStep = (id, patch) => {
    setForm((f) => ({
      ...f,
      steps: f.steps.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    }));
    if ("label" in patch) {
      setErrors((e) => {
        if (!e.steps?.[id]) return e;
        const nextSteps = { ...e.steps };
        delete nextSteps[id];
        return { ...e, steps: nextSteps, submit: "" };
      });
    }
  };

  const indexOf = (id) => form.steps.findIndex((s) => s.id === id);

  const move = (id, dir) => setForm((f) => {
    const i = f.steps.findIndex((s) => s.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= f.steps.length) return f;
    const steps = [...f.steps];
    [steps[i], steps[j]] = [steps[j], steps[i]];
    return { ...f, steps };
  });

  const removeStep = (id) => {
    setForm((f) => {
      if (f.steps.length <= 1) return f;
      const idx = f.steps.findIndex((s) => s.id === id);
      const nextSteps = f.steps
        .filter((s) => s.id !== id)
        .map((s) => ({
          ...s,
          dependsOn: (s.dependsOn || []).filter((d) => d !== id),
          inputs: (s.inputs || []).filter((inp) => inp.fromStepId !== id),
        }));
      if (selectedId === id) {
        const nextSel = nextSteps[Math.max(0, Math.min(idx, nextSteps.length - 1))]?.id || null;
        setSelectedId(nextSel);
      }
      return { ...f, steps: nextSteps };
    });
    setSelectedEdge((e) => (e && (e.from === id || e.to === id) ? null : e));
  };

  const addStep = (dependsOn) => {
    const deps = dependsOn ?? (form.steps.length ? [form.steps[form.steps.length - 1].id] : []);
    const s = makeStep("", deps);
    setForm((f) => ({ ...f, steps: [...f.steps, s] }));
    setSelectedId(s.id);
    setSelectedEdge(null);
    return s.id;
  };

  const insertAfter = (fromId, toId) => {
    const s = makeStep("", [fromId]);
    setForm((f) => {
      const steps = f.steps.map((x) => (
        x.id === toId
          ? { ...x, dependsOn: [...(x.dependsOn || []).filter((d) => d !== fromId), s.id] }
          : x
      ));
      const at = steps.findIndex((x) => x.id === toId);
      if (at >= 0) steps.splice(at, 0, s);
      else steps.push(s);
      return { ...f, steps };
    });
    setSelectedId(s.id);
    setSelectedEdge(null);
    return s.id;
  };

  const addDep = (fromId, toId) => {
    if (fromId === toId) {
      pushToast({ ok: false, text: "A step cannot depend on itself" });
      return false;
    }
    const to = form.steps.find((s) => s.id === toId);
    if (!to) return false;
    if ((to.dependsOn || []).includes(fromId)) {
      pushToast({ ok: false, text: "Dependency already exists" });
      return false;
    }
    if (reaches(form.steps, fromId, toId)) {
      pushToast({ ok: false, text: "That link would create a cycle" });
      return false;
    }
    setForm((f) => ({
      ...f,
      steps: f.steps.map((s) => (s.id === toId ? { ...s, dependsOn: [...(s.dependsOn || []), fromId] } : s)),
    }));
    setSelectedEdge(null);
    return true;
  };

  const removeDep = (fromId, toId) => {
    setForm((f) => ({
      ...f,
      steps: f.steps.map((s) => (
        s.id === toId ? { ...s, dependsOn: (s.dependsOn || []).filter((d) => d !== fromId) } : s
      )),
    }));
    setSelectedEdge((e) => (e && e.from === fromId && e.to === toId ? null : e));
  };

  const toggleDep = (id, depId) => {
    if (id === depId) {
      pushToast({ ok: false, text: "A step cannot depend on itself" });
      return;
    }
    const target = form.steps.find((s) => s.id === id);
    if (!target) return;
    const cur = new Set(target.dependsOn || []);
    if (cur.has(depId)) {
      removeDep(depId, id);
    } else {
      addDep(depId, id);
    }
  };

  const agentOptions = useMemo(
    () => [{ value: "", label: "Auto-match by role" }, ...agents.map((a) => ({ value: a.id, label: a.name + (a.role ? " · " + a.role : "") }))],
    [agents],
  );
  const projectOptions = useMemo(
    () => [{ value: "__none__", label: "None / choose on run" }, ...projects.map((p) => ({ value: p.id, label: p.name }))],
    [projects],
  );
  const topologyOptions = useMemo(
    () => [{ value: "", label: "Project default topology" }, ...topologies.map((t) => ({ value: t.id, label: t.name }))],
    [topologies],
  );
  const dependsOnTransitively = (id, target) => reaches(form.steps, id, target);
  const agentName = (id) => agents.find((a) => a.id === id)?.name || "Auto agent";

  return {
    form, dirty, errors, setErrors,
    set, setStep, move, removeStep, addStep, insertAfter, addDep, removeDep, toggleDep,
    dependsOnTransitively, selectedId, setSelectedId, selectedEdge, setSelectedEdge,
    indexOf, agentOptions, projectOptions, topologyOptions, agentName,
  };
}

function stepWho(s, m) {
  if (s.type === "mission") return m.topologyOptions.find((t) => t.value === (s.mission?.topologyId || ""))?.label || "Default topology";
  if (s.type === "gate") return "Human approval";
  return m.agentName(s.agentId);
}

function EditorDag({ steps, selectedId, onSelect, m }) {
  const wrapRef = useRef(null);
  const canvasRef = useRef(null);
  const [zoom, setZoom] = useState(1);
  const [auto, setAuto] = useState(true);
  const [avail, setAvail] = useState({ w: 0, h: 0 });
  const [link, setLink] = useState(null);

  const box = { w: 184, h: 80, colGap: 70, rowGap: 20, pad: 34 };
  const L = useMemo(() => layout(steps, box), [steps]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setAvail({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setAvail({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const fitScale = avail.w ? Math.min(1, (avail.w - 16) / L.width, avail.h ? (avail.h - 40) / L.height : 1) : 1;
  const scale = auto ? Math.max(0.15, fitScale) : zoom;

  const toCanvas = useCallback((e) => {
    const r = canvasRef.current?.getBoundingClientRect();
    if (!r) return { x: 0, y: 0 };
    return { x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale };
  }, [scale]);

  useEffect(() => {
    if (!link) return;
    const mv = (e) => {
      const el = document.elementFromPoint(e.clientX, e.clientY)?.closest?.("[data-ed-node]");
      const overId = el?.getAttribute("data-ed-node") || null;
      const pt = toCanvas(e);
      setLink((l) => (l ? { ...l, x: pt.x, y: pt.y, overId } : null));
    };
    const up = (e) => {
      const el = document.elementFromPoint(e.clientX, e.clientY)?.closest?.("[data-ed-node]");
      const target = el?.getAttribute("data-ed-node");
      if (target) m.addDep(link.from, target);
      setLink(null);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
    };
  }, [link, m, toCanvas]);

  useEffect(() => {
    if (!m.selectedEdge) return;
    const onKey = (e) => {
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable) return;
      e.preventDefault();
      m.removeDep(m.selectedEdge.from, m.selectedEdge.to);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [m.selectedEdge, m]);

  const idx = new Map(steps.map((s, i) => [s.id, i + 1]));

  return (
    <div
      className="pbe-dag pbe-dag-editable"
      ref={wrapRef}
      data-editor-dag="1"
      onClick={(e) => {
        if (e.target === e.currentTarget || e.target.classList.contains("pbe-dag-scroll") || e.target.classList.contains("pbe-dag-canvas")) {
          m.setSelectedEdge(null);
        }
      }}
    >
      <div className="pbe-dag-tools">
        {m.selectedEdge && (
          <button
            type="button"
            className="pbe-edge-del-pill mono"
            data-action="delete-selected-edge"
            onClick={() => m.removeDep(m.selectedEdge.from, m.selectedEdge.to)}
            title="Remove selected dependency (Delete)"
          >
            Link #{idx.get(m.selectedEdge.from)} → #{idx.get(m.selectedEdge.to)} <Trash2 size={11} />
          </button>
        )}
        <button type="button" aria-label="Zoom out" onClick={() => { setAuto(false); setZoom(Math.max(0.4, +(scale - 0.1).toFixed(2))); }}><ZoomOut size={13} /></button>
        <span className="mono">{Math.round(scale * 100)}%</span>
        <button type="button" aria-label="Zoom in" onClick={() => { setAuto(false); setZoom(Math.min(1.6, +(scale + 0.1).toFixed(2))); }}><ZoomIn size={13} /></button>
        <button type="button" aria-label="Fit" onClick={() => setAuto(true)}><Maximize2 size={13} /></button>
      </div>

      <div className="pbe-dag-hint mono">
        <Link2 size={12} /> Drag a node&apos;s right handle onto another node to link · + on a link inserts a step · click a link + Delete to unlink
      </div>

      <div className="pbe-dag-scroll scroll-thin">
        <div className="pbe-dag-sizer" style={{ width: L.width * scale, height: L.height * scale }}>
          <div className="pbe-dag-canvas" ref={canvasRef} style={{ width: L.width, height: L.height, transform: "scale(" + scale + ")" }}>
            <svg className="pbe-dag-svg" width={L.width} height={L.height}>
              {L.edges.map((e) => {
                const isSel = m.selectedEdge?.id === e.id;
                const isRel = selectedId && (e.from === selectedId || e.to === selectedId);
                return (
                  <g key={e.id}>
                    <path
                      d={e.d}
                      className={"pbe-edge" + (isSel ? " selected" : isRel ? " on" : "")}
                    />
                    <path
                      d={e.d}
                      className="pbe-edge-hit"
                      data-ed-edge={e.id}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        m.setSelectedEdge(isSel ? null : { id: e.id, from: e.from, to: e.to });
                      }}
                    />
                  </g>
                );
              })}
              {link && (() => {
                const p = L.pos.get(link.from);
                if (!p) return null;
                const x1 = p.x + box.w;
                const y1 = p.y + box.h / 2;
                return <path d={"M " + x1 + " " + y1 + " L " + link.x + " " + link.y} className="pbe-edge pbe-edge-draft" />;
              })()}
            </svg>

            {[...L.pos.values()].map(({ x, y, s }) => {
              const T = TYPE_META[s.type] || TYPE_META.task;
              const Icon = T.icon;
              const deps = (s.dependsOn || []).map((d) => idx.get(d)).filter(Boolean);
              const hasErr = Boolean(m.errors.steps?.[s.id]);
              const isDropTarget = link && link.overId === s.id;
              const dropInvalid = isDropTarget && (link.from === s.id || reaches(steps, link.from, s.id) || (s.dependsOn || []).includes(link.from));
              return (
                <div
                  key={s.id}
                  role="button"
                  tabIndex={0}
                  data-ed-node={s.id}
                  data-ed-type={s.type}
                  className={
                    "pbe-node pbe-node-" + s.type
                    + (selectedId === s.id ? " selected" : "")
                    + (hasErr ? " error" : "")
                    + (isDropTarget ? (dropInvalid ? " drop-invalid" : " drop-valid") : "")
                  }
                  style={{ left: x, top: y, width: box.w, height: box.h }}
                  onClick={() => { m.setSelectedEdge(null); onSelect?.(s.id); }}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); m.setSelectedEdge(null); onSelect?.(s.id); } }}
                >
                  <div className="pbe-node-top mono">
                    <span className="pbe-node-idx">{idx.get(s.id)}</span>
                    <span className={"pbe-type-chip pbe-type-" + s.type}><Icon size={11} strokeWidth={2} /> {T.label}</span>
                    {(s.requireApproval || s.gate) && s.type !== "gate" && <Hand size={11} className="pbe-node-hand" />}
                    {s.fanout?.enabled && <Split size={11} />}
                    <span className="pbe-node-dur mono">{fmtDur(s.estimatedSec)}</span>
                  </div>
                  <div className="pbe-node-label">{s.label || <em>Untitled step</em>}</div>
                  <div className="pbe-node-sub mono">{stepWho(s, m)}{deps.length ? " · after " + deps.join(", ") : ""}</div>
                  <span className="pbe-handle pbe-handle-in" aria-hidden="true" />
                  <span
                    className="pbe-handle pbe-handle-out"
                    title="Drag to another node to make it depend on this step"
                    data-ed-handle={s.id}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      const pt = toCanvas(e);
                      setLink({ from: s.id, x: pt.x, y: pt.y, overId: null });
                    }}
                    onClick={(e) => e.stopPropagation()}
                  />
                  <button
                    type="button"
                    className="pbe-node-add"
                    aria-label={"Add step after " + (s.label || "step")}
                    title="Add dependent step"
                    data-ed-add-after={s.id}
                    onClick={(e) => { e.stopPropagation(); m.addStep([s.id]); }}
                  >
                    <Plus size={11} />
                  </button>
                </div>
              );
            })}

            {L.edges.map((e) => (
              <button
                key={"ins-" + e.id}
                type="button"
                className="pbe-edge-add"
                style={{ left: e.mx, top: e.my }}
                aria-label="Insert step on this link"
                title="Insert step on this link"
                data-ed-insert={e.id}
                onClick={(ev) => { ev.stopPropagation(); m.insertAfter(e.from, e.to); }}
              >
                <Plus size={11} />
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function GeneralFields({ m, isBuiltin }) {
  return (
    <div className="pbe-general">
      {isBuiltin && (
        <div className="pb-note mono">
          Built-in preset. Edits are saved in place; use Duplicate to keep the original.
        </div>
      )}
      <label className="pb-field">
        <span>Name</span>
        <Input
          value={m.form.name}
          onChange={(e) => m.set({ name: e.target.value })}
          placeholder="e.g. Release checklist"
          data-field="playbook-name"
          aria-invalid={Boolean(m.errors.name)}
        />
        {m.errors.name && <span className="pbe-field-err mono"><AlertCircle size={11} /> {m.errors.name}</span>}
      </label>
      <label className="pb-field">
        <span>Description</span>
        <Input
          value={m.form.description}
          onChange={(e) => m.set({ description: e.target.value })}
          placeholder="What this workflow does"
          title={m.form.description || undefined}
          data-field="playbook-description"
        />
      </label>
      <div className="pbe-general-project">
        <label className="pb-field">
          <span>Project</span>
          <Select
            ariaLabel="Playbook project"
            value={m.form.projectId || "__none__"}
            onValueChange={(v) => m.set({ projectId: v === "__none__" ? "" : v })}
            options={m.projectOptions}
          />
        </label>
        <label className="pb-field">
          <span>Budget cap ($)</span>
          <Input
            type="number"
            min="0"
            step="1"
            value={m.form.budgetCapUsd}
            onChange={(e) => m.set({ budgetCapUsd: e.target.value })}
            className="mono"
            data-field="playbook-budget"
          />
        </label>
      </div>
      <div className="pbe-toggle-row">
        <Toggle
          id="pbe-ap"
          checked={Boolean(m.form.approveBeforePush)}
          onCheckedChange={(v) => m.set({ approveBeforePush: v })}
          label="Approve before push"
        />
      </div>
    </div>
  );
}

function StepForm({ s, m, hideIndex = false }) {
  if (!s) return <div className="pbe-empty mono">Select a step to edit its fields.</div>;
  const i = m.indexOf(s.id);
  const others = m.form.steps.filter((x) => x.id !== s.id);
  const earlier = m.form.steps.slice(0, i);
  const stepErr = m.errors.steps?.[s.id] || "";

  const changeType = (t) => m.setStep(s.id, {
    type: t,
    requireApproval: t === "gate" ? true : s.requireApproval,
    gate: t === "gate" ? true : s.gate,
    gateConfig: t === "gate" ? (s.gateConfig || { kind: "human", show: [], prompt: "" }) : null,
    mission: t === "mission" ? (s.mission || {
      topologyId: "",
      goalTemplate: s.promptTemplate || "{{task}}",
      autonomyPolicy: "full_auto",
      budgetCapUsd: "",
      maxCycles: 6,
      maxWorkers: 4,
      requireIntegrationGate: false,
    }) : null,
    estimatedSec: t === "gate" ? 30 : (s.estimatedSec || 120),
  });

  return (
    <div className="pbe-step-form" data-step-form={s.id}>
      <div className="pbe-step-head">
        {!hideIndex && <span className="pb-step-num mono">{i + 1}</span>}
        <Input
          value={s.label}
          onChange={(e) => m.setStep(s.id, { label: e.target.value })}
          placeholder="Step label (e.g. Planner)"
          className="flex-1"
          data-field="step-label"
          aria-invalid={Boolean(stepErr)}
        />
        <div className="pbe-step-actions">
          <Button variant="ghost" onClick={() => m.move(s.id, -1)} disabled={i <= 0} aria-label="Move step up"><ArrowUp size={13} /></Button>
          <Button variant="ghost" onClick={() => m.move(s.id, 1)} disabled={i >= m.form.steps.length - 1} aria-label="Move step down"><ArrowDown size={13} /></Button>
          <Button variant="ghost" onClick={() => m.removeStep(s.id)} disabled={m.form.steps.length <= 1} aria-label="Remove step"><Trash2 size={13} /></Button>
        </div>
      </div>
      {stepErr && <div className="pbe-field-err mono"><AlertCircle size={11} /> {stepErr}</div>}

      <div className="pbe-grid-3">
        <label className="pb-field">
          <span>Step type</span>
          <Select ariaLabel="Step type" value={s.type} onValueChange={changeType} options={STEP_TYPE_OPTIONS} />
        </label>
        {s.type === "task" && (
          <label className="pb-field">
            <span>Agent</span>
            <Select ariaLabel="Agent" value={s.agentId || ""} onValueChange={(v) => m.setStep(s.id, { agentId: v })} options={m.agentOptions} />
          </label>
        )}
        {s.type === "mission" && (
          <label className="pb-field">
            <span>Topology</span>
            <Select
              ariaLabel="Mission topology"
              value={s.mission?.topologyId || ""}
              onValueChange={(v) => m.setStep(s.id, { mission: { ...(s.mission || {}), topologyId: v } })}
              options={m.topologyOptions}
            />
          </label>
        )}
        <label className="pb-field">
          <span>Est. duration (s)</span>
          <Input
            type="number"
            min="5"
            step="15"
            value={s.estimatedSec}
            onChange={(e) => m.setStep(s.id, { estimatedSec: Number(e.target.value) || 30 })}
            className="mono"
          />
        </label>
      </div>

      <div className="pb-field">
        <span>Depends on</span>
        <div className="pbe-dep-chips">
          {others.map((o) => {
            const on = (s.dependsOn || []).includes(o.id);
            const cyc = !on && m.dependsOnTransitively(o.id, s.id);
            return (
              <button
                key={o.id}
                type="button"
                disabled={cyc}
                onClick={() => m.toggleDep(s.id, o.id)}
                data-dep-chip={o.id}
                data-dep-active={on ? "1" : "0"}
                className={"pbe-dep-chip mono" + (on ? " on" : "") + (cyc ? " dis" : "")}
                title={cyc ? "Would create a cycle" : (on ? "Click to remove dependency" : "Click to depend on " + (o.label || o.id))}
              >
                <span>{o.label || ("Step " + (m.indexOf(o.id) + 1))}</span>
                {on && <X size={11} className="pbe-dep-x" aria-hidden="true" />}
              </button>
            );
          })}
          {!others.length && <span className="pbe-hint mono">Only step · starts immediately</span>}
        </div>
        <span className="pbe-hint mono">No dependency = starts immediately. Click an active chip to unlink, or drag handles in the DAG.</span>
      </div>

      {s.type === "mission" ? (
        <>
          <label className="pb-field">
            <span>Mission goal template · <code>{"{{task}}"}</code> <code>{"{{steps.<id>.prUrl}}"}</code></span>
            <Textarea
              rows={4}
              value={s.mission?.goalTemplate ?? s.promptTemplate}
              onChange={(e) => m.setStep(s.id, { promptTemplate: e.target.value, mission: { ...(s.mission || {}), goalTemplate: e.target.value } })}
              className="mono text-[11px]"
            />
          </label>
          <div className="pbe-grid-3">
            <label className="pb-field">
              <span>Step budget ($)</span>
              <Input
                type="number"
                min="0"
                step="0.5"
                placeholder="remaining"
                value={s.mission?.budgetCapUsd ?? ""}
                onChange={(e) => m.setStep(s.id, { mission: { ...(s.mission || {}), budgetCapUsd: e.target.value } })}
                className="mono"
              />
            </label>
            <label className="pb-field">
              <span>Max cycles</span>
              <Input
                type="number"
                min="1"
                max="50"
                step="1"
                value={s.mission?.maxCycles ?? 6}
                onChange={(e) => m.setStep(s.id, { mission: { ...(s.mission || {}), maxCycles: Number(e.target.value) || 6 } })}
                className="mono"
              />
            </label>
            <label className="pb-field">
              <span>Max workers</span>
              <Input
                type="number"
                min="1"
                max="8"
                step="1"
                value={s.mission?.maxWorkers ?? 4}
                onChange={(e) => m.setStep(s.id, { mission: { ...(s.mission || {}), maxWorkers: Number(e.target.value) || 4 } })}
                className="mono"
              />
            </label>
          </div>
          <label className="pb-field">
            <span>Autonomy policy</span>
            <Select
              ariaLabel="Autonomy policy"
              value={s.mission?.autonomyPolicy || "full_auto"}
              onValueChange={(v) => m.setStep(s.id, { mission: { ...(s.mission || {}), autonomyPolicy: v } })}
              options={AUTONOMY_OPTIONS}
            />
          </label>
          {earlier.length > 0 && (
            <div className="pb-field">
              <span>Upstream artifact inputs</span>
              <div className="pbe-dep-chips">
                {earlier.map((prev) => {
                  const active = (s.inputs || []).some((inp) => inp.fromStepId === prev.id);
                  return (
                    <button
                      key={prev.id}
                      type="button"
                      onClick={() => {
                        const cur = Array.isArray(s.inputs) ? s.inputs : [];
                        const next = active
                          ? cur.filter((inp) => inp.fromStepId !== prev.id)
                          : [...cur, { fromStepId: prev.id, kind: "report" }];
                        m.setStep(s.id, { inputs: next });
                      }}
                      className={"pbe-dep-chip mono" + (active ? " on" : "")}
                    >
                      <span>{(prev.label || prev.id) + ".report"}</span>
                      {active && <X size={11} className="pbe-dep-x" aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <Toggle
            id={"pbe-ig-" + s.id}
            checked={Boolean(s.mission?.requireIntegrationGate)}
            onCheckedChange={(v) => m.setStep(s.id, { mission: { ...(s.mission || {}), requireIntegrationGate: v } })}
            label="Require integration gate"
          />
        </>
      ) : s.type === "gate" ? (
        <label className="pb-field">
          <span>Approval prompt shown to human</span>
          <Textarea
            rows={3}
            value={s.gateConfig?.prompt || ""}
            onChange={(e) => m.setStep(s.id, { gateConfig: { ...(s.gateConfig || { kind: "human", show: [] }), prompt: e.target.value } })}
            placeholder="Review the upstream report and approve to continue…"
          />
        </label>
      ) : (
        <>
          <label className="pb-field">
            <span>Prompt template · <code>{"{{task}}"}</code> <code>{"{{prev_output}}"}</code> <code>{"{{upstream_outputs}}"}</code></span>
            <Textarea
              rows={4}
              value={s.promptTemplate}
              onChange={(e) => m.setStep(s.id, { promptTemplate: e.target.value })}
              className="mono text-[11px]"
            />
          </label>
          <div className="pbe-toggles">
            <Toggle
              id={"pbe-fan-" + s.id}
              checked={Boolean(s.fanout?.enabled)}
              onCheckedChange={(v) => m.setStep(s.id, { fanout: v ? { enabled: true, maxWorkers: s.fanout?.maxWorkers || 6, defaultAgentId: s.fanout?.defaultAgentId || "" } : null })}
              label="Dynamic fan-out"
            />
            <Toggle
              id={"pbe-gate-" + s.id}
              checked={Boolean(s.requireApproval || s.gate)}
              onCheckedChange={(v) => m.setStep(s.id, { requireApproval: v, gate: v })}
              label="Manual approve gate before this step"
            />
          </div>
          {s.fanout?.enabled && (
            <div className="pbe-grid-2">
              <label className="pb-field">
                <span>Max parallel workers</span>
                <Input
                  type="number"
                  min="1"
                  max="8"
                  value={s.fanout.maxWorkers || 6}
                  onChange={(e) => m.setStep(s.id, { fanout: { ...s.fanout, maxWorkers: Math.min(8, Math.max(1, Number(e.target.value) || 6)) } })}
                  className="mono"
                />
              </label>
              <label className="pb-field">
                <span>Default worker agent</span>
                <Select
                  ariaLabel="Default worker agent"
                  value={s.fanout.defaultAgentId || ""}
                  onValueChange={(v) => m.setStep(s.id, { fanout: { ...s.fanout, defaultAgentId: v } })}
                  options={m.agentOptions}
                />
              </label>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function StepRows({ m }) {
  const idx = new Map(m.form.steps.map((s, i) => [s.id, i + 1]));
  const labelOf = new Map(m.form.steps.map((s) => [s.id, s.label]));
  return (
    <div className="pbe-rows">
      {m.form.steps.map((s, i) => {
        const T = TYPE_META[s.type] || TYPE_META.task;
        const Icon = T.icon;
        const on = m.selectedId === s.id;
        const deps = s.dependsOn || [];
        const hasErr = Boolean(m.errors.steps?.[s.id]);
        return (
          <div key={s.id} className={"pbe-row" + (on ? " selected" : "") + (hasErr ? " error" : "")} data-step-row={s.id}>
            <button
              type="button"
              className="pbe-row-main"
              onClick={() => { m.setSelectedEdge(null); m.setSelectedId(s.id); }}
              aria-expanded={on}
            >
              <span className="pbe-row-text">
                <span className="pbe-row-top">
                  <span className="pb-step-num mono">{i + 1}</span>
                  <span className="pbe-row-label" title={s.label || "Untitled step"}>{s.label || <em>Untitled step</em>}</span>
                  <span className="pbe-row-deps">
                    {deps.length
                      ? <span className="pbe-dep-mini mono" title={"after " + deps.map((d) => labelOf.get(d) || d).join(", ")}>← {deps.map((d) => idx.get(d)).join(", ")}</span>
                      : <span className="pbe-dep-mini mono start">start</span>}
                  </span>
                  {on ? <ChevronDown size={14} className="pbe-row-chev-mob" /> : null}
                  <ChevronRight size={14} className="pbe-row-chev" />
                </span>
                <span className="pbe-row-sub mono">
                  <span className={"pbe-type-chip pbe-type-" + s.type}><Icon size={10} strokeWidth={2} /> {T.label}</span>
                  <span className="truncate pbe-row-agent" title={stepWho(s, m)}>{stepWho(s, m)}</span>
                  <span className="pbe-row-dur">· {fmtDur(s.estimatedSec)}</span>
                </span>
              </span>
            </button>
            {on && (
              <div className="pbe-row-inline pbe-row-inline-mobile">
                <StepForm s={s} m={m} hideIndex />
              </div>
            )}
          </div>
        );
      })}
      <Button variant="secondary" onClick={() => m.addStep()} data-action="add-step" className="pbe-add-btn">
        <Plus size={13} /> Add step
      </Button>
    </div>
  );
}

export default function PlaybookEditor({ initial, agents = [], projects = [], topologies = [], onClose, onSaved }) {
  const editing = Boolean(initial?.id);
  const m = useEditorModel(initial, agents, projects, topologies);
  const [mobileTab, setMobileTab] = useState("steps");
  const [busy, setBusy] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const attemptClose = useCallback(() => {
    if (busy) return;
    if (m.dirty) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }, [busy, m.dirty, onClose]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") {
        if (confirmDiscard) {
          e.preventDefault();
          setConfirmDiscard(false);
          return;
        }
        e.preventDefault();
        attemptClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [attemptClose, confirmDiscard]);

  useEffect(() => {
    if (!m.dirty) return;
    const onBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [m.dirty]);

  const save = async () => {
    const nextErrors = { name: "", steps: {}, submit: "" };
    if (!m.form.name.trim()) nextErrors.name = "Playbook name is required";
    if (!m.form.steps.length) {
      nextErrors.submit = "Add at least one step";
    } else {
      for (const s of m.form.steps) {
        if (!s.label.trim()) nextErrors.steps[s.id] = "Step label is required";
      }
    }
    const invalidStepIds = Object.keys(nextErrors.steps);
    if (nextErrors.name || invalidStepIds.length || nextErrors.submit) {
      m.setErrors(nextErrors);
      if (nextErrors.name) {
        setMobileTab("general");
      } else if (invalidStepIds.length) {
        m.setSelectedId(invalidStepIds[0]);
        setMobileTab("steps");
      }
      pushToast({ ok: false, text: nextErrors.name || (invalidStepIds.length ? "Every step needs a label" : nextErrors.submit) });
      return;
    }

    setBusy(true);
    const body = {
      name: m.form.name.trim(),
      description: m.form.description || "",
      projectId: m.form.projectId || null,
      budgetCapUsd: Number(m.form.budgetCapUsd) || 0,
      approveBeforePush: Boolean(m.form.approveBeforePush),
      steps: m.form.steps.map((s) => {
        const type = s.type || "task";
        return {
          id: s.id,
          type,
          label: s.label.trim(),
          agentId: type === "task" ? (s.agentId || null) : null,
          promptTemplate: type === "mission" ? (s.mission?.goalTemplate || s.promptTemplate || "{{task}}") : (s.promptTemplate || "{{task}}"),
          requireApproval: type === "gate" ? true : Boolean(s.requireApproval || s.gate),
          gate: type === "gate" ? true : Boolean(s.requireApproval || s.gate),
          gateConfig: type === "gate" ? { kind: "human", show: s.gateConfig?.show || [], prompt: s.gateConfig?.prompt || "" } : null,
          mission: type === "mission" ? {
            topologyId: s.mission?.topologyId || null,
            goalTemplate: s.mission?.goalTemplate || "{{task}}",
            autonomyPolicy: s.mission?.autonomyPolicy || "full_auto",
            budgetCapUsd: s.mission?.budgetCapUsd !== "" && s.mission?.budgetCapUsd != null ? Number(s.mission.budgetCapUsd) : null,
            maxCycles: Number(s.mission?.maxCycles) || 6,
            maxWorkers: Number(s.mission?.maxWorkers) || 4,
            requireIntegrationGate: Boolean(s.mission?.requireIntegrationGate),
          } : null,
          inputs: type === "mission" ? (Array.isArray(s.inputs) ? s.inputs : []) : [],
          estimatedSec: Number(s.estimatedSec) || (type === "gate" ? 30 : 120),
          dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn : [],
          fanout: type === "task" && s.fanout?.enabled ? {
            enabled: true,
            maxWorkers: Math.min(8, Math.max(1, Number(s.fanout.maxWorkers) || 6)),
            defaultAgentId: s.fanout.defaultAgentId || null,
          } : null,
        };
      }),
    };

    try {
      const res = editing
        ? await api("/api/playbooks/" + initial.id, { method: "PUT", body: JSON.stringify(body) })
        : await api("/api/playbooks", { method: "POST", body: JSON.stringify(body) });
      pushToast({ ok: true, text: editing ? "Playbook updated" : "Playbook created" });
      onSaved(res.playbook);
    } catch (e) {
      const msg = e.message || "Failed to save playbook";
      m.setErrors((prev) => ({ ...prev, submit: msg }));
      pushToast({ ok: false, text: msg });
    } finally {
      setBusy(false);
    }
  };

  const sel = m.form.steps.find((s) => s.id === m.selectedId) || null;

  return (
    <div className="pbe-root pbe-a" data-playbook-editor="1">
      <div className="pbe-head">
        <button type="button" className="pbe-back" onClick={attemptClose} aria-label="Back to playbooks" data-action="editor-back">
          <ArrowLeft size={15} />
        </button>
        <Workflow size={16} className="pbe-head-icon" />
        <div className="pbe-head-titles">
          <div className="pbe-head-title">
            {editing ? "Edit playbook" : "New playbook"}
            {m.form.name ? <span className="pbe-head-name"> · {m.form.name}</span> : null}
          </div>
          <div className="pbe-head-sub mono">
            {m.form.steps.length} {m.form.steps.length === 1 ? "step" : "steps"} · ${Number(m.form.budgetCapUsd || 0).toFixed(2)} cap · ~{fmtDur(criticalPath(m.form.steps))}
            {initial?.builtin ? " · preset" : ""}
            {m.dirty ? " · unsaved" : ""}
          </div>
        </div>
        <div className="pbe-head-actions">
          <Button variant="ghost" onClick={attemptClose} disabled={busy} data-action="cancel-playbook">Cancel</Button>
          <Button variant="primary" onClick={save} disabled={busy} data-action="save-playbook">
            <Check size={14} /> {busy ? "Saving…" : (editing ? "Save changes" : "Create playbook")}
          </Button>
        </div>
      </div>

      {m.errors.submit && (
        <div className="pbe-error-banner mono" role="alert">
          <AlertCircle size={13} /> {m.errors.submit}
        </div>
      )}

      {confirmDiscard && (
        <div className="pbe-discard-bar" role="alertdialog" aria-label="Discard unsaved changes" data-discard-guard="1">
          <span className="mono">You have unsaved changes. Discard them and leave?</span>
          <div className="pbe-discard-actions">
            <Button variant="ghost" size="sm" onClick={() => setConfirmDiscard(false)} data-action="keep-editing">Keep editing</Button>
            <Button variant="danger" size="sm" onClick={onClose} data-action="discard-changes">Discard changes</Button>
          </div>
        </div>
      )}

      <div className="pbe-mobile-tabs" role="tablist">
        {[["general", "General"], ["steps", "Steps"], ["dag", "DAG"]].map(([k, l]) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={mobileTab === k}
            className={mobileTab === k ? "on" : ""}
            onClick={() => setMobileTab(k)}
            data-mobile-editor-tab={k}
          >
            {l}
          </button>
        ))}
      </div>

      <div className="pbe-a-body" data-mobile-tab={mobileTab}>
        <aside className="pbe-a-left scroll-thin">
          <section className="pbe-sec pbe-sec-general">
            <div className="pbe-sec-title mono">Playbook</div>
            <GeneralFields m={m} isBuiltin={Boolean(initial?.builtin)} />
          </section>
          <section className="pbe-sec pbe-sec-steps">
            <div className="pbe-sec-title mono">Steps · {m.form.steps.length}</div>
            <StepRows m={m} />
          </section>
        </aside>

        <section className="pbe-a-center">
          <div className="pbe-sec-title mono pbe-canvas-title">
            Live DAG · click a node to edit · drag handles to link
          </div>
          <EditorDag steps={m.form.steps} selectedId={m.selectedId} onSelect={m.setSelectedId} m={m} />
        </section>

        <aside className="pbe-a-right scroll-thin">
          <div className="pbe-sec-title mono">
            {sel ? ("Step " + (m.indexOf(sel.id) + 1) + " · " + (sel.label || "Untitled")) : "Step"}
          </div>
          <StepForm s={sel} m={m} />
        </aside>
      </div>
    </div>
  );
}

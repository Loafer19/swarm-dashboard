import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown, ArrowRight, ArrowUp, Check, Cpu, ExternalLink, FileText, RefreshCw, RotateCcw, Clock, Coins, Copy, GitBranch, Hand, Pencil, Play, Plus, ShieldCheck, Split, Square, Timer, Trash2, Waypoints, Workflow, X,
} from "lucide-react";
import { api, clearFinishedPlaybookRuns, deletePlaybookRun, listProjects, listTopologies } from "../api.js";
import { pushToast } from "../toast.js";
import { Badge, Button, ConfirmDeleteButton, Drawer, Hint, HistoryActions, HistoryItem, HistoryToolbar, countFinished, matchesHistoryFilter, Input, Modal, Panel, Select, Textarea, Toggle } from "../ui/index.js";
import StepActivity from "../features/StepActivity.jsx";
import { LoadError } from "../ui/LoadError.jsx";
import TopologyStudio from "../features/TopologyStudio.jsx";
import { MissionModeHint } from "../features/TopologyExplain.jsx";
import { isWsLive, onWsMessage } from "../wsBus.js";

const ACTIVE = new Set(["running", "waiting_approval", "waiting_gate"]);
const SEG_COLORS = ["var(--accent)", "#38bdf8", "#a78bfa", "#3ddc97", "#f5c542", "#ff2a85", "#22d3ee", "#fb923c"];

export function fmtSecs(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  if (sec < 60) return sec + "s";
  const m = Math.floor(sec / 60);
  if (m < 60) return m + "m " + String(sec % 60).padStart(2, "0") + "s";
  const h = Math.floor(m / 60);
  return h + "h " + String(m % 60).padStart(2, "0") + "m";
}
export function fmtTokens(n) {
  n = Number(n || 0);
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(Math.round(n));
}
export function fmtUsd(n) {
  n = Number(n || 0);
  if (n > 0 && n < 0.01) return "$" + n.toFixed(3);
  return "$" + n.toFixed(2);
}

const STATUS_META = {
  running: { label: "RUNNING", variant: "running" },
  waiting_approval: { label: "WAITING APPROVAL", variant: "stuck" },
  waiting_gate: { label: "WAITING GATE", variant: "stuck" },
  done: { label: "DONE", variant: "idle" },
  succeeded: { label: "DONE", variant: "idle" },
  failed: { label: "FAILED", variant: "error" },
  stopped: { label: "STOPPED", variant: "paused" },
  cancelled: { label: "CANCELLED", variant: "paused" },
  rejected: { label: "REJECTED", variant: "error" },
  budget_stopped: { label: "BUDGET STOPPED", variant: "error" },
  timed_out: { label: "TIMED OUT", variant: "stuck" },
};

function nodeKey(s, i) {
  return s?.id || s?.stepId || ("step-" + ((i || 0) + 1));
}

function visualStatus(s) {
  if (!s?.status) return "pending";
  if (s.status === "succeeded" || s.status === "done") return "succeeded";
  if (s.status === "running" || s.status === "starting") return "running";
  if (s.status === "waiting_gate" || s.status === "waiting_approval") return "waiting_gate";
  if (s.status === "failed" || s.status === "rejected") return "failed";
  if (s.status === "cancelled" || s.status === "stopped") return "cancelled";
  if (s.status === "skipped") return "skipped";
  return "pending";
}

function layerGroups(steps) {
  const nodes = (steps || []).map((s, i) => ({ ...s, _id: nodeKey(s, i) }));
  const byId = new Map(nodes.map((n) => [n._id, n]));
  const memo = new Map();
  const depth = (id, stack) => {
    if (!byId.has(id)) return 0;
    if (memo.has(id)) return memo.get(id);
    if (stack.has(id)) return 0;
    stack.add(id);
    const deps = (byId.get(id).dependsOn || []).filter((d) => byId.has(d));
    const d = deps.length ? 1 + Math.max(...deps.map((dep) => depth(dep, stack))) : 0;
    memo.set(id, d);
    stack.delete(id);
    return d;
  };
  const cols = new Map();
  for (const n of nodes) {
    const d = depth(n._id, new Set());
    if (!cols.has(d)) cols.set(d, []);
    cols.get(d).push(n);
  }
  return [...cols.keys()].sort((a, b) => a - b).map((d) => cols.get(d));
}

function fanoutCap(p) {
  return Math.max(1, Math.min(8, Math.round(Number(p?.fanout?.maxWorkers) || 4)));
}

function isFanoutChild(s, parentId) {
  return s.parentStepId === parentId || (s.isDynamic && (s.dependsOn || []).includes(parentId));
}

// Variant B: before launch, a fan-out planner is followed by ONE compact stacked-deck node
// ("Workers · up to ×N") instead of a tall stack of virtual workers, so the preview stays single-row.
function expandPreviewFanout(rawSteps) {
  const base = (rawSteps || []).map((s, i) => ({
    ...s,
    _id: nodeKey(s, i),
    dependsOn: Array.isArray(s.dependsOn) ? [...s.dependsOn] : [],
  }));
  const out = [...base];
  for (const p of base) {
    if (!p.fanout?.enabled) continue;
    if (base.some((s) => isFanoutChild(s, p._id))) continue;
    const maxW = fanoutCap(p);
    const deckId = p._id + "__deck";
    const deck = {
      id: deckId,
      _id: deckId,
      label: "Workers · up to ×" + maxW,
      isVirtualFanout: true,
      isDeck: true,
      maxWorkers: maxW,
      parentStepId: p._id,
      dependsOn: [p._id],
      status: "virtual",
    };
    // Downstream join steps wait for the deck instead of the planner directly.
    for (const node of out) {
      if (node._id === p._id || node._id === deckId) continue;
      if ((node.dependsOn || []).includes(p._id)) {
        node.dependsOn = [...new Set(node.dependsOn.map((d) => (d === p._id ? deckId : d)))];
      }
    }
    const at = out.findIndex((n) => n._id === p._id);
    out.splice(at + 1, 0, deck);
  }
  return out;
}

// Once a run has materialized dynamic children, report the REAL spawned count per planner.
function liveFanoutCounts(rawSteps) {
  const base = (rawSteps || []).map((s, i) => ({ ...s, _id: nodeKey(s, i) }));
  const counts = new Map();
  for (const p of base) {
    if (!p.fanout?.enabled) continue;
    const kids = base.filter((s) => s._id !== p._id && isFanoutChild(s, p._id));
    if (!kids.length) continue;
    counts.set(p._id, {
      count: kids.length,
      max: fanoutCap(p),
      active: kids.filter((k) => ["running", "starting", "queued"].includes(k.status)).length,
    });
  }
  return counts;
}

function layoutDag(steps, box, mini = false) {
  const expanded = expandPreviewFanout(steps);
  const groups = layerGroups(expanded);
  const pos = new Map();
  let bottom = box.pad;
  groups.forEach((col, ci) => {
    col.forEach((n, ri) => {
      const x = box.pad + ci * (box.w + box.colGap);
      const y = box.pad + ri * (box.h + box.rowGap);
      pos.set(n._id, { x, y, n });
      bottom = Math.max(bottom, y + box.h);
    });
  });
  const edges = [];
  for (const n of groups.flat()) {
    const to = pos.get(n._id);
    for (const dep of n.dependsOn || []) {
      const from = pos.get(dep);
      if (!from || !to) continue;
      const x1 = from.x + box.w;
      const y1 = from.y + box.h / 2;
      const x2 = to.x;
      const y2 = to.y + box.h / 2;
      const c = Math.max(18, (x2 - x1) / 2);
      const dashed = Boolean(from.n.isVirtualFanout || to.n.isVirtualFanout);
      edges.push({
        id: dep + ">" + n._id,
        dashed,
        d: "M " + x1 + " " + y1 + " C " + (x1 + c) + " " + y1 + ", " + (x2 - c) + " " + y2 + ", " + x2 + " " + y2,
      });
    }
  }
  const width = box.pad * 2 + groups.length * box.w + Math.max(0, groups.length - 1) * box.colGap;
  return { pos, edges, width: Math.max(width, box.w + box.pad * 2), height: bottom + box.pad };
}

function StatusPill({ status }) {
  const m = STATUS_META[status] || { label: String(status || "").toUpperCase(), variant: "paused" };
  return <Badge variant={m.variant} dot pulse={status === "running"}>{m.label}</Badge>;
}

function DagSummary({ steps, numbered = false, fanoutPills = false }) {
  const layers = layerGroups(steps);
  const order = new Map((steps || []).map((s, i) => [nodeKey(s, i), i + 1]));
  return (
    <div className={"pb-pills" + (fanoutPills ? " pb-pills-recipe" : "")}>
      {layers.map((layer, i) => (
        <React.Fragment key={i}>
          {i > 0 && !(fanoutPills && layers[i - 1].some((s) => s.fanout?.enabled)) && <ArrowRight size={12} strokeWidth={1.75} className="pb-pill-arrow" />}
          <span className="pb-layer">
            {layer.map((s) => {
              const gated = Boolean(s.gate || s.requireApproval);
              const fan = Boolean(s.fanout?.enabled);
              const maxW = fan ? fanoutCap(s) : 0;
              return (
                <React.Fragment key={s._id}>
                  <span className={"pb-pill" + (gated ? " pb-pill-gate" : "") + (fan ? " pb-pill-fan" : "")} title={gated ? "Manual approve gate" : fan ? "Dynamic fan-out · up to ×" + maxW + " workers" : undefined}>
                    {gated && <Hand size={10} strokeWidth={2} />}
                    {fan && !fanoutPills && <Split size={10} strokeWidth={2} />}
                    {numbered && order.get(s._id) ? order.get(s._id) + ". " : ""}{s.label}
                  </span>
                  {fan && fanoutPills && (
                    <>
                      <ArrowRight size={12} strokeWidth={1.75} className="pb-pill-arrow" />
                      <span className="pb-pill pb-pill-fanout mono" data-fanout-pill={maxW} title={"Planner spawns a dynamic pool of up to " + maxW + " parallel workers"}>
                        <Split size={10} strokeWidth={2} /> up to ×{maxW}
                      </span>
                      {(i < layers.length - 1 || s !== layer[layer.length - 1]) && <ArrowRight size={12} strokeWidth={1.75} className="pb-pill-arrow" />}
                    </>
                  )}
                </React.Fragment>
              );
            })}
          </span>
        </React.Fragment>
      ))}
    </div>
  );
}

function DagGraph({ steps, selectedId, onSelect, onAction, busy, variant = "full" }) {
  const mini = variant === "mini";
  const box = mini
    ? { w: 136, h: 40, colGap: 28, rowGap: 8, pad: 10 }
    : { w: 208, h: 148, colGap: 52, rowGap: 14, pad: 12 };
  const layout = layoutDag(steps || [], box, mini);
  const liveFans = liveFanoutCounts(steps);
  return (
    <div className={"pb-dag scroll-thin" + (mini ? " pb-dag-mini" : "")} data-dag={mini ? "preview" : "run"}>
      <div className="pb-dag-canvas" style={{ width: layout.width, height: layout.height }}>
        <svg className="pb-dag-svg" width={layout.width} height={layout.height} aria-hidden="true">
          {layout.edges.map((e) => <path key={e.id} d={e.d} className={"pb-dag-edge" + (e.dashed ? " pb-dag-edge-dashed" : "")} />)}
        </svg>
        {[...layout.pos.values()].map(({ x, y, n }) => {
          const isVirtual = Boolean(n.isVirtualFanout);
          const st = isVirtual ? "virtual" : visualStatus(n);
          const gated = !isVirtual && st === "waiting_gate";
          const selected = !isVirtual && selectedId === n._id;
          const interactive = !mini && !isVirtual && Boolean(onSelect);
          const live = !isVirtual ? liveFans.get(n._id) : null;
          const body = (
            <>
              {mini && isVirtual ? (
                <div className="pb-deck-mini" title={"Dynamic worker pool · up to ×" + n.maxWorkers + " (spawned at run time)"} data-fanout-deck={n.maxWorkers}>
                  <div className="pb-node-mini-label">
                    <Split size={10} strokeWidth={2} className="shrink-0 opacity-80" />
                    <span className="truncate">Workers · up to ×{n.maxWorkers}</span>
                  </div>
                  <div className="pb-deck-sub mono">dynamic pool</div>
                </div>
              ) : mini ? (
                <div className="pb-node-mini-label" title={live ? n.label + " · ×" + live.count + " live (" + live.count + "/" + live.max + " workers)" : n.label}>
                  {n.type === "mission" && <Cpu size={10} strokeWidth={2} className="shrink-0 text-accent" />}
                  {n.type === "gate" && <Hand size={10} strokeWidth={2} className="shrink-0 text-amber-300" />}
                  <span className="truncate">{n.label}</span>
                  {live && <span className="pb-fan-live pb-fan-live-mini mono" data-fanout-live={live.count}>×{live.count} live</span>}
                </div>
              ) : isVirtual ? (
                <>
                  <div className="pb-node-title pb-deck-title">
                    <Split size={mini ? 10 : 12} strokeWidth={2} className="text-accent shrink-0" />
                    <span>Workers · up to ×{n.maxWorkers}</span>
                  </div>
                  <div className="pb-node-agent pb-deck-sub mono">dynamic pool · not started</div>
                </>
              ) : (
                <>
                  <div className="pb-node-title">
                    <i className="pb-node-dot" />
                    {n.type === "mission" && <Cpu size={12} strokeWidth={1.75} className="text-accent shrink-0" />}
                    {n.type === "gate" && <Hand size={12} strokeWidth={1.75} className="text-amber-300 shrink-0" />}
                    <span>{n.label}</span>
                    {n.type === "mission" && <span className="pb-pill">mission</span>}
                    {n.type === "gate" && <span className="pb-pill">gate</span>}
                    {n.type !== "gate" && (n.gate || n.requireApproval) && <Hand size={12} strokeWidth={1.75} className="pb-gate-icon" />}
                    {n.fanout?.enabled && <Split size={12} strokeWidth={1.75} />}
                    {n.isDynamic && <span className="pb-pill">dynamic</span>}
                  </div>
                  <div className="pb-node-agent mono">
                    {n.type === "mission"
                      ? (n.topologyName || n.topologyId || n.mission?.topologyId || "default topology")
                      : n.type === "gate"
                        ? (n.gateContext?.reportLinks?.[0]?.missionId ? "human gate · report ready" : "human approval gate")
                        : (n.agentName || (n.agentId ? "agent" : "auto agent"))}
                  </div>
                  <div className="pb-node-meta mono">
                    <span className="pb-node-status">{st}</span>
                    <span>{fmtSecs(n.elapsedSec || n.durationSec || 0)}</span>
                    <span>{fmtUsd(n.costUsd || 0)}</span>
                  </div>
                  {live && (
                    <span className="pb-fan-live mono" data-fanout-live={live.count} title={"Real spawned workers: " + live.count + " of up to " + live.max}>
                      ×{live.count} live · {live.count}/{live.max} workers
                    </span>
                  )}
                  {n.type === "mission" && n.missionId && (
                    <a
                      href={"/?view=missions&mission=" + encodeURIComponent(n.missionId)}
                      onClick={(e) => e.stopPropagation()}
                      className="pb-branch mono text-accent hover:underline"
                      title={"Open mission " + n.missionId}
                      data-step-mission-link={n.missionId}
                    >
                      <ExternalLink size={10} strokeWidth={1.75} /> {n.outputs?.reportArtifactId ? "Report · " : ""}{n.missionId.slice(0, 14)}
                    </a>
                  )}
                  {n.type === "gate" && n.gateContext?.reportLinks?.[0]?.missionId && (
                    <a
                      href={"/?view=missions&mission=" + encodeURIComponent(n.gateContext.reportLinks[0].missionId) + "&tab=artifacts"}
                      onClick={(e) => e.stopPropagation()}
                      className="pb-branch mono text-amber-300 hover:underline"
                      data-gate-report-link={n.gateContext.reportLinks[0].missionId}
                    >
                      <FileText size={10} strokeWidth={1.75} /> View Report
                    </a>
                  )}
                  {n.branch && <span className="pb-branch mono" title={n.worktreePath || n.branch}><GitBranch size={10} strokeWidth={1.75} />{n.branch}</span>}
                  {gated && onAction && (
                    <div className="pb-node-actions">
                      <Button variant="primary" disabled={busy} data-action="approve-node" onClick={(e) => { e.stopPropagation(); onAction("approve", n._id); }}>Approve</Button>
                      <Button variant="danger" disabled={busy} data-action="reject-node" onClick={(e) => { e.stopPropagation(); onAction("reject", n._id); }}>Reject</Button>
                    </div>
                  )}
                </>
              )}
            </>
          );
          const className = "pb-node pb-node-" + st + (selected ? " pb-node-selected" : "") + (isVirtual ? " pb-dag-node--deck" : "") + (live ? " pb-dag-node--fanlive" : "");
          const style = { left: x, top: y, width: box.w, height: box.h };
          if (!interactive) {
            return <div key={n._id} className={className} style={style} data-node={n._id} data-node-status={n.status || "preview"} data-fanout-deck={isVirtual ? n.maxWorkers : undefined}>{body}</div>;
          }
          return (
            <div
              key={n._id}
              role="button"
              tabIndex={0}
              className={className}
              style={style}
              data-node={n._id}
              data-node-status={n.status || "pending"}
              data-selected={selected ? "1" : "0"}
              aria-pressed={selected}
              aria-label={"Show activity for " + n.label}
              onClick={() => onSelect(n._id)}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(n._id); } }}
            >
              {body}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function newStep(label = "", dependsOn = [], type = "task") {
  return {
    id: "step_" + Math.random().toString(36).slice(2, 9),
    type,
    label,
    agentId: "",
    promptTemplate: label ? "{{task}}" : "{{task}}\n\nUpstream:\n{{upstream_outputs}}",
    requireApproval: type === "gate",
    gate: type === "gate",
    gateConfig: type === "gate" ? { kind: "human", show: [], prompt: "" } : null,
    mission: type === "mission" ? { topologyId: "", goalTemplate: "{{task}}", autonomyPolicy: "full_auto", budgetCapUsd: "", maxCycles: 6, maxWorkers: 4, requireIntegrationGate: false } : null,
    inputs: [],
    estimatedSec: type === "gate" ? 30 : 120,
    dependsOn,
    fanout: null,
  };
}

function blankPlaybook() {
  const first = { ...newStep("Planner"), promptTemplate: "{{task}}", dependsOn: [] };
  const second = newStep("Coder", [first.id]);
  return { name: "", description: "", projectId: "", budgetCapUsd: 10, approveBeforePush: true, steps: [first, second] };
}

// ---------------- Recipe card ----------------
function RecipeCard({ pb, onRun, onEdit, onDuplicate, onDelete }) {
  return (
    <Panel className="pb-card" data-playbook={pb.id}>
      <div className="pb-card-head">
        <div className="min-w-0">
          <Hint content={pb.name} side="top">
            <div className="pb-card-title truncate">{pb.name}</div>
          </Hint>
          <div className="pb-card-kind mono">{pb.builtin ? "preset" : "custom"} · {pb.steps.length} steps</div>
        </div>
        <Workflow size={16} strokeWidth={1.75} className="pb-card-icon shrink-0" />
      </div>
      <p className="pb-card-desc">{pb.description || "No description."}</p>
      <DagSummary steps={pb.steps} numbered fanoutPills />
      <div className="pb-card-badges">
        <span className="pb-chip mono"><Coins size={12} strokeWidth={1.75} /> ${Number(pb.budgetCapUsd || 0).toFixed(2)} cap</span>
        <span className={"pb-chip mono" + (pb.approveBeforePush ? " pb-chip-on" : "")}>
          <ShieldCheck size={12} strokeWidth={1.75} /> {pb.approveBeforePush ? "Approve before push" : "No push gate"}
        </span>
      </div>
      <div className="pb-card-actions">
        <Button variant="primary" onClick={() => onRun(pb)} data-action="run"><Play size={14} strokeWidth={1.75} /> Run</Button>
        <div className="ml-auto flex items-center gap-1 hover-reveal-actions">
          <Hint content="Edit playbook" side="top">
            <Button variant="ghost" onClick={() => onEdit(pb)} aria-label={"Edit " + pb.name}><Pencil size={14} strokeWidth={1.75} /></Button>
          </Hint>
          <Hint content="Duplicate playbook" side="top">
            <Button variant="ghost" onClick={() => onDuplicate(pb)} aria-label={"Duplicate " + pb.name}><Copy size={14} strokeWidth={1.75} /></Button>
          </Hint>
          {!pb.builtin && (
            <ConfirmDeleteButton
              iconOnly
              tooltip="Delete playbook"
              ariaLabel={"Delete " + pb.name}
              dataAction="delete-playbook"
              onConfirm={() => onDelete(pb)}
            />
          )}
        </div>
      </div>
    </Panel>
  );
}

// ---------------- Quick launch ----------------
function LaunchModal({ pb, projects = [], onClose, onStart }) {
  const [task, setTask] = useState("");
  const [cap, setCap] = useState(String(pb.budgetCapUsd ?? ""));
  const [projectId, setProjectId] = useState(pb.projectId || "");
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e?.preventDefault();
    if (!task.trim()) return;
    setBusy(true);
    try { await onStart(pb, task.trim(), cap, projectId || null); onClose(); }
    catch (err) { pushToast({ ok: false, text: err.message }); }
    finally { setBusy(false); }
  };
  return (
    <Modal open onOpenChange={(o) => { if (!o) onClose(); }} label={"Run " + pb.name} className="pb-launch">
      <form onSubmit={submit} className="p-4 space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="mono text-[10px] tracking-[0.2em] text-accent">RUN PLAYBOOK</div>
            <div className="text-[15px] font-semibold truncate">{pb.name}</div>
          </div>
          <button type="button" className="close-x" onClick={onClose} aria-label="Close"><X size={16} strokeWidth={1.75} /></button>
        </div>
        <DagSummary steps={pb.steps} />
        <label className="pb-field">
          <span>Task</span>
          <Textarea autoFocus rows={4} value={task} onChange={(e) => setTask(e.target.value)} placeholder="Describe the task for the first step…" data-field="task"
            onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submit(e); }} />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="pb-field">
            <span>Budget cap ($)</span>
            <Input type="number" min="0" step="0.5" value={cap} onChange={(e) => setCap(e.target.value)} className="mono" data-field="cap" />
          </label>
          {projects.length > 0 ? (
            <label className="pb-field">
              <span>Project</span>
              <Select
                ariaLabel="Project"
                value={projectId || "__none__"}
                onValueChange={(v) => setProjectId(v === "__none__" ? "" : v)}
                options={[{ value: "__none__", label: "Default / none" }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
              />
            </label>
          ) : (
            <div className="pb-field">
              <span>Push gate</span>
              <div className="mono text-[11px] h-control flex items-center text-white/70">{pb.approveBeforePush ? "Approve before last step" : "Off"}</div>
            </div>
          )}
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy || !task.trim()} data-action="start"><Play size={14} strokeWidth={1.75} /> Start run</Button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------- Editor drawer ----------------
function EditorDrawer({ initial, agents, projects = [], topologies = [], container, onClose, onSaved }) {
  const editing = Boolean(initial?.id);
  const [form, setForm] = useState(() => initial ? {
    ...initial,
    projectId: initial.projectId || "",
    steps: initial.steps.map((s, i) => ({
      ...s,
      id: s.id || ("step-" + (i + 1)),
      type: s.type || "task",
      agentId: s.agentId || "",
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
        show: Array.isArray(s.gateConfig?.show) ? s.gateConfig.show : [],
        prompt: s.gateConfig?.prompt || "",
      } : null,
      inputs: Array.isArray(s.inputs) ? s.inputs : [],
      dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn : (i === 0 ? [] : [initial.steps[i - 1].id]),
      fanout: s.fanout?.enabled ? { enabled: true, maxWorkers: s.fanout.maxWorkers || 6, defaultAgentId: s.fanout.defaultAgentId || "" } : null,
      requireApproval: Boolean(s.requireApproval || s.gate),
      gate: Boolean(s.requireApproval || s.gate),
    })),
  } : blankPlaybook());
  const topologyOptions = [
    { value: "", label: "Project default topology" },
    ...topologies.map((t) => ({ value: t.id, label: t.name })),
  ];
  const [busy, setBusy] = useState(false);
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const setStep = (i, patch) => setForm((f) => ({ ...f, steps: f.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) }));
  const move = (i, dir) => setForm((f) => {
    const j = i + dir;
    if (j < 0 || j >= f.steps.length) return f;
    const steps = [...f.steps];
    [steps[i], steps[j]] = [steps[j], steps[i]];
    return { ...f, steps };
  });
  const removeStep = (i) => setForm((f) => {
    const id = f.steps[i].id;
    const steps = f.steps.filter((_, j) => j !== i).map((s) => ({ ...s, dependsOn: (s.dependsOn || []).filter((d) => d !== id) }));
    return { ...f, steps };
  });
  const toggleDep = (i, depId) => setForm((f) => ({
    ...f,
    steps: f.steps.map((s, j) => {
      if (j !== i) return s;
      const cur = new Set(s.dependsOn || []);
      if (cur.has(depId)) cur.delete(depId); else cur.add(depId);
      return { ...s, dependsOn: [...cur] };
    }),
  }));
  const addStep = () => setForm((f) => {
    const prev = f.steps[f.steps.length - 1];
    return { ...f, steps: [...f.steps, newStep("", prev ? [prev.id] : [])] };
  });
  const agentOptions = [{ value: "", label: "Auto-match by role" }, ...agents.map((a) => ({ value: a.id, label: a.name + (a.role ? " · " + a.role : "") }))];

  const save = async () => {
    if (!form.name.trim()) { pushToast({ ok: false, text: "Name is required" }); return; }
    if (!form.steps.length || form.steps.some((s) => !s.label.trim())) { pushToast({ ok: false, text: "Every step needs a label" }); return; }
    setBusy(true);
    const body = {
      name: form.name.trim(),
      description: form.description || "",
      projectId: form.projectId || null,
      budgetCapUsd: Number(form.budgetCapUsd) || 0,
      approveBeforePush: Boolean(form.approveBeforePush),
      steps: form.steps.map((s) => {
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
      pushToast({ ok: true, text: (editing ? "Saved " : "Created ") + res.playbook.name });
      onSaved(res.playbook);
    } catch (e) { pushToast({ ok: false, text: e.message }); }
    finally { setBusy(false); }
  };

  return (
    <Drawer
      open
      onOpenChange={(o) => { if (!o) onClose(); }}
      title={editing ? "Edit playbook" : "New playbook"}
      label={editing ? "Edit playbook" : "New playbook"}
      container={container}
      footer={(
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={save} disabled={busy} data-action="save-playbook"><Check size={14} strokeWidth={1.75} /> {editing ? "Save changes" : "Create playbook"}</Button>
        </div>
      )}
    >
      <div className="pb-editor space-y-4">
        {initial?.builtin && <div className="pb-note mono">Built-in preset. Edits are saved in place; use Duplicate to keep the original.</div>}
        <label className="pb-field">
          <span>Name</span>
          <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. Release checklist" data-field="name" />
        </label>
        <label className="pb-field">
          <span>Description</span>
          <Textarea rows={2} value={form.description} onChange={(e) => set({ description: e.target.value })} placeholder="What this playbook does" data-field="description" />
        </label>
        <div className="pb-editor-grid">
          <label className="pb-field">
            <span>Project</span>
            <Select
              ariaLabel="Playbook project"
              value={form.projectId || "__none__"}
              onValueChange={(v) => set({ projectId: v === "__none__" ? "" : v })}
              options={[{ value: "__none__", label: "None / choose on run" }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
            />
          </label>
          <label className="pb-field">
            <span>Budget cap ($)</span>
            <Input type="number" min="0" step="0.5" value={form.budgetCapUsd} onChange={(e) => set({ budgetCapUsd: e.target.value })} className="mono" data-field="budget" />
          </label>
        </div>
        <div className="pb-field pb-toggle-field">
          <Toggle id="pb-approve-push" checked={form.approveBeforePush} onCheckedChange={(v) => set({ approveBeforePush: v })} label="Approve before push (legacy sink gate)" />
        </div>

        <div>
          <div className="mono text-[10px] tracking-[0.2em] text-white/60 mb-2">DAG PREVIEW</div>
          <DagGraph steps={form.steps} variant="mini" />
        </div>

        <div>
          <div className="flex items-center justify-between mb-2 gap-2">
            <div className="mono text-[10px] tracking-[0.2em] text-white/60">STEPS · {form.steps.length}</div>
            <Button variant="secondary" onClick={addStep} data-action="add-step"><Plus size={13} strokeWidth={1.75} /> Add step</Button>
          </div>
          <div className="space-y-2">
            {form.steps.map((s, i) => {
              const earlier = form.steps.slice(0, i);
              const selected = new Set(s.dependsOn || []);
              return (
              <div key={s.id || i} className="pb-step-edit" data-step-edit={i}>
                <div className="flex items-center gap-2 mb-2">
                  <span className="pb-step-num mono">{i + 1}</span>
                  <Input value={s.label} onChange={(e) => setStep(i, { label: e.target.value })} placeholder="Step label, e.g. Reviewer" className="flex-1" data-field="step-label" />
                  <Button variant="ghost" onClick={() => move(i, -1)} disabled={i === 0} aria-label="Move step up"><ArrowUp size={13} strokeWidth={1.75} /></Button>
                  <Button variant="ghost" onClick={() => move(i, 1)} disabled={i === form.steps.length - 1} aria-label="Move step down"><ArrowDown size={13} strokeWidth={1.75} /></Button>
                  <Button variant="ghost" onClick={() => removeStep(i)} disabled={form.steps.length <= 1} aria-label="Remove step"><Trash2 size={13} strokeWidth={1.75} /></Button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mb-2">
                  <label className="pb-field">
                    <span>Step type</span>
                    <Select
                      ariaLabel="Step type"
                      value={s.type || "task"}
                      onValueChange={(v) => setStep(i, {
                        type: v,
                        gate: v === "gate" ? true : s.gate,
                        requireApproval: v === "gate" ? true : s.requireApproval,
                        mission: v === "mission" ? (s.mission || { topologyId: "", goalTemplate: s.promptTemplate || "{{task}}", autonomyPolicy: "full_auto", budgetCapUsd: "", maxCycles: 6, maxWorkers: 4, requireIntegrationGate: false }) : s.mission,
                        gateConfig: v === "gate" ? (s.gateConfig || { kind: "human", show: [], prompt: "" }) : s.gateConfig,
                      })}
                      options={[
                        { value: "task", label: "Task (single agent)" },
                        { value: "mission", label: "Mission (topology)" },
                        { value: "gate", label: "Human Gate" },
                      ]}
                    />
                  </label>
                  {(s.type || "task") === "task" && (
                    <label className="pb-field">
                      <span>Agent</span>
                      <Select ariaLabel="Agent" value={s.agentId || ""} onValueChange={(v) => setStep(i, { agentId: v })} options={agentOptions} />
                    </label>
                  )}
                  {s.type === "mission" && (
                    <label className="pb-field">
                      <span>Topology</span>
                      <Select
                        ariaLabel="Topology"
                        value={s.mission?.topologyId || ""}
                        onValueChange={(v) => setStep(i, { mission: { ...(s.mission || {}), topologyId: v } })}
                        options={topologyOptions}
                      />
                    </label>
                  )}
                  <label className="pb-field">
                    <span>Est. duration (s)</span>
                    <Input type="number" min="5" step="5" value={s.estimatedSec} onChange={(e) => setStep(i, { estimatedSec: e.target.value })} className="mono" />
                  </label>
                </div>
                <div className="pb-field mb-2">
                  <span>Depends on</span>
                  <div className="pb-deps">
                    {earlier.map((prev) => (
                      <button key={prev.id} type="button" className={"pb-dep-chip" + (selected.has(prev.id) ? " on" : "")} data-dep={prev.id} aria-pressed={selected.has(prev.id)} onClick={() => toggleDep(i, prev.id)}>
                        {prev.label || prev.id}
                      </button>
                    ))}
                    {!earlier.length && <span className="mono text-[10.5px] text-white/50">First step · starts immediately</span>}
                  </div>
                  {earlier.length > 0 && <span className="mono text-[10px] text-white/45">Default is the previous step. Uncheck it for a parallel branch, or select several to join.</span>}
                </div>
                {s.type === "mission" ? (
                  <div className="space-y-2">
                    <label className="pb-field">
                      <span>Mission goal template · <code>{"{{task}}"}</code> <code>{"{{steps.<id>.prUrl}}"}</code></span>
                      <Textarea rows={3} value={s.mission?.goalTemplate ?? s.promptTemplate} onChange={(e) => setStep(i, { promptTemplate: e.target.value, mission: { ...(s.mission || {}), goalTemplate: e.target.value } })} className="mono text-[11px]" />
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <label className="pb-field">
                        <span>Step budget ($)</span>
                        <Input type="number" min="0" step="0.5" placeholder="remaining" value={s.mission?.budgetCapUsd ?? ""} onChange={(e) => setStep(i, { mission: { ...(s.mission || {}), budgetCapUsd: e.target.value } })} className="mono" />
                      </label>
                      <label className="pb-field">
                        <span>Max cycles</span>
                        <Input type="number" min="1" max="50" step="1" value={s.mission?.maxCycles ?? 6} onChange={(e) => setStep(i, { mission: { ...(s.mission || {}), maxCycles: Number(e.target.value) || 6 } })} className="mono" />
                      </label>
                      <label className="pb-field">
                        <span>Autonomy</span>
                        <Select
                          ariaLabel="Autonomy policy"
                          value={s.mission?.autonomyPolicy || "full_auto"}
                          onValueChange={(v) => setStep(i, { mission: { ...(s.mission || {}), autonomyPolicy: v } })}
                          options={[
                            { value: "full_auto", label: "Full auto" },
                            { value: "guardrailed", label: "Guardrailed" },
                            { value: "co_pilot", label: "Co-pilot" },
                          ]}
                        />
                      </label>
                    </div>
                    {earlier.filter((p) => p.type === "mission").length > 0 && (
                      <div className="pb-field">
                        <span>Upstream artifact inputs (by reference)</span>
                        <div className="pb-deps">
                          {earlier.filter((p) => p.type === "mission").map((prev) => {
                            const has = (s.inputs || []).some((x) => x.from === prev.id);
                            return (
                              <button
                                key={prev.id}
                                type="button"
                                className={"pb-dep-chip" + (has ? " on" : "")}
                                onClick={() => {
                                  const nextInputs = has
                                    ? (s.inputs || []).filter((x) => x.from !== prev.id)
                                    : [...(s.inputs || []), { from: prev.id, select: "report" }];
                                  setStep(i, { inputs: nextInputs });
                                }}
                              >
                                {prev.label || prev.id}.report
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                    <Toggle id={"pb-ig-" + i} checked={Boolean(s.mission?.requireIntegrationGate)} onCheckedChange={(v) => setStep(i, { mission: { ...(s.mission || {}), requireIntegrationGate: v } })} label="Require integration gate" />
                  </div>
                ) : s.type === "gate" ? (
                  <div className="space-y-2">
                    <label className="pb-field">
                      <span>Approval prompt shown to human</span>
                      <Textarea rows={2} value={s.gateConfig?.prompt || ""} onChange={(e) => setStep(i, { gateConfig: { ...(s.gateConfig || { kind: "human", show: [] }), prompt: e.target.value } })} placeholder="Review the upstream report and approve to continue…" className="text-[12px]" />
                    </label>
                  </div>
                ) : (
                  <>
                    <label className="pb-field">
                      <span>Prompt template · <code>{"{{task}}"}</code> <code>{"{{prev_output}}"}</code> <code>{"{{upstream_outputs}}"}</code></span>
                      <Textarea rows={3} value={s.promptTemplate} onChange={(e) => setStep(i, { promptTemplate: e.target.value })} className="mono text-[11px]" />
                    </label>
                    <div className="mt-2 space-y-2">
                      <Toggle id={"pb-fan-" + i} checked={Boolean(s.fanout?.enabled)} onCheckedChange={(v) => setStep(i, { fanout: v ? { enabled: true, maxWorkers: s.fanout?.maxWorkers || 6, defaultAgentId: s.fanout?.defaultAgentId || "" } : null })} label="Dynamic fan-out" />
                      {s.fanout?.enabled && (
                        <div className="pb-editor-grid">
                          <label className="pb-field">
                            <span>Max workers (1–8)</span>
                            <Input type="number" min="1" max="8" step="1" className="mono" value={s.fanout.maxWorkers || 6} data-field="max-workers" onChange={(e) => setStep(i, { fanout: { ...s.fanout, maxWorkers: Math.min(8, Math.max(1, Number(e.target.value) || 1)) } })} />
                          </label>
                          <label className="pb-field">
                            <span>Worker agent</span>
                            <Select ariaLabel="Worker agent" value={s.fanout.defaultAgentId || ""} onValueChange={(v) => setStep(i, { fanout: { ...s.fanout, defaultAgentId: v } })} options={agentOptions} />
                          </label>
                        </div>
                      )}
                      <Toggle id={"pb-gate-" + i} checked={Boolean(s.requireApproval || s.gate)} onCheckedChange={(v) => setStep(i, { requireApproval: v, gate: v })} label="Manual approve gate" />
                    </div>
                  </>
                )}
              </div>
              );
            })}
          </div>
        </div>
      </div>
    </Drawer>
  );
}

// ---------------- Segmented progress ----------------
function SegmentedBar({ run, metric }) {
  const values = run.steps.map((s) => {
    if (metric === "tokens") return s.tokens || 0;
    if (metric === "cost") return s.costUsd || 0;
    return s.elapsedSec || 0;
  });
  const total = values.reduce((a, b) => a + b, 0);
  const fmt = metric === "tokens" ? fmtTokens : metric === "cost" ? fmtUsd : fmtSecs;
  return (
    <div className="pb-seg-wrap" data-metric={metric}>
      <div className="pb-segbar" role="img" aria-label={"Step share by " + metric}>
        {run.steps.map((s, i) => {
          const share = total > 0 ? values[i] / total : 0;
          const pending = values[i] <= 0;
          return (
            <div
              key={s.id || s.stepId || i}
              className={"pb-seg" + (pending ? " pb-seg-pending" : "") + (s.status === "running" || s.status === "starting" ? " pb-seg-running" : "")}
              style={{ flexGrow: pending ? 0.0001 : share, flexBasis: pending ? "10px" : 0, background: pending ? undefined : SEG_COLORS[i % SEG_COLORS.length] }}
              title={s.label + " · " + fmt(values[i]) + " · " + Math.round(share * 100) + "%"}
              data-share={Math.round(share * 100)}
            >
              {share >= 0.12 && <span className="mono">{Math.round(share * 100)}%</span>}
            </div>
          );
        })}
      </div>
      <div className="pb-legend">
        {run.steps.map((s, i) => {
          const share = total > 0 ? values[i] / total : 0;
          return (
            <div key={s.stepId || i} className="pb-legend-item" data-legend={i}>
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="pb-dot" style={{ background: SEG_COLORS[i % SEG_COLORS.length] }} />
                <span className="truncate font-medium">{s.label}</span>
                <span className="ml-auto mono pb-share">{Math.round(share * 100)}%</span>
              </div>
              <div className="pb-legend-metrics mono">
                <span className={metric === "time" ? "on" : ""}><Clock size={10} strokeWidth={1.75} /> {fmtSecs(s.elapsedSec)}</span>
                <span className={metric === "tokens" ? "on" : ""}>{fmtTokens(s.tokens)} tok</span>
                <span className={metric === "cost" ? "on" : ""}>{fmtUsd(s.costUsd)}</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------- Active run ----------------
const LIVE_NODE = new Set(["running", "starting", "waiting_gate", "waiting_approval"]);

function autoNodeId(run) {
  const steps = run.steps || [];
  const cur = steps[run.currentStepIndex];
  if (ACTIVE.has(run.status) && cur && LIVE_NODE.has(cur.status)) return nodeKey(cur, run.currentStepIndex);
  const act = steps.findIndex((s) => LIVE_NODE.has(s.status));
  if (act >= 0) return nodeKey(steps[act], act);
  for (let i = steps.length - 1; i >= 0; i--) if (steps[i].startedAt || !["pending", "skipped"].includes(steps[i].status)) return nodeKey(steps[i], i);
  return steps[0] ? nodeKey(steps[0], 0) : null;
}

function RunPanel({ run, metric, setMetric, onAction, busy, agents, runs, pinned, setPinned }) {
  const steps = run.steps || [];
  const auto = autoNodeId(run);
  const pinnedId = pinned && pinned.runId === run.id ? pinned.nodeId : null;
  const manual = pinnedId && steps.some((s, i) => nodeKey(s, i) === pinnedId) ? pinnedId : null;
  const selectedId = manual || auto;
  const selectedIndex = Math.max(0, steps.findIndex((s, i) => nodeKey(s, i) === selectedId));
  const onSelect = (id) => setPinned(id === auto ? null : { runId: run.id, nodeId: id });
  const active = ACTIVE.has(run.status);
  const gates = steps.filter((s) => s.status === "waiting_gate" || s.status === "waiting_approval");
  const labelOf = (id) => {
    const i = steps.findIndex((s, idx) => nodeKey(s, idx) === id);
    return i >= 0 ? steps[i].label : "step";
  };
  return (
    <Panel className="pb-run" data-run-status={run.status}>
      <div className="pb-run-head">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="mono text-[10px] tracking-[0.2em] text-accent">{active ? "ACTIVE DAG" : "RUN"}</span>
            <StatusPill status={run.status} />
            <span className="mono text-[10px] text-white/50">{run.mode === "demo" ? "sandbox simulation" : run.mode === "local" ? "local CLI" : active ? "Paperclip live" : "Paperclip"}</span>
          </div>
          <div className="pb-run-title truncate" title={run.task}><span className="text-white/60">{run.playbookName}</span> · {run.task}</div>
        </div>
        <div className="pb-run-metrics">
          <div className="pb-metric"><span className="mono">elapsed</span><b className="mono"><Timer size={12} strokeWidth={1.75} /> {fmtSecs(run.elapsedSec)}</b></div>
          <div className="pb-metric"><span className="mono">ETA</span><b className="mono" data-eta>{active ? "~" + fmtSecs(run.etaSec) + " left" : "—"}</b></div>
          <div className="pb-metric"><span className="mono">tokens</span><b className="mono">{fmtTokens(run.tokens)}</b></div>
          <div className="pb-metric"><span className="mono">cost / cap</span><b className={"mono" + (run.budgetCapUsd && run.costUsd > run.budgetCapUsd * 0.8 ? " text-yellow-300" : "")}>{fmtUsd(run.costUsd)} / ${Number(run.budgetCapUsd || 0).toFixed(2)}</b></div>
          <div className="pb-metric pb-metric-progress"><span className="mono">progress</span><b className="mono" data-progress>{run.progressPct}%</b></div>
        </div>
        {active && <Button variant="danger" onClick={() => onAction(run, "stop")} disabled={busy} data-action="stop"><Square size={12} strokeWidth={2} /> Stop</Button>}
      </div>

      <div className="pb-overall" aria-label="Overall progress">
        <i style={{ width: run.progressPct + "%" }} className={run.status === "waiting_approval" || run.status === "waiting_gate" ? "paused" : ""} />
      </div>

      {gates.map((gateStep) => {
        const repLink = gateStep.gateContext?.reportLinks?.[0] || null;
        return (
        <div className="pb-gate" role="alert" data-gate={gateStep.id} key={gateStep.id}>
          <Hand size={16} strokeWidth={1.75} className="shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="font-semibold">Human approve gate · {gateStep.label}</div>
            <div className="mono text-[11px] text-white/60">
              {gateStep.gateContext?.prompt || (gateStep.gateReason === "push" ? "Approve before push is on for this playbook." : "This step requires manual approval.")} The same Approve / Reject buttons were sent to Telegram.
            </div>
            {repLink && (
              <div className="mt-1.5 flex items-center gap-3 flex-wrap text-[11px]">
                <a
                  href={"/?view=missions&mission=" + encodeURIComponent(repLink.missionId) + "&tab=artifacts"}
                  className="inline-flex items-center gap-1 text-accent hover:underline mono"
                  data-gate-banner-report={repLink.missionId}
                >
                  <FileText size={12} strokeWidth={1.75} /> Open {repLink.label} Report ({repLink.reportArtifactId})
                </a>
                {repLink.summary && <span className="text-white/65 truncate max-w-xl">{repLink.summary.slice(0, 140)}</span>}
              </div>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button variant="primary" onClick={() => onAction(run, "approve", gateStep.id)} disabled={busy} data-action="approve"><Check size={14} strokeWidth={1.75} /> Approve &amp; Continue</Button>
            <Button variant="danger" onClick={() => onAction(run, "reject", gateStep.id)} disabled={busy} data-action="reject"><X size={14} strokeWidth={1.75} /> Reject</Button>
          </div>
        </div>
        );
      })}
      {run.error && !gates.length && run.status !== "done" && <div className="pb-error mono">{run.error}</div>}

      <div className="pb-section-head">
        <span className="mono text-[10px] tracking-[0.2em] text-white/60">STEP BREAKDOWN</span>
        <div className="seg" role="group" aria-label="Segment by">
          {[["time", "Time"], ["tokens", "Tokens"], ["cost", "Cost"]].map(([id, label]) => (
            <button key={id} type="button" data-on={metric === id ? "1" : "0"} onClick={() => setMetric(id)} data-metric-btn={id}>{label}</button>
          ))}
        </div>
      </div>
      <SegmentedBar run={run} metric={metric} />

      <div className="pb-section-head"><span className="mono text-[10px] tracking-[0.2em] text-white/60">DAG</span></div>
      <DagGraph
        steps={steps}
        selectedId={selectedId}
        busy={busy}
        onSelect={onSelect}
        onAction={(action, stepId) => onAction(run, action, stepId)}
      />

      {steps[selectedIndex]?.type === "mission" && steps[selectedIndex]?.missionId && (
        <div className="glass p-3 mb-3 flex items-center justify-between gap-3 flex-wrap" data-mission-step-card={steps[selectedIndex].missionId}>
          <div className="min-w-0">
            <div className="mono text-[10px] uppercase tracking-[0.18em] text-accent">Mission Step · {steps[selectedIndex].label}</div>
            <div className="text-xs text-white/75 mt-0.5 flex items-center gap-2 flex-wrap">
              <span className="mono">{steps[selectedIndex].missionId}</span>
              {steps[selectedIndex].topologyName && <Badge tone="neutral">{steps[selectedIndex].topologyName}</Badge>}
              {steps[selectedIndex].outputs?.verdict && <Badge tone={steps[selectedIndex].outputs.verdict === "approved" ? "ok" : "warn"}>{steps[selectedIndex].outputs.verdict}</Badge>}
              {steps[selectedIndex].outputs?.prs?.map((pr) => (
                <a key={pr} href={pr} target="_blank" rel="noreferrer" className="mono text-accent hover:underline">PR ↗</a>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <a href={"/?view=missions&mission=" + encodeURIComponent(steps[selectedIndex].missionId)} className="btn btn-secondary btn-sm mono inline-flex items-center gap-1">
              <ExternalLink size={12} /> Open Mission
            </a>
            {steps[selectedIndex].outputs?.reportArtifactId && (
              <a href={"/?view=missions&mission=" + encodeURIComponent(steps[selectedIndex].missionId) + "&tab=artifacts"} className="btn btn-ghost btn-sm mono inline-flex items-center gap-1">
                <FileText size={12} /> Report
              </a>
            )}
          </div>
        </div>
      )}
      <StepActivity run={run} stepIndex={selectedIndex} stepId={selectedId} agents={agents} runs={runs} />
      {manual && manual !== auto && (
        <div className="pb-activity-follow mono">
          <span>Pinned to {labelOf(manual)}. The pipeline focus is {labelOf(auto)}.</span>
          <button type="button" className="pb-link" onClick={() => setPinned(null)} data-action="follow-active">Follow active step</button>
        </div>
      )}
    </Panel>
  );
}

// ---------------- View ----------------
export default function PlaybooksView({ state, container, initialRunId = null, initialTab = "dag", onLaunchMission = null, tab: tabProp = null, onTabChange = null }) {
  const [tabState, setTabState] = useState(initialTab === "topology" ? "topology" : "dag");
  const tab = tabProp || tabState;
  const setTab = (v) => { setTabState(v); onTabChange?.(v); };
  const [playbooks, setPlaybooks] = useState([]);
  const [runs, setRuns] = useState([]);
  const [projects, setProjects] = useState([]);
  const [topologies, setTopologies] = useState([]);
  const [mode, setMode] = useState(null);
  const [selectedRunId, setSelectedRunId] = useState(() => initialRunId || null);
  const [runFilter, setRunFilter] = useState("all");
  useEffect(() => { if (initialRunId) setSelectedRunId(initialRunId); }, [initialRunId]);
  const [metric, setMetric] = useState(() => localStorage.getItem("swarm.pbMetric") || "time");
  const [launch, setLaunch] = useState(null);
  const [editor, setEditor] = useState(null); // { initial } | { initial: null }
  const [busy, setBusy] = useState(false);
  const [pinned, setPinned] = useState(null); // { runId, nodeId } when the user clicked a node other than the active one
  const [nowTick, setNowTick] = useState(0);
  const loaded = useRef(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const reload = useCallback(async () => {
    try {
      const [p, r, prj, topo] = await Promise.all([
        api("/api/playbooks"),
        api("/api/playbook-runs?limit=40"),
        listProjects().catch(() => ({ projects: [] })),
        listTopologies().catch(() => ({ topologies: [] })),
      ]);
      setPlaybooks(p.playbooks || []);
      setRuns(r.runs || []);
      setProjects(prj.projects || []);
      setTopologies(topo.topologies || []);
      setMode(p.mode || null);
      loaded.current = true;
      setInitialLoading(false);
      setLoadError("");
    } catch (e) {
      setLoadError(e.message || "Request failed");
      pushToast({ ok: false, text: e.message });
      // Don't spin forever if the first fetch fails; the fallback poll keeps retrying.
      if (!loaded.current) setInitialLoading(false);
    }
  }, []);

  useEffect(() => { reload(); }, [reload]);
  useEffect(() => { localStorage.setItem("swarm.pbMetric", metric); }, [metric]);
  useEffect(() => { const t = setInterval(() => setNowTick((x) => x + 1), 1000); return () => clearInterval(t); }, []);

  // Live updates over the dashboard's single shared WebSocket (owned by App.jsx).
  useEffect(() => onWsMessage((m) => {
    if (m.type === "playbook_run" && m.run) {
      const run = { ...m.run, _receivedAt: Date.now() };
      setRuns((prev) => {
        const i = prev.findIndex((r) => r.id === run.id);
        if (i < 0) return [run, ...prev];
        const next = [...prev];
        next[i] = run;
        return next;
      });
    } else if (m.type === "playbook_run_deleted" && m.id) {
      setRuns((prev) => prev.filter((r) => r.id !== m.id));
    } else if (m.type === "playbook_runs_cleared") {
      reload();
    } else if (m.type === "sync_reset" || (m.type === "sync_replay" && (m.entity === "playbook_run" || m.entity === "playbook"))) {
      reload();
    } else if (m.type === "playbooks" && Array.isArray(m.playbooks)) {
      setPlaybooks(m.playbooks);
      setInitialLoading(false);
    }
  }), []);
  // Fallback refresh while the shared socket is down.
  useEffect(() => {
    const poll = setInterval(() => { if (!loaded.current) reload(); }, 4000);
    const slow = setInterval(() => { if (!isWsLive()) reload(); }, 15000);
    return () => { clearInterval(poll); clearInterval(slow); };
  }, [reload]);

  const agents = state?.agents || [];
  const shownRun = useMemo(() => {
    if (selectedRunId) return runs.find((r) => r.id === selectedRunId) || null;
    return runs.find((r) => ACTIVE.has(r.status)) || runs[0] || null;
  }, [runs, selectedRunId]);

  // Client-side ticking of elapsed time between server updates.
  const liveRun = useMemo(() => {
    if (!shownRun) return null;
    if (shownRun.status !== "running" || !shownRun._receivedAt) return shownRun;
    const since = Math.max(0, (Date.now() - shownRun._receivedAt) / 1000);
    let touched = false;
    const steps = shownRun.steps.map((s) => {
      if ((s.status !== "running" && s.status !== "starting") || !s.startedAt) return s;
      touched = true;
      return { ...s, elapsedSec: (s.elapsedSec || 0) + since, simElapsedSec: s.simElapsedSec != null ? s.simElapsedSec + since : s.simElapsedSec };
    });
    if (!touched) return shownRun;
    return { ...shownRun, steps, elapsedSec: (shownRun.elapsedSec || 0) + since };
  }, [shownRun, nowTick]);

  const start = async (pb, task, cap, projectId = null) => {
    const body = { task };
    if (cap !== "" && cap != null) body.budgetCapUsd = Number(cap);
    if (projectId) body.projectId = projectId;
    const res = await api("/api/playbooks/" + pb.id + "/run", { method: "POST", body: JSON.stringify(body) });
    setRuns((prev) => [{ ...res.run, _receivedAt: Date.now() }, ...prev.filter((r) => r.id !== res.run.id)]);
    setSelectedRunId(res.run.id);
    pushToast({ ok: true, text: "Started " + pb.name });
  };

  const onAction = async (run, action, stepId) => {
    setBusy(true);
    try {
      const res = await api("/api/playbook-runs/" + run.id + "/" + action, { method: "POST", body: stepId ? JSON.stringify({ stepId }) : "{}" });
      setRuns((prev) => prev.map((r) => (r.id === res.run.id ? { ...res.run, _receivedAt: Date.now() } : r)));
      pushToast({ ok: true, text: action === "approve" ? "Approved, continuing" : action === "reject" ? "Rejected, run stopped" : "Run stopped" });
    } catch (e) { pushToast({ ok: false, text: e.message }); }
    finally { setBusy(false); }
  };

  const duplicate = async (pb) => {
    try {
      const res = await api("/api/playbooks/" + pb.id + "/duplicate", { method: "POST", body: "{}" });
      setPlaybooks((prev) => (prev.some((p) => p.id === res.playbook.id) ? prev : [...prev, res.playbook]));
      pushToast({ ok: true, text: "Duplicated " + pb.name });
    } catch (e) { pushToast({ ok: false, text: e.message }); }
  };

  const remove = async (pb) => {
    try {
      await api("/api/playbooks/" + pb.id, { method: "DELETE" });
      setPlaybooks((prev) => prev.filter((p) => p.id !== pb.id));
      pushToast({ ok: true, text: "Deleted " + pb.name });
    } catch (e) { pushToast({ ok: false, text: e.message }); }
  };

  const removeRun = async (run) => {
    try {
      await deletePlaybookRun(run.id);
      setRuns((prev) => prev.filter((r) => r.id !== run.id));
      if (selectedRunId === run.id) setSelectedRunId(null);
      pushToast({ ok: true, text: "Run deleted" });
    } catch (e) { pushToast({ ok: false, text: e.message }); }
  };

  const clearFinished = async () => {
    try {
      const res = await clearFinishedPlaybookRuns();
      setRuns((prev) => prev.filter((r) => ACTIVE.has(r.status)));
      pushToast({ ok: true, text: "Cleared " + (res.removed || 0) + " finished runs" });
    } catch (e) { pushToast({ ok: false, text: e.message }); }
  };

  const rerun = async (r) => {
    const pb = playbooks.find((p) => p.id === r.playbookId);
    if (!pb) { pushToast({ ok: false, text: "Original playbook no longer exists" }); return; }
    try {
      await start(pb, r.task, r.budgetCapUsd);
      pushToast({ ok: true, text: "Re-run launched" });
    } catch (e) { pushToast({ ok: false, text: e.message }); }
  };

  const finishedRunsCount = useMemo(() => countFinished(runs), [runs]);
  const filteredRuns = useMemo(() => runs.filter((r) => matchesHistoryFilter(r.status, runFilter)), [runs, runFilter]);

  return (
    <div className="pb-view scroll-thin" data-view="playbooks">
      <div className="pb-view-inner">
        <div className="pb-top">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="pb-h2"><Workflow size={16} strokeWidth={1.75} /> Playbooks</h2>
            </div>
            <div className="mono text-[11px] text-white/55 mt-1">
              {tab === "topology"
                ? "Design agent graphs, memory links, and which scopes a mission can read or write"
                : "DAG pipelines with parallel branches, dynamic fan-out, budget caps, and approve gates"}
              {mode ? " · " + (mode === "demo" ? "sandbox simulation" : mode === "local" ? "local CLI" : "Paperclip") : ""}
            </div>
          </div>
          {tab === "dag" && (
            <Button variant="primary" size="md" onClick={() => setEditor({ initial: null })} data-action="new-playbook"><Plus size={14} strokeWidth={1.75} /> New Playbook</Button>
          )}
        </div>
        {tab === "dag" && <MissionModeHint />}
        {tab === "topology" ? (
          <TopologyStudio onLaunchMission={(topologyId) => onLaunchMission?.(topologyId)} />
        ) : (<>

        <div className="pb-grid">
          {initialLoading && !playbooks.length && (
            <div className="pb-loading mono text-[11px] text-white/50" data-playbooks-loading="1" role="status" aria-live="polite">
              <RefreshCw size={14} strokeWidth={1.75} className="msn-loading-spin" /> Loading playbooks…
            </div>
          )}
          {playbooks.map((pb) => (
            <RecipeCard key={pb.id} pb={pb} onRun={setLaunch} onEdit={(p) => setEditor({ initial: p })} onDuplicate={duplicate} onDelete={remove} />
          ))}
          {!playbooks.length && (loaded.current || loadError) && (loadError
            ? <LoadError title="playbooks" message={loadError} onRetry={() => { setInitialLoading(true); reload(); }} />
            : <div className="mono text-[11px] text-white/50">No playbooks yet.</div>)}
        </div>

        <div className="pb-bottom">
          {liveRun ? <RunPanel run={liveRun} metric={metric} setMetric={setMetric} onAction={onAction} busy={busy} agents={agents} runs={state?.runs || []} pinned={pinned} setPinned={setPinned} /> : initialLoading ? (
            <Panel className="pb-empty pb-loading" data-runs-loading="1" role="status" aria-live="polite">
              <RefreshCw size={16} strokeWidth={1.75} className="msn-loading-spin" />
              <div className="mono text-[11px] text-white/50">Loading runs…</div>
            </Panel>
          ) : (
            <Panel className="pb-empty">
              <Play size={16} strokeWidth={1.75} />
              <div>
                <div className="font-semibold">No runs yet</div>
                <div className="mono text-[11px] text-white/55">Press Run on a playbook, describe the task, and watch the pipeline progress here.</div>
              </div>
            </Panel>
          )}

          <Panel className="pb-history history-panel" data-run-history="dag">
            <HistoryToolbar
              title="Run History"
              count={filteredRuns.length}
              totalCount={runs.length}
              filter={runFilter}
              onFilterChange={setRunFilter}
              filterAriaLabel="Filter runs by status"
              filterAttr="run"
              finishedCount={finishedRunsCount}
              onClearFinished={clearFinished}
              clearTooltip="Remove all completed, failed, and stopped runs"
              clearDataAction="clear-finished-runs"
            />
            <div className="history-list scroll-thin" role="list" aria-label="Run History">
              {filteredRuns.map((r) => {
                const startedTime = r.startedAt
                  ? new Date(r.startedAt).toLocaleTimeString("en-GB", { timeZone: "Europe/Kyiv", hour12: false, hour: "2-digit", minute: "2-digit" })
                  : "";
                const stepCount = Array.isArray(r.steps) ? r.steps.length : 0;
                const stepBar = stepCount > 0 ? (
                  <span className="pb-history-mini mono" title="Share of time per step">
                    {r.steps.map((s, i) => {
                      const tot = r.steps.reduce((a, x) => a + (x.elapsedSec || 0), 0);
                      const w = tot ? ((s.elapsedSec || 0) / tot) * 100 : 100 / r.steps.length;
                      return <i key={i} style={{ width: w + "%", background: SEG_COLORS[i % SEG_COLORS.length], opacity: s.elapsedSec ? 1 : 0.25 }} />;
                    })}
                  </span>
                ) : null;
                return (
                  <HistoryItem
                    key={r.id}
                    id={r.id}
                    selected={shownRun?.id === r.id}
                    onSelect={() => setSelectedRunId(r.id)}
                    status={r.status}
                    title={r.playbookName}
                    subtitle={r.task}
                    tooltip={r.playbookName + (r.task ? " · " + r.task : "") + " (" + r.status + ")"}
                    meta={[
                      startedTime,
                      stepCount ? stepCount + (stepCount === 1 ? " step" : " steps") : null,
                      fmtSecs(r.elapsedSec),
                      fmtTokens(r.tokens) + " tok",
                      fmtUsd(r.costUsd),
                    ]}
                    bar={stepBar}
                    dataAttr={{ "data-history-item": r.id }}
                    buttonDataAttr={{ "data-history": r.id }}
                    actions={
                      <HistoryActions
                        id={r.id}
                        status={r.status}
                        kind="run"
                        title={r.playbookName}
                        onRepeat={() => rerun(r)}
                        onDelete={() => removeRun(r)}
                      />
                    }
                  />
                );
              })}
              {!filteredRuns.length && !initialLoading && (
                <div className="mono text-[11px] text-white/50 px-2 py-3 text-center">
                  {runs.length ? "No runs match this filter." : "No runs yet."}
                </div>
              )}
            </div>
          </Panel>
        </div>
        </>)}
      </div>

      {launch && <LaunchModal pb={launch} projects={projects} onClose={() => setLaunch(null)} onStart={start} />}
      {editor && (
        <EditorDrawer
          projects={projects}
          topologies={topologies}
          initial={editor.initial}
          agents={agents}
          container={container}
          onClose={() => setEditor(null)}
          onSaved={(pb) => {
            setPlaybooks((prev) => (prev.some((p) => p.id === pb.id) ? prev.map((p) => (p.id === pb.id ? pb : p)) : [...prev, pb]));
            setEditor(null);
          }}
        />
      )}
    </div>
  );
}

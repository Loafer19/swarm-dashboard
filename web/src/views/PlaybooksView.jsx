import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown, ArrowRight, ArrowUp, Check, Clock, Coins, Copy, Hand, Pencil, Play, Plus, ShieldCheck, Square, Timer, Trash2, Workflow, X,
} from "lucide-react";
import { api } from "../api.js";
import { pushToast } from "../toast.js";
import { Badge, Button, Drawer, Input, Modal, Panel, Select, Textarea, Toggle } from "../ui/index.js";
import StepActivity from "../features/StepActivity.jsx";

const ACTIVE = new Set(["running", "waiting_approval"]);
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
  done: { label: "DONE", variant: "idle" },
  failed: { label: "FAILED", variant: "error" },
  stopped: { label: "STOPPED", variant: "paused" },
  rejected: { label: "REJECTED", variant: "error" },
  budget_stopped: { label: "BUDGET STOPPED", variant: "error" },
  timed_out: { label: "TIMED OUT", variant: "stuck" },
};

function StatusPill({ status }) {
  const m = STATUS_META[status] || { label: String(status || "").toUpperCase(), variant: "paused" };
  return <Badge variant={m.variant} dot pulse={status === "running"}>{m.label}</Badge>;
}

function StepPills({ steps }) {
  return (
    <div className="pb-pills">
      {steps.map((s, i) => (
        <React.Fragment key={s.id || i}>
          {i > 0 && <ArrowRight size={12} strokeWidth={1.75} className="pb-pill-arrow" />}
          <span className={"pb-pill" + (s.requireApproval ? " pb-pill-gate" : "")} title={s.requireApproval ? "Manual approve gate before this step" : undefined}>
            {s.requireApproval && <Hand size={10} strokeWidth={2} />}
            {s.label}
          </span>
        </React.Fragment>
      ))}
    </div>
  );
}

function newStep(label = "") {
  return { id: "new_" + Math.random().toString(36).slice(2, 9), label, agentId: "", promptTemplate: "{{task}}\n\nPrevious step output:\n{{prev_output}}", requireApproval: false, estimatedSec: 120 };
}

function blankPlaybook() {
  return { name: "", description: "", budgetCapUsd: 10, approveBeforePush: true, steps: [{ ...newStep("Planner"), promptTemplate: "{{task}}" }, newStep("Coder")] };
}

// ---------------- Recipe card ----------------
function RecipeCard({ pb, onRun, onEdit, onDuplicate, onDelete }) {
  return (
    <Panel className="pb-card" data-playbook={pb.id}>
      <div className="pb-card-head">
        <div className="min-w-0">
          <div className="pb-card-title truncate" title={pb.name}>{pb.name}</div>
          <div className="pb-card-kind mono">{pb.builtin ? "preset" : "custom"} · {pb.steps.length} steps</div>
        </div>
        <Workflow size={16} strokeWidth={1.75} className="pb-card-icon" />
      </div>
      <p className="pb-card-desc">{pb.description || "No description."}</p>
      <StepPills steps={pb.steps} />
      <div className="pb-card-badges">
        <span className="pb-chip mono"><Coins size={11} strokeWidth={1.75} /> ${Number(pb.budgetCapUsd || 0).toFixed(2)} cap</span>
        <span className={"pb-chip mono" + (pb.approveBeforePush ? " pb-chip-on" : "")}>
          <ShieldCheck size={11} strokeWidth={1.75} /> {pb.approveBeforePush ? "Approve before push" : "No push gate"}
        </span>
      </div>
      <div className="pb-card-actions">
        <Button variant="primary" onClick={() => onRun(pb)} data-action="run"><Play size={13} strokeWidth={2} /> Run</Button>
        <div className="ml-auto flex items-center gap-1">
          <Button variant="ghost" onClick={() => onEdit(pb)} aria-label={"Edit " + pb.name} title="Edit"><Pencil size={13} strokeWidth={1.75} /></Button>
          <Button variant="ghost" onClick={() => onDuplicate(pb)} aria-label={"Duplicate " + pb.name} title="Duplicate"><Copy size={13} strokeWidth={1.75} /></Button>
          {!pb.builtin && <Button variant="ghost" onClick={() => onDelete(pb)} aria-label={"Delete " + pb.name} title="Delete"><Trash2 size={13} strokeWidth={1.75} /></Button>}
        </div>
      </div>
    </Panel>
  );
}

// ---------------- Quick launch ----------------
function LaunchModal({ pb, onClose, onStart }) {
  const [task, setTask] = useState("");
  const [cap, setCap] = useState(String(pb.budgetCapUsd ?? ""));
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e?.preventDefault();
    if (!task.trim()) return;
    setBusy(true);
    try { await onStart(pb, task.trim(), cap); onClose(); }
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
        <StepPills steps={pb.steps} />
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
          <div className="pb-field">
            <span>Push gate</span>
            <div className="mono text-[11px] h-control flex items-center text-white/70">{pb.approveBeforePush ? "Approve before last step" : "Off"}</div>
          </div>
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy || !task.trim()} data-action="start"><Play size={13} strokeWidth={2} /> Start run</Button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------- Editor drawer ----------------
function EditorDrawer({ initial, agents, container, onClose, onSaved }) {
  const editing = Boolean(initial?.id);
  const [form, setForm] = useState(() => initial ? {
    ...initial,
    steps: initial.steps.map((s) => ({ ...s, agentId: s.agentId || "" })),
  } : blankPlaybook());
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
  const agentOptions = [{ value: "", label: "Auto-match by role" }, ...agents.map((a) => ({ value: a.id, label: a.name + (a.role ? " · " + a.role : "") }))];

  const save = async () => {
    if (!form.name.trim()) { pushToast({ ok: false, text: "Name is required" }); return; }
    if (!form.steps.length || form.steps.some((s) => !s.label.trim())) { pushToast({ ok: false, text: "Every step needs a label" }); return; }
    setBusy(true);
    const body = {
      name: form.name.trim(),
      description: form.description || "",
      budgetCapUsd: Number(form.budgetCapUsd) || 0,
      approveBeforePush: Boolean(form.approveBeforePush),
      steps: form.steps.map((s) => ({
        id: s.id && !String(s.id).startsWith("new_") ? s.id : undefined,
        label: s.label.trim(),
        agentId: s.agentId || null,
        promptTemplate: s.promptTemplate || "{{task}}",
        requireApproval: Boolean(s.requireApproval),
        estimatedSec: Number(s.estimatedSec) || 120,
      })),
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
          <Button variant="primary" onClick={save} disabled={busy} data-action="save-playbook"><Check size={13} strokeWidth={2} /> {editing ? "Save changes" : "Create playbook"}</Button>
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
        <div className="grid grid-cols-2 gap-3 items-end">
          <label className="pb-field">
            <span>Budget cap ($)</span>
            <Input type="number" min="0" step="0.5" value={form.budgetCapUsd} onChange={(e) => set({ budgetCapUsd: e.target.value })} className="mono" data-field="budget" />
          </label>
          <div className="pb-field pb-toggle-field">
            <Toggle id="pb-approve-push" checked={form.approveBeforePush} onCheckedChange={(v) => set({ approveBeforePush: v })} label="Approve before push" />
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between mb-2">
            <div className="mono text-[10px] tracking-[0.2em] text-white/60">STEPS · {form.steps.length}</div>
            <Button variant="secondary" onClick={() => set({ steps: [...form.steps, newStep("")] })} data-action="add-step"><Plus size={13} strokeWidth={1.75} /> Add step</Button>
          </div>
          <div className="space-y-2">
            {form.steps.map((s, i) => (
              <div key={s.id || i} className="pb-step-edit" data-step-edit={i}>
                <div className="flex items-center gap-2 mb-2">
                  <span className="pb-step-num mono">{i + 1}</span>
                  <Input value={s.label} onChange={(e) => setStep(i, { label: e.target.value })} placeholder="Step label, e.g. Reviewer" className="flex-1" data-field="step-label" />
                  <Button variant="ghost" onClick={() => move(i, -1)} disabled={i === 0} aria-label="Move step up"><ArrowUp size={13} strokeWidth={1.75} /></Button>
                  <Button variant="ghost" onClick={() => move(i, 1)} disabled={i === form.steps.length - 1} aria-label="Move step down"><ArrowDown size={13} strokeWidth={1.75} /></Button>
                  <Button variant="ghost" onClick={() => set({ steps: form.steps.filter((_, j) => j !== i) })} disabled={form.steps.length <= 1} aria-label="Remove step"><Trash2 size={13} strokeWidth={1.75} /></Button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-[1fr_120px] gap-2 mb-2">
                  <label className="pb-field">
                    <span>Agent</span>
                    <Select ariaLabel="Agent" value={s.agentId || ""} onValueChange={(v) => setStep(i, { agentId: v })} options={agentOptions} />
                  </label>
                  <label className="pb-field">
                    <span>Est. duration (s)</span>
                    <Input type="number" min="5" step="5" value={s.estimatedSec} onChange={(e) => setStep(i, { estimatedSec: e.target.value })} className="mono" />
                  </label>
                </div>
                <label className="pb-field">
                  <span>Prompt template · <code>{"{{task}}"}</code> and <code>{"{{prev_output}}"}</code></span>
                  <Textarea rows={3} value={s.promptTemplate} onChange={(e) => setStep(i, { promptTemplate: e.target.value })} className="mono text-[11px]" />
                </label>
                <div className="mt-2">
                  <Toggle id={"pb-gate-" + i} checked={s.requireApproval} onCheckedChange={(v) => setStep(i, { requireApproval: v })} label="Manual approve gate before this step" />
                </div>
              </div>
            ))}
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
              key={s.stepId || i}
              className={"pb-seg" + (pending ? " pb-seg-pending" : "") + (s.status === "running" ? " pb-seg-running" : "")}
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

// ---------------- Linear step strip ----------------
function stepState(s, run, i) {
  if (s.status === "done") return "DONE";
  if (s.status === "running" || s.status === "starting") return "RUNNING";
  if (s.status === "waiting_approval") return "GATE";
  if (s.status === "failed") return "FAILED";
  if (s.status === "stopped") return "STOPPED";
  if (s.status === "rejected") return "REJECTED";
  if (s.status === "skipped") return "SKIPPED";
  const isLast = i === run.steps.length - 1;
  if (s.requireApproval || (run.approveBeforePush && isLast)) return "GATE: MANUAL APPROVE";
  return "WAITING";
}

function StepStrip({ run, selectedIndex, onSelect }) {
  return (
    <div className="pb-strip scroll-thin">
      {run.steps.map((s, i) => {
        const st = stepState(s, run, i);
        const cls = s.status === "done" ? "done" : (s.status === "running" || s.status === "starting") ? "running" : s.status === "waiting_approval" ? "gate" : ["failed", "rejected", "stopped"].includes(s.status) ? "bad" : "waiting";
        let frac = 0;
        if (s.status === "done") frac = 1;
        else if (s.status === "running" || s.status === "starting") {
          frac = run.mode === "demo" && s.simDurationSec ? Math.min(0.98, (s.simElapsedSec || 0) / s.simDurationSec) : Math.min(0.95, (s.elapsedSec || 0) / Math.max(1, s.expectedSec || s.estimatedSec || 60));
        }
        const gated = st.startsWith("GATE");
        return (
          <React.Fragment key={s.stepId || i}>
            {i > 0 && <ArrowRight size={16} strokeWidth={1.75} className="pb-strip-arrow" />}
            <button
              type="button"
              className={"pb-step pb-step-" + cls + (selectedIndex === i ? " pb-step-selected" : "")}
              data-step={i}
              data-step-status={s.status}
              data-selected={selectedIndex === i ? "1" : "0"}
              aria-pressed={selectedIndex === i}
              aria-label={"Show activity for step " + (i + 1) + ": " + s.label}
              onClick={() => onSelect?.(i)}
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="pb-step-num mono">{s.status === "done" ? <Check size={12} strokeWidth={2.5} /> : i + 1}</span>
                <span className="font-semibold truncate">{s.label}</span>
                {gated && <Hand size={12} strokeWidth={1.75} className="pb-gate-icon" />}
              </div>
              <div className="pb-step-agent mono truncate">{s.agentName || (s.agentId ? s.agentId : "auto agent")}{s.issueIdentifier ? " · " + s.issueIdentifier : ""}</div>
              <div className="pb-step-state mono">
                {st}
                {s.startedAt && s.status !== "waiting_approval" ? " · " + fmtSecs(s.elapsedSec) : ""}
                {s.startedAt && s.status !== "waiting_approval" ? " · " + fmtUsd(s.costUsd) : ""}
              </div>
              <div className="pb-step-bar"><i style={{ width: Math.round(frac * 100) + "%" }} /></div>
              {s.output && s.status === "done" && <div className="pb-step-out" title={s.output}>{s.output}</div>}
              {s.error && <div className="pb-step-out text-red-300">{s.error}</div>}
            </button>
          </React.Fragment>
        );
      })}
    </div>
  );
}

// ---------------- Active run ----------------
// Step the panel follows when the user has not picked one: running / gated step, else the last started step.
export function autoStepIndex(run) {
  const steps = run.steps || [];
  const cur = run.currentStepIndex;
  if (ACTIVE.has(run.status) && steps[cur] && ["running", "starting", "waiting_approval"].includes(steps[cur].status)) return cur;
  const act = steps.findIndex((s) => ["running", "starting", "waiting_approval"].includes(s.status));
  if (act >= 0) return act;
  for (let i = steps.length - 1; i >= 0; i--) if (steps[i].startedAt || !["pending", "skipped"].includes(steps[i].status)) return i;
  return 0;
}

function RunPanel({ run, metric, setMetric, onAction, busy, agents, runs, pinned, setPinned }) {
  const auto = autoStepIndex(run);
  const manual = pinned && pinned.runId === run.id && pinned.index < run.steps.length ? pinned.index : null;
  const selectedIndex = manual != null ? manual : auto;
  const onSelect = (i) => setPinned(i === auto ? null : { runId: run.id, index: i });
  const active = ACTIVE.has(run.status);
  const gateStep = run.status === "waiting_approval" ? run.steps[run.currentStepIndex] : null;
  return (
    <Panel className="pb-run" data-run-status={run.status}>
      <div className="pb-run-head">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="mono text-[10px] tracking-[0.2em] text-accent">{active ? "ACTIVE PIPELINE" : "RUN"}</span>
            <StatusPill status={run.status} />
            <span className="mono text-[10px] text-white/50">{run.mode === "demo" ? "sandbox simulation" : "Paperclip live"}</span>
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
        <i style={{ width: run.progressPct + "%" }} className={run.status === "waiting_approval" ? "paused" : ""} />
      </div>

      {gateStep && (
        <div className="pb-gate" role="alert" data-gate>
          <Hand size={18} strokeWidth={1.75} className="shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="font-semibold">Manual approve gate · step {run.currentStepIndex + 1}: {gateStep.label}</div>
            <div className="mono text-[11px] text-white/60">{gateStep.gateReason === "push" ? "Approve before push is on for this playbook." : "This step requires manual approval."} The same Approve / Reject buttons were sent to Telegram.</div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button variant="primary" onClick={() => onAction(run, "approve")} disabled={busy} data-action="approve"><Check size={13} strokeWidth={2} /> Approve &amp; Continue</Button>
            <Button variant="danger" onClick={() => onAction(run, "reject")} disabled={busy} data-action="reject"><X size={13} strokeWidth={2} /> Reject &amp; Stop</Button>
          </div>
        </div>
      )}
      {run.error && !gateStep && run.status !== "done" && <div className="pb-error mono">{run.error}</div>}

      <div className="pb-section-head">
        <span className="mono text-[10px] tracking-[0.2em] text-white/60">STEP BREAKDOWN</span>
        <div className="seg" role="group" aria-label="Segment by">
          {[["time", "Time"], ["tokens", "Tokens"], ["cost", "Cost"]].map(([id, label]) => (
            <button key={id} type="button" data-on={metric === id ? "1" : "0"} onClick={() => setMetric(id)} data-metric-btn={id}>{label}</button>
          ))}
        </div>
      </div>
      <SegmentedBar run={run} metric={metric} />

      <div className="pb-section-head"><span className="mono text-[10px] tracking-[0.2em] text-white/60">PIPELINE</span></div>
      <StepStrip run={run} selectedIndex={selectedIndex} onSelect={onSelect} />

      <StepActivity run={run} stepIndex={selectedIndex} agents={agents} runs={runs} />
      {manual != null && manual !== auto && (
        <div className="pb-activity-follow mono">
          <span>Pinned to step {manual + 1}. The pipeline is on step {auto + 1}.</span>
          <button type="button" className="pb-link" onClick={() => setPinned(null)} data-action="follow-active">Follow active step</button>
        </div>
      )}
    </Panel>
  );
}

// ---------------- View ----------------
export default function PlaybooksView({ state, container }) {
  const [playbooks, setPlaybooks] = useState([]);
  const [runs, setRuns] = useState([]);
  const [mode, setMode] = useState(null);
  const [selectedRunId, setSelectedRunId] = useState(null);
  const [metric, setMetric] = useState(() => localStorage.getItem("swarm.pbMetric") || "time");
  const [launch, setLaunch] = useState(null);
  const [editor, setEditor] = useState(null); // { initial } | { initial: null }
  const [busy, setBusy] = useState(false);
  const [pinned, setPinned] = useState(null); // { runId, index } when the user clicked a step other than the active one
  const [, tick] = useState(0);
  const loaded = useRef(false);

  const reload = useCallback(async () => {
    try {
      const [p, r] = await Promise.all([api("/api/playbooks"), api("/api/playbook-runs?limit=40")]);
      setPlaybooks(p.playbooks || []);
      setRuns(r.runs || []);
      setMode(p.mode || null);
      loaded.current = true;
    } catch (e) { pushToast({ ok: false, text: e.message }); }
  }, []);

  useEffect(() => { reload(); }, [reload]);
  useEffect(() => { localStorage.setItem("swarm.pbMetric", metric); }, [metric]);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 1000); return () => clearInterval(t); }, []);

  // Live updates over the dashboard WebSocket.
  useEffect(() => {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    let closed = false;
    let ws;
    let retry;
    const connect = () => {
      if (closed) return;
      ws = new WebSocket(proto + "://" + location.host + "/ws");
      ws.onmessage = (ev) => {
        let m;
        try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === "playbook_run" && m.run) {
          const run = { ...m.run, _receivedAt: Date.now() };
          setRuns((prev) => {
            const i = prev.findIndex((r) => r.id === run.id);
            if (i < 0) return [run, ...prev];
            const next = [...prev];
            next[i] = run;
            return next;
          });
        } else if (m.type === "playbooks" && Array.isArray(m.playbooks)) {
          setPlaybooks(m.playbooks);
        }
      };
      ws.onclose = () => { if (!closed) retry = setTimeout(connect, 2000); };
      ws.onerror = () => ws.close();
    };
    connect();
    const poll = setInterval(() => { if (!ws || ws.readyState !== 1) reload(); }, 4000);
    return () => { closed = true; clearTimeout(retry); clearInterval(poll); try { ws?.close(); } catch {} };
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
    const cur = shownRun.steps[shownRun.currentStepIndex];
    if (!cur?.startedAt || cur.status !== "running") return shownRun;
    const since = Math.max(0, (Date.now() - shownRun._receivedAt) / 1000);
    const steps = shownRun.steps.map((s, i) => (i === shownRun.currentStepIndex ? { ...s, elapsedSec: (s.elapsedSec || 0) + since, simElapsedSec: s.simElapsedSec != null ? s.simElapsedSec + since : s.simElapsedSec } : s));
    return { ...shownRun, steps, elapsedSec: (shownRun.elapsedSec || 0) + since };
  }, [shownRun, tick]);

  const start = async (pb, task, cap) => {
    const body = { task };
    if (cap !== "" && cap != null) body.budgetCapUsd = Number(cap);
    const res = await api("/api/playbooks/" + pb.id + "/run", { method: "POST", body: JSON.stringify(body) });
    setRuns((prev) => [{ ...res.run, _receivedAt: Date.now() }, ...prev.filter((r) => r.id !== res.run.id)]);
    setSelectedRunId(res.run.id);
    pushToast({ ok: true, text: "Started " + pb.name });
  };

  const onAction = async (run, action) => {
    setBusy(true);
    try {
      const res = await api("/api/playbook-runs/" + run.id + "/" + action, { method: "POST", body: "{}" });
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
    if (!window.confirm("Delete playbook “" + pb.name + "”?")) return;
    try {
      await api("/api/playbooks/" + pb.id, { method: "DELETE" });
      setPlaybooks((prev) => prev.filter((p) => p.id !== pb.id));
      pushToast({ ok: true, text: "Deleted " + pb.name });
    } catch (e) { pushToast({ ok: false, text: e.message }); }
  };

  return (
    <div className="pb-view scroll-thin" data-view="playbooks">
      <div className="pb-view-inner">
        <div className="pb-top">
          <div className="min-w-0">
            <h2 className="pb-h2"><Workflow size={16} strokeWidth={1.75} /> Playbooks</h2>
            <div className="mono text-[11px] text-white/55">Agent chains with budget caps, approve gates, and per-step time / token / cost breakdown{mode ? " · " + (mode === "demo" ? "sandbox simulation" : "Paperclip live") : ""}</div>
          </div>
          <Button variant="primary" size="md" onClick={() => setEditor({ initial: null })} data-action="new-playbook"><Plus size={14} strokeWidth={1.75} /> New Playbook</Button>
        </div>

        <div className="pb-grid">
          {playbooks.map((pb) => (
            <RecipeCard key={pb.id} pb={pb} onRun={setLaunch} onEdit={(p) => setEditor({ initial: p })} onDuplicate={duplicate} onDelete={remove} />
          ))}
          {!playbooks.length && loaded.current && <div className="mono text-[11px] text-white/50">No playbooks yet.</div>}
        </div>

        <div className="pb-bottom">
          {liveRun ? <RunPanel run={liveRun} metric={metric} setMetric={setMetric} onAction={onAction} busy={busy} agents={agents} runs={state?.runs || []} pinned={pinned} setPinned={setPinned} /> : (
            <Panel className="pb-empty">
              <Play size={18} strokeWidth={1.75} />
              <div>
                <div className="font-semibold">No runs yet</div>
                <div className="mono text-[11px] text-white/55">Press Run on a playbook, describe the task, and watch the pipeline progress here.</div>
              </div>
            </Panel>
          )}

          <Panel className="pb-history">
            <div className="pb-section-head"><span className="mono text-[10px] tracking-[0.2em] text-white/60">RECENT RUNS · {runs.length}</span></div>
            <div className="pb-history-list scroll-thin">
              {runs.map((r) => (
                <button key={r.id} type="button" className={"pb-history-row" + (shownRun?.id === r.id ? " on" : "")} onClick={() => setSelectedRunId(r.id)} data-history={r.id}>
                  <StatusPill status={r.status} />
                  <span className="pb-history-name truncate"><b>{r.playbookName}</b> · {r.task}</span>
                  <span className="pb-history-mini mono" title="Share of time per step">
                    {r.steps.map((s, i) => {
                      const tot = r.steps.reduce((a, x) => a + (x.elapsedSec || 0), 0);
                      const w = tot ? ((s.elapsedSec || 0) / tot) * 100 : 100 / r.steps.length;
                      return <i key={i} style={{ width: w + "%", background: SEG_COLORS[i % SEG_COLORS.length], opacity: s.elapsedSec ? 1 : 0.25 }} />;
                    })}
                  </span>
                  <span className="mono pb-history-stat">{fmtSecs(r.elapsedSec)}</span>
                  <span className="mono pb-history-stat">{fmtTokens(r.tokens)} tok</span>
                  <span className="mono pb-history-stat">{fmtUsd(r.costUsd)}</span>
                  <span className="mono pb-history-stat text-white/50">{new Date(r.startedAt).toLocaleTimeString("en-GB", { timeZone: "Europe/Kyiv", hour12: false, hour: "2-digit", minute: "2-digit" })}</span>
                </button>
              ))}
              {!runs.length && <div className="mono text-[11px] text-white/50 px-1 py-2">No runs yet.</div>}
            </div>
          </Panel>
        </div>
      </div>

      {launch && <LaunchModal pb={launch} onClose={() => setLaunch(null)} onStart={start} />}
      {editor && (
        <EditorDrawer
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

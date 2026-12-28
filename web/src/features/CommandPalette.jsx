import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, CheckSquare, CircleDot, Columns3, Command, Compass, Eye, Flame, FolderKanban, GanttChart, Inbox, Layers, LayoutGrid, Pause, Play, PlayCircle, Plus, RotateCcw, Search, Settings, SlidersHorizontal, Square, Tags, Terminal } from "lucide-react";
import { api } from "../api.js";
import { pushToast } from "../toast.js";
import { Modal } from "../ui/index.js";


// Upgraded ⌘K: searches Agents, Tasks, Playbooks (presets + runs) and Views,
// with inline quick actions (Wake / Pause / Stop / Inspect, Run playbook, Inbox, Settings → Plugins).
export default function CommandPalette({ state, modes, mode, projects = [], onOpenProject, sceneMode, showLabels, heatmap, plugins = {}, onClose, onNewTask, onMode, onProject, onSelect, onScene, onLabels, onInbox, onSettings, onHeatmap }) {
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const [error, setError] = useState("");
  const [playbooks, setPlaybooks] = useState([]);
  const [pbRuns, setPbRuns] = useState([]);
  const [pendingRun, setPendingRun] = useState(null); // playbook awaiting a task description
  const [task, setTask] = useState("");
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const allow3d = !!plugins["swarm-3d"];

  useEffect(() => {
    let alive = true;
    Promise.all([api("/api/playbooks").catch(() => ({})), api("/api/playbook-runs?limit=30").catch(() => ({}))]).then(([p, r]) => {
      if (!alive) return;
      setPlaybooks(p.playbooks || []);
      setPbRuns(r.runs || []);
    });
    return () => { alive = false; };
  }, []);

  const items = useMemo(() => {
    const out = [];
    const agents = state?.agents || [];
    const agentName = (id) => agents.find((a) => a.id === id)?.name || "—";
    const post = (path, body) => async () => {
      await api(path, { method: "POST", body: JSON.stringify(body || {}) });
      pushToast({ ok: true, text: "done" });
    };

    // Agents: inspect + inline controls
    for (const a of agents) {
      const paused = a.rawStatus === "paused";
      out.push({ id: "agent-" + a.id, icon: Eye, group: "Agents", label: a.name, hint: (a.status || "") + (a.title ? " · " + a.title : "") + " · inspect", run: () => onSelect({ kind: "agent", id: a.id }) });
      out.push({ id: "agent-console-" + a.id, icon: Terminal, group: "Agents", label: "Console " + a.name, hint: "live console", run: () => onSelect({ kind: "agent", id: a.id, tab: "console" }) });
      if (a.status !== "running") out.push({ id: "agent-wake-" + a.id, icon: Play, group: "Agents", label: "Wake " + a.name, hint: paused ? "paused" : a.status, run: post("/api/control/agents/" + a.id + "/wake") });
      if (paused) out.push({ id: "agent-resume-" + a.id, icon: Play, group: "Agents", label: "Resume " + a.name, hint: "paused", run: post("/api/control/agents/" + a.id + "/resume") });
      else out.push({ id: "agent-pause-" + a.id, icon: Pause, group: "Agents", label: "Pause " + a.name, hint: a.status, run: post("/api/control/agents/" + a.id + "/pause") });
      if (a.activeRunId) out.push({ id: "agent-stop-" + a.id, icon: Square, group: "Agents", label: "Stop " + a.name, hint: "stop active run", run: post("/api/tasks/" + encodeURIComponent(a.activeRunId) + "/stop") });
      if ((a.stuck || a.lastRunStatus === "failed") && (a.stuckRunId || a.lastRunId)) out.push({ id: "agent-retry-" + a.id, icon: RotateCcw, group: "Agents", label: "Retry " + a.name, hint: a.stuck ? "stuck" : "failed", run: post("/api/tasks/" + encodeURIComponent(a.stuckRunId || a.lastRunId) + "/retry") });
    }

    // Tasks / issues
    for (const i of state?.issues || []) {
      out.push({ id: "issue-" + i.id, icon: CheckSquare, group: "Tasks", label: (i.identifier || "") + " " + i.title, hint: (i.status || "") + " · " + agentName(i.assigneeAgentId), run: () => onSelect({ kind: "issue", id: i.id }) });
    }

    // Playbooks: presets + custom, and active runs
    for (const p of playbooks) {
      out.push({ id: "pb-run-" + p.id, icon: PlayCircle, group: "Playbooks", label: "Run playbook " + p.name, hint: (p.builtin ? "preset" : "custom") + " · " + (p.steps?.length || 0) + " steps", keepOpen: true, run: () => { setPendingRun(p); setTask(""); } });
      out.push({ id: "pb-open-" + p.id, icon: Layers, group: "Playbooks", label: "Open playbook " + p.name, hint: "Playbooks view", run: () => onMode("playbooks") });
    }
    for (const r of pbRuns) {
      const active = ["running", "waiting_approval", "waiting_gate", "starting"].includes(r.status);
      out.push({ id: "pbr-" + r.id, icon: Layers, group: "Playbooks", label: (active ? "Active run · " : "Run · ") + (r.playbookName || "Playbook"), hint: (r.status || "") + (r.task ? " · " + r.task : ""), run: () => onMode("playbooks") });
      if (active) out.push({ id: "pbr-stop-" + r.id, icon: Square, group: "Playbooks", label: "Stop playbook run " + (r.playbookName || ""), hint: r.status, run: post("/api/playbook-runs/" + encodeURIComponent(r.id) + "/stop") });
    }

    // Navigation / views
    for (const m of modes) out.push({ id: "view-" + m.id, icon: m.icon || Compass, group: "Navigation", label: "Go to " + m.label, hint: mode === m.id ? "current view" : "switch view", run: () => onMode(m.id) });
    const workspaceHint = (id) => (mode === "workspace" && workspaceView === id ? "current view" : "Workspace");
    out.push({ id: "view-cards", icon: LayoutGrid, group: "Navigation", label: "Go to Cards", hint: workspaceHint("cards"), run: () => onMode("cards") });
    out.push({ id: "view-matrix", icon: Columns3, group: "Navigation", label: "Go to Live Matrix", hint: workspaceHint("matrix"), run: () => onMode("matrix") });
    out.push({ id: "view-timeline", icon: GanttChart, group: "Navigation", label: "Go to Timeline", hint: workspaceHint("timeline"), run: () => onMode("timeline") });
    out.push({ id: "nav-inbox", icon: Inbox, group: "Navigation", label: "Open Inbox", hint: "approvals, gates, failed, stuck", run: () => onInbox() });
    out.push({ id: "nav-settings", icon: Settings, group: "Navigation", label: "Open Settings", hint: "Telegram bridge", run: () => onSettings?.() });
    out.push({ id: "nav-plugins", icon: SlidersHorizontal, group: "Navigation", label: "Open Settings → Plugins", hint: "3D graph, scrubber, ⌘K", run: () => onSettings?.("plugins") });
    out.push({ id: "proj-all", icon: FolderKanban, group: "Navigation", label: "Project: All projects", hint: "clear filter", run: () => onProject("all") });
    for (const p of state?.projects || []) out.push({ id: "proj-" + p.id, icon: FolderKanban, group: "Navigation", label: "Project: " + p.name, hint: "filter", run: () => onProject(p.id) });

    // Actions
    out.push({ id: "new-task", icon: Plus, group: "Actions", label: "New Task", hint: "create an issue", run: () => onNewTask() });
    if (allow3d) out.push({ id: "scene", icon: Box, group: "Actions", label: sceneMode === "3d" ? "Switch Swarm to 2D" : "Switch Swarm to 3D", hint: "2D / 3D", run: () => { onMode("3d"); onScene(sceneMode === "3d" ? "2d" : "3d"); } });
    out.push({ id: "labels", icon: Tags, group: "Actions", label: showLabels ? "Hide graph labels" : "Show graph labels", hint: "Swarm", run: () => onLabels(!showLabels) });
    out.push({ id: "heatmap", icon: Flame, group: "Actions", label: heatmap ? "Heatmap off" : "Heatmap on", hint: "load coloring", run: () => onHeatmap?.(!heatmap) });
    return out;
  }, [state, modes, mode, projects, onOpenProject, sceneMode, showLabels, heatmap, allow3d, playbooks, pbRuns, onNewTask, onMode, onProject, onSelect, onScene, onLabels, onInbox, onSettings, onHeatmap]);

  const filtered = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) {
      // Empty query: a useful starting set — navigation, playbooks to run, and running agents' controls.
      return items.filter((it) => it.group === "Navigation" || it.group === "Actions" || it.id.startsWith("pb-run-") || /^agent-(stop|wake)-/.test(it.id)).slice(0, 40);
    }
    const scored = [];
    for (const it of items) {
      const label = it.label.toLowerCase();
      const hay = (it.group + " " + it.label + " " + (it.hint || "")).toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
      let score = 0;
      if (label.startsWith(words[0])) score += 3;
      if (words.every((w) => label.includes(w))) score += 2;
      scored.push({ it, score });
    }
    // Keep groups contiguous (stable within a group by score) so headers don't repeat.
    const order = ["Agents", "Tasks", "Playbooks", "Navigation", "Actions"];
    scored.sort((a, b) => (order.indexOf(a.it.group) - order.indexOf(b.it.group)) || (b.score - a.score));
    return scored.slice(0, 50).map((x) => x.it);
  }, [items, q]);

  useEffect(() => { setIdx(0); }, [q]);
  useEffect(() => { inputRef.current?.focus(); }, [pendingRun]);
  useEffect(() => {
    const el = listRef.current?.querySelector("[data-active='1']");
    el?.scrollIntoView({ block: "nearest" });
  }, [idx]);

  const choose = async (item) => {
    if (!item) return;
    setError("");
    try {
      await item.run();
      if (!item.keepOpen) onClose();
    } catch (e) { setError(e.message); }
  };

  const startPlaybook = async () => {
    if (!pendingRun || !task.trim()) return;
    setError("");
    try {
      await api("/api/playbooks/" + pendingRun.id + "/run", { method: "POST", body: JSON.stringify({ task: task.trim() }) });
      pushToast({ ok: true, text: "Started " + pendingRun.name });
      onMode("playbooks");
      onClose();
    } catch (e) { setError(e.message); }
  };

  const onKey = (e) => {
    if (e.key === "Escape") { e.preventDefault(); if (pendingRun) { setPendingRun(null); return; } onClose(); }
    else if (pendingRun) { if (e.key === "Enter") { e.preventDefault(); startPlaybook(); } }
    else if (e.key === "ArrowDown") { e.preventDefault(); setIdx((i) => Math.min(filtered.length - 1, i + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setIdx((i) => Math.max(0, i - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); choose(filtered[idx]); }
  };

  let lastGroup = "";
  return (
    <Modal open onOpenChange={(next) => { if (!next) onClose(); }} label="Command palette" className="max-w-xl overflow-hidden p-0" onOpenAutoFocus={(e) => { e.preventDefault(); inputRef.current?.focus(); }}>
      <div className="cmdk-shell">
        <div className="flex items-center gap-2 px-3 border-b border-white/10 shrink-0">
          <span className="mono text-[10px] text-accent inline-flex items-center gap-1"><Command size={14} strokeWidth={1.75} />K</span>
          <Search size={14} strokeWidth={1.75} className="text-white/35" />
          {pendingRun ? (
            <input ref={inputRef} value={task} onChange={(e) => setTask(e.target.value)} onKeyDown={onKey} placeholder={"Task for " + pendingRun.name + "… (Enter to run)"} className="flex-1 bg-transparent py-3 text-sm outline-none" aria-label="Playbook task" />
          ) : (
            <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} placeholder="Search agents, tasks, playbooks, views… or type wake / stop / run" className="flex-1 bg-transparent py-3 text-sm outline-none" />
          )}
          <button type="button" onClick={onClose} className="mono text-[10px] text-white/40 hover:text-white px-1.5 py-1 rounded" aria-label="Close command palette">esc</button>
        </div>
        {pendingRun ? (
          <div className="px-3 py-3 space-y-2">
            <div className="text-sm">Run playbook <span className="text-accent">{pendingRun.name}</span></div>
            <div className="mono text-[10px] text-white/40">{(pendingRun.steps || []).map((s) => s.label).join(" → ")}{pendingRun.budgetCapUsd != null ? " · cap $" + pendingRun.budgetCapUsd : ""}</div>
            <div className="flex gap-2">
              <button type="button" disabled={!task.trim()} onClick={startPlaybook} className="ui-btn mono text-[11px] px-2.5 h-7 bg-accent text-black font-bold disabled:opacity-40">Start</button>
              <button type="button" onClick={() => setPendingRun(null)} className="mono text-[11px] px-2.5 h-7 text-white/60 hover:text-white">Back</button>
            </div>
          </div>
        ) : (
          <div ref={listRef} className="cmdk-list scroll-thin">
            {filtered.length === 0 && <div className="px-3 py-6 text-sm text-white/35 text-center">No matches</div>}
            {filtered.map((it, i) => {
              const head = it.group !== lastGroup;
              lastGroup = it.group;
              return (
                <React.Fragment key={it.id}>
                  {head && (
                    <div className={"cmdk-group" + (i === 0 ? " first" : "")}>
                      <span>{it.group}</span>
                      <span className="cmdk-group-line" aria-hidden="true" />
                      <span className="cmdk-group-count">{filtered.filter((x) => x.group === it.group).length}</span>
                    </div>
                  )}
                  <button type="button" data-active={i === idx ? "1" : "0"} onMouseEnter={() => setIdx(i)} onClick={() => choose(it)} className={"cmdk-row w-full text-left px-3 py-1.5 flex items-center gap-2.5 " + (i === idx ? "bg-accent/15" : "hover:bg-white/5")}>
                    {(() => { const Icon = it.icon || CircleDot; return <span className={"cmdk-icon" + (i === idx ? " on" : "")} aria-hidden="true"><Icon size={14} strokeWidth={1.75} /></span>; })()}
                    <span className="text-sm truncate min-w-0">{it.label}</span>
                    {it.hint && <span className="mono text-[10px] text-white/35 truncate ml-auto">{it.hint}</span>}
                  </button>
                </React.Fragment>
              );
            })}
          </div>
        )}
        <div className="cmdk-footer px-3 py-2 border-t border-white/10 mono text-[10px] text-white/40 flex gap-3 flex-wrap">
          <span>↑↓ navigate</span><span>↵ run</span><span>esc close</span><span className="ml-auto">agents · tasks · playbooks · views</span>
        </div>
        {error && <div className="px-3 py-2 text-xs text-red-300 border-t border-white/10">{error}</div>}
      </div>
    </Modal>
  );
}

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, CheckSquare, CircleDot, Columns3, Command, Compass, Cpu, Eye, Flame, FolderKanban, GanttChart, Inbox, Layers, LayoutGrid, Pause, Play, PlayCircle, Plus, RotateCcw, Search, Settings, SlidersHorizontal, Square, Tags, Terminal } from "lucide-react";
import { api, missionIsArchived, MISSIONS_LIST_PATH } from "../api.js";
import { pushToast } from "../toast.js";
import { Modal } from "../ui/index.js";

function normalizeMissionKey(m) {
  const raw = String(m?.title || m?.goal || m?.id || "")
    .toLowerCase()
    .replace(/\s*\(copy\)\s*$/i, "")
    .replace(/[^a-z0-9\u0400-\u04ff]+/gi, " ")
    .trim();
  return raw.slice(0, 80) || m?.id || "mission";
}

// Upgraded ⌘K: searches Projects, grouped Missions, Agents, Tasks, Playbooks and Views,
// with inline quick actions (New Mission, New Task, Wake / Pause / Stop / Inspect, Run playbook, Inbox, Settings).
export default function CommandPalette({
  state,
  modes,
  mode,
  projects = [],
  onOpenProject,
  onOpenMission,
  onNewMission,
  onNewProject,
  sceneMode,
  showLabels,
  heatmap,
  plugins = {},
  onClose,
  onNewTask,
  onMode,
  onProject,
  onSelect,
  onScene,
  onLabels,
  onInbox,
  onSettings,
  onHeatmap,
}) {
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const [error, setError] = useState("");
  const [playbooks, setPlaybooks] = useState([]);
  const [pbRuns, setPbRuns] = useState([]);
  const [missions, setMissions] = useState([]);
  const [pendingRun, setPendingRun] = useState(null);
  const [task, setTask] = useState("");
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const allow3d = !!plugins["swarm-3d"];

  useEffect(() => {
    let alive = true;
    Promise.all([
      api("/api/playbooks").catch(() => ({})),
      api("/api/playbook-runs?limit=30").catch(() => ({})),
      api(MISSIONS_LIST_PATH).catch(() => ({})),
    ]).then(([p, r, m]) => {
      if (!alive) return;
      setPlaybooks(p.playbooks || []);
      setPbRuns(r.runs || []);
      setMissions(Array.isArray(m?.missions) ? m.missions : []);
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

    // Quick create actions
    if (onNewMission) {
      out.push({ id: "act-new-mission", icon: Cpu, group: "Create", label: "New Mission", hint: "launch supervisor orchestrator", run: () => onNewMission() });
    }
    if (onNewProject) {
      out.push({ id: "act-new-project", icon: FolderKanban, group: "Create", label: "New Project", hint: "group repos, memory & environments", run: () => onNewProject() });
    }
    out.push({ id: "act-new-task", icon: Plus, group: "Create", label: "New Task", hint: "assign a single task to an agent", run: () => onNewTask() });

    // Projects (new Projects model)
    out.push({ id: "proj-all", icon: FolderKanban, group: "Projects", label: "All projects", hint: "view all projects", run: () => onMode("projects", "all") });
    for (const p of projects || []) {
      const repoLabel = (p.repos || []).map((r) => r.slug || (r.path || "").split("/").filter(Boolean).pop()).filter(Boolean).join(", ");
      out.push({
        id: "proj-open-" + p.id,
        icon: FolderKanban,
        group: "Projects",
        label: p.name,
        hint: (repoLabel ? repoLabel + " · " : "") + "open project",
        keywords: [p.id, p.description || "", repoLabel].join(" "),
        run: () => {
          onProject?.(p.id);
          onOpenProject?.(p.id);
        },
      });
    }

    // Missions — grouped by normalized title/goal so repeated runs don't flood the palette
    const groups = new Map();
    for (const m of missions) {
      const key = normalizeMissionKey(m);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(m);
    }
    for (const [, list] of groups) {
      const latest = list[0];
      const count = list.length;
      const projNames = (latest.projects || []).map((p) => p.name).join(", ");
      const countHint = count > 1 ? count + " runs · latest " + (latest.status || "") : (latest.status || "");
      out.push({
        id: "msn-" + latest.id,
        icon: Cpu,
        group: "Missions",
        label: latest.title || latest.id,
        hint: [countHint, missionIsArchived(latest) ? "archived" : "", projNames, latest.prUrl ? "PR" : ""].filter(Boolean).join(" · "),
        keywords: [latest.id, latest.goal || "", latest.repoPath || "", projNames, missionIsArchived(latest) ? "archived" : ""].join(" "),
        run: () => onOpenMission ? onOpenMission(latest.id) : onMode("missions"),
      });
    }

    // Views
    for (const m of modes) {
      out.push({ id: "mode-" + m.id, icon: m.icon || LayoutGrid, group: "Views", label: "Go to " + m.label, hint: mode === m.id ? "current" : "view", run: () => onMode(m.id) });
    }
    out.push({ id: "view-agents", icon: Eye, group: "Views", label: "Go to Machines › Agents", hint: "agent cards & limits", run: () => onMode("nodes", "agents") });
    out.push({ id: "view-timeline", icon: GanttChart, group: "Views", label: "Go to Analytics › Timeline", hint: "run timeline", run: () => onMode("analytics", "timeline") });
    out.push({ id: "view-budgets", icon: SlidersHorizontal, group: "Views", label: "Open Settings › Budgets", hint: "daily spend cap", run: () => onMode("analytics", "budgets") });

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

    // Playbooks
    for (const p of playbooks) {
      out.push({
        id: "pb-" + p.id,
        icon: PlayCircle,
        group: "Playbooks",
        label: "Run playbook: " + p.name,
        hint: (p.steps?.length || 0) + " steps",
        stayOpen: true,
        run: () => { setPendingRun(p); setTask(""); },
      });
    }
    for (const r of pbRuns.slice(0, 8)) {
      out.push({
        id: "pbr-" + r.id,
        icon: Layers,
        group: "Playbook runs",
        label: (r.playbookName || "Playbook") + " · " + (r.task || r.id).slice(0, 48),
        hint: r.status,
        run: () => onMode("playbooks"),
      });
    }

    // Tasks / issues (capped so palette stays snappy)
    for (const i of (state?.issues || []).slice(0, 30)) {
      out.push({ id: "issue-" + i.id, icon: CheckSquare, group: "Tasks", label: (i.identifier || "") + " " + i.title, hint: (i.status || "") + " · " + agentName(i.assigneeAgentId), run: () => onSelect({ kind: "issue", id: i.id }) });
    }

    // Utility
    out.push({ id: "act-inbox", icon: Inbox, group: "Actions", label: "Open Attention Inbox", hint: "approvals, gates & failures", run: () => onInbox() });
    out.push({ id: "act-settings", icon: Settings, group: "Actions", label: "Open Settings", hint: "plugins, alerts & system", run: () => onSettings() });
    if (allow3d && mode === "3d") {
      out.push({ id: "act-scene", icon: Box, group: "Swarm", label: "Switch scene to " + (sceneMode === "3d" ? "2D" : "3D"), hint: "toggle 2D/3D", run: () => onScene(sceneMode === "3d" ? "2d" : "3d") });
      out.push({ id: "act-labels", icon: Tags, group: "Swarm", label: (showLabels ? "Hide" : "Show") + " node labels", hint: "toggle labels", run: () => onLabels(!showLabels) });
      out.push({ id: "act-heatmap", icon: Flame, group: "Swarm", label: (heatmap ? "Disable" : "Enable") + " heatmap", hint: "toggle heatmap", run: () => onHeatmap(!heatmap) });
    }
    return out;
  }, [state, modes, mode, projects, missions, playbooks, pbRuns, sceneMode, showLabels, heatmap, allow3d]);

  const filtered = useMemo(() => {
    const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return items.slice(0, 40);
    return items
      .filter((it) => {
        const hay = (it.label + " " + (it.hint || "") + " " + (it.group || "") + " " + (it.keywords || "")).toLowerCase();
        return terms.every((t) => hay.includes(t));
      })
      .slice(0, 50);
  }, [items, q]);

  useEffect(() => { setIdx(0); }, [q, pendingRun]);

  useEffect(() => {
    const el = listRef.current?.querySelector('[data-cmdk-idx="' + idx + '"]');
    el?.scrollIntoView({ block: "nearest" });
  }, [idx]);

  const runItem = async (item) => {
    if (!item) return;
    setError("");
    try {
      await item.run();
      if (!item.stayOpen) onClose();
    } catch (e) {
      setError(String(e.message || e));
    }
  };

  const submitPending = async (e) => {
    e.preventDefault();
    if (!pendingRun || !task.trim()) return;
    try {
      await api("/api/playbooks/" + encodeURIComponent(pendingRun.id) + "/run", {
        method: "POST",
        body: JSON.stringify({ task: task.trim() }),
      });
      pushToast({ ok: true, text: "Started " + pendingRun.name });
      onMode("playbooks");
      onClose();
    } catch (err) {
      setError(String(err.message || err));
    }
  };

  const onKeyDown = (e) => {
    if (pendingRun) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setIdx((i) => Math.min(filtered.length - 1, i + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setIdx((i) => Math.max(0, i - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); runItem(filtered[idx]); }
  };

  let lastGroup = "";
  return (
    <Modal open onOpenChange={(o) => { if (!o) onClose(); }} label="Command palette" className="cmdk-modal">
      <div className="flex flex-col min-h-0 flex-1 overflow-hidden">
        {pendingRun ? (
          <form onSubmit={submitPending} className="p-4 space-y-3">
            <div className="mono text-[10px] tracking-[0.2em] text-accent">RUN PLAYBOOK · {pendingRun.name}</div>
            <input
              autoFocus
              value={task}
              onChange={(e) => setTask(e.target.value)}
              placeholder="Describe the task for this playbook…"
              className="ui-input w-full"
            />
            {error && <div className="mono text-[11px] text-red-400">{error}</div>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setPendingRun(null)} className="h-control px-3 glass mono text-[11px]">Back</button>
              <button type="submit" disabled={!task.trim()} className="h-control px-3 bg-accent text-black font-bold rounded mono text-[11px]">Run</button>
            </div>
          </form>
        ) : (
          <>
            <div className="flex items-center gap-2 px-3 py-2.5 border-b border-white/10 shrink-0">
              <Search size={15} className="text-white/45 shrink-0" />
              <input
                ref={inputRef}
                autoFocus
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={onKeyDown}
                placeholder="Search projects, missions, agents, playbooks, views…"
                className="flex-1 bg-transparent text-[13px] outline-none placeholder:text-white/35"
                data-cmdk-input="1"
              />
              <span className="mono text-[10px] text-white/35">ESC</span>
            </div>
            {error && <div className="px-3 py-1.5 mono text-[11px] text-red-400 border-b border-white/10">{error}</div>}
            <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto scroll-thin py-1">
              {filtered.length === 0 ? (
                <div className="px-4 py-8 text-center mono text-[11px] text-white/40">No matches for "{q}"</div>
              ) : filtered.map((it, i) => {
                const Icon = it.icon || Command;
                const showGroup = it.group !== lastGroup;
                const isFirst = lastGroup === "";
                lastGroup = it.group;
                return (
                  <React.Fragment key={it.id}>
                    {showGroup && (
                      <div className={"cmdk-group" + (isFirst ? " first" : "")}>
                        <span>{it.group}</span>
                        <span className="cmdk-group-line" />
                      </div>
                    )}
                    <button
                      type="button"
                      data-cmdk-idx={i}
                      onMouseEnter={() => setIdx(i)}
                      onClick={() => runItem(it)}
                      className={"w-full flex items-center gap-2.5 px-3 py-2 text-left transition " + (i === idx ? "bg-accent/15 text-white" : "text-white/80 hover:bg-white/[0.04]")}
                    >
                      <Icon size={14} strokeWidth={1.75} className={"shrink-0 " + (i === idx ? "text-accent" : "text-white/45")} />
                      <span className="flex-1 min-w-0 truncate text-[12px] font-medium">{it.label}</span>
                      {it.hint && <span className="mono text-[10px] text-white/45 shrink-0 max-w-[200px] truncate">{it.hint}</span>}
                    </button>
                  </React.Fragment>
                );
              })}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

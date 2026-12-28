import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity, AlertTriangle, ArrowRight, BarChart3, Bot, ClipboardList, Database, Folder, FolderGit2, LayoutDashboard, Workflow, Check, ChevronDown, ChevronUp, Clock, Coins, Copy, Cpu, ExternalLink, GitBranch, GitMerge, GitPullRequest, Hand, HeartPulse, Lock, Mail, Play, Plus, RefreshCw, RotateCcw, Send, ShieldCheck, Sparkles, Square, X,
} from "lucide-react";
import { api, clearFinishedMissions, deleteMission, listMemoryScopes, listProjects, listRepos, listTopologies, listWorkers, promoteMemory, runMissionGate } from "../api.js";
import WorkGrid from "./WorkGrid.jsx";
import LiveRunPanel from "./LiveRunPanel.jsx";
import { LoadError } from "../ui/LoadError.jsx";
import { usePullStates, PullStateBadge } from "../ui/PullState.jsx";
import { MissionModeHint, MissionTopologyMap } from "./TopologyExplain.jsx";
import { targetNodeOptions } from "./workerNodes.js";
import { pushToast } from "../toast.js";
import { Badge, Button, ConfirmDeleteButton, CopyButton, Drawer, Hint, HistoryActions, HistoryItem, HistoryToolbar, countFinished, matchesHistoryFilter, Input, Modal, Panel, Select, Textarea } from "../ui/index.js";
import { onWsMessage } from "../wsBus.js";
import { fmtSecs, fmtTokens, fmtUsd } from "../views/PlaybooksView.jsx";

const ACTIVE_STATUS = new Set(["running", "waiting_human"]);
const RESUMABLE_STATUS = new Set(["stopped", "budget_stopped", "failed", "cancelled"]);
const ACTIVE_WORKER_UI = new Set(["running", "starting", "queued", "pending", "in_progress"]);

const MISSION_PRESETS = [
  {
    id: "feature_pr",
    label: "Feature PR",
    autonomyPolicy: "guardrailed",
    maxWorkers: "5",
    maxCycles: "10",
    goalTemplate: "Implement <feature>, add focused verification tests, and open a clean PR against the base branch.",
  },
  {
    id: "bugfix",
    label: "Bugfix",
    autonomyPolicy: "guardrailed",
    maxWorkers: "3",
    maxCycles: "6",
    goalTemplate: "Reproduce and fix <bug>, verify no regressions, and open a minimal PR.",
  },
  {
    id: "pr_review",
    label: "PR Review",
    autonomyPolicy: "co_pilot",
    maxWorkers: "2",
    maxCycles: "4",
    goalTemplate: "Review PR #<number> for correctness, edge cases, security, and tests; report findings and fix blockers if requested.",
  },
];

function prLabel(url) {
  const m = String(url || "").match(/\/pull\/(\d+)/i);
  return m ? "PR #" + m[1] : "Open PR";
}

const MISSION_STATUS_META = {
  running: { label: "RUNNING", variant: "running" },
  waiting_human: { label: "NEEDS APPROVAL", variant: "stuck" },
  done: { label: "DONE", variant: "idle" },
  failed: { label: "FAILED", variant: "error" },
  stopped: { label: "STOPPED", variant: "paused" },
  budget_stopped: { label: "BUDGET STOPPED", variant: "error" },
};

const AUTONOMY_OPTIONS = [
  { id: "co_pilot", label: "Co-pilot", hint: "Asks you before completing and on ambiguous or non-JSON supervisor replies." },
  { id: "guardrailed", label: "Guardrailed", hint: "Autonomous within budget & worker limits; escalates on blockers, errors or non-JSON replies." },
  { id: "full_auto", label: "Full Auto", hint: "Completes on its own; stops only at the budget cap or max cycles." },
];

// Persisted observe events may start with a stray ". " left over from joining an empty leading part.
function cleanFeedText(text) {
  return String(text ?? "").replace(/^(?:\s*\.\s+)+/, "").trim();
}

const POLICY_LABEL = { co_pilot: "Co-pilot", guardrailed: "Guardrailed", full_auto: "Full Auto" };

function PolicyPill({ policy }) {
  const id = POLICY_LABEL[policy] ? policy : "guardrailed";
  return <span className={"msn-policy-pill mono msn-policy-" + id} data-autonomy={id} title="Autonomy policy">{POLICY_LABEL[id]}</span>;
}

const ROLE_META = {
  coder: { label: "coder", cls: "msn-role-coder" },
  reviewer: { label: "reviewer", cls: "msn-role-reviewer" },
  qa: { label: "qa", cls: "msn-role-qa" },
  researcher: { label: "researcher", cls: "msn-role-researcher" },
};

function MissionStatusPill({ status }) {
  const m = MISSION_STATUS_META[status] || { label: String(status || "").toUpperCase(), variant: "paused" };
  return <Badge variant={m.variant} dot pulse={status === "running"}>{m.label}</Badge>;
}

function workerVisualStatus(s) {
  if (s === "succeeded" || s === "completed" || s === "done") return "succeeded";
  if (s === "running" || s === "starting" || s === "queued") return "running";
  if (s === "stuck") return "stuck";
  if (s === "failed" || s === "error") return "failed";
  if (s === "cancelled") return "cancelled";
  return "pending";
}

function NewMissionModal({ agents, initialTopologyId = "", initialProjectIds = [], initialRepoPath = "", initialProjectScopeId = "", initialMission = null, supervisorApiConfigured = false, onClose, onCreated }) {
  const [presetId, setPresetId] = useState("");
  const [title, setTitle] = useState(() => initialMission?.title ? (initialMission.title + " (copy)").slice(0, 100) : "");
  const [goal, setGoal] = useState(() => initialMission?.goal || "");
  const [goalDirty, setGoalDirty] = useState(() => Boolean(initialMission?.goal));
  const [supervisorAgentId, setSupervisorAgentId] = useState(initialMission?.supervisorAgentId || agents[0]?.id || "");
  const [maxWorkers, setMaxWorkers] = useState(() => String(initialMission?.maxWorkers ?? "5"));
  const [maxCycles, setMaxCycles] = useState(() => String(initialMission?.maxCycles ?? "8"));
  const [budgetCapUsd, setBudgetCapUsd] = useState(() => String(initialMission?.budgetCapUsd ?? "15"));
  const [maxTokens, setMaxTokens] = useState(() => initialMission?.maxTokens ? String(initialMission.maxTokens) : "");
  const [supervisorMode, setSupervisorMode] = useState("auto");
  const [autonomyPolicy, setAutonomyPolicy] = useState(() => initialMission?.autonomyPolicy || "guardrailed");
  const [topologyId, setTopologyId] = useState(initialTopologyId || initialMission?.topologyId || "");
  const [projectIds, setProjectIds] = useState(() => (initialProjectIds?.length ? initialProjectIds : (initialMission?.projectIds || [])));
  const [allProjects, setAllProjects] = useState([]);
  const [projectScopeId, setProjectScopeId] = useState(initialProjectScopeId || initialMission?.projectScopeId || "");
  const [topologies, setTopologies] = useState([]);
  const [projectScopes, setProjectScopes] = useState([]);
  const [repos, setRepos] = useState([]);
  const [repoChoice, setRepoChoice] = useState("");
  const [customRepoPath, setCustomRepoPath] = useState("");
  const [branchChoice, setBranchChoice] = useState("");
  const [customBranch, setCustomBranch] = useState("");
  const [targetNode, setTargetNode] = useState(() => initialMission?.targetNode || "auto");
  const [workerNodes, setWorkerNodes] = useState([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => { if (initialTopologyId) setTopologyId(initialTopologyId); }, [initialTopologyId]);
  useEffect(() => {
    listProjects().then((r) => {
      const list = r.projects || [];
      setAllProjects(list);
      if (initialProjectIds?.length) {
        const first = list.find((p) => p.id === initialProjectIds[0]);
        if (first) {
          if (first.repos?.[0]?.path && !initialRepoPath) setRepoChoice(first.repos[0].path);
          if (first.defaultTopologyId && !initialTopologyId) setTopologyId(first.defaultTopologyId);
          if (first.memoryScopeId && !initialProjectScopeId) setProjectScopeId(first.memoryScopeId);
        }
      }
    }).catch(() => {});
    if (initialRepoPath) setRepoChoice(initialRepoPath);
    listTopologies().then((r) => setTopologies(r.topologies || [])).catch(() => {});
    listMemoryScopes().then((r) => {
      const projects = (r.scopes || []).filter((s) => s.scopeType === "project");
      setProjectScopes(projects);
      setProjectScopeId((cur) => cur || projects.find((s) => s.id === "project-swarm-dashboard")?.id || projects[0]?.id || "");
    }).catch(() => {});
    listRepos().then((r) => {
      const list = r.repos || [];
      setRepos(list);
      if (list.length) {
        setRepoChoice((cur) => cur || list[0].path);
        setBranchChoice((cur) => cur || list[0].currentBranch || list[0].branches?.[0] || "main");
      }
    }).catch(() => {});
    let cancelled = false;
    listWorkers()
      .then((r) => { if (!cancelled) setWorkerNodes(Array.isArray(r?.nodes) ? r.nodes : []); })
      .catch(() => { if (!cancelled) setWorkerNodes([]); });
    return () => { cancelled = true; };
  }, []);

  const selectedRepo = useMemo(() => repos.find((r) => r.path === repoChoice) || null, [repos, repoChoice]);

  const handleRepoChange = (val) => {
    setRepoChoice(val);
    const found = repos.find((r) => r.path === val);
    if (found) {
      setBranchChoice(found.currentBranch || found.branches?.[0] || "main");
    } else if (val === "__custom__") {
      setBranchChoice("__custom__");
    } else {
      setBranchChoice("");
    }
  };

  const toggleProject = (pid) => {
    setProjectIds((prev) => {
      const exists = prev.includes(pid);
      const next = exists ? prev.filter((x) => x !== pid) : [...prev, pid];
      if (!exists && prev.length === 0) {
        const p = allProjects.find((x) => x.id === pid);
        if (p) {
          if (p.repos?.[0]?.path) {
            const rp = p.repos[0].path;
            if (repos.some((r) => r.path === rp)) setRepoChoice(rp);
            else { setRepoChoice("__custom__"); setCustomRepoPath(rp); }
          }
          if (p.defaultTopologyId) setTopologyId(p.defaultTopologyId);
          if (p.memoryScopeId) setProjectScopeId(p.memoryScopeId);
        }
      }
      return next;
    });
  };

  const applyPreset = (p) => {
    setPresetId(p.id);
    setAutonomyPolicy(p.autonomyPolicy);
    setMaxWorkers(p.maxWorkers);
    setMaxCycles(p.maxCycles);
    const isExistingTemplate = !goal.trim() || MISSION_PRESETS.some((x) => x.goalTemplate === goal.trim());
    if (!goalDirty || isExistingTemplate) {
      setGoal(p.goalTemplate);
      setGoalDirty(false);
    }
  };

  const agentOptions = useMemo(() => [
    { value: "", label: "Auto-select supervisor" },
    ...(agents || []).map((a) => ({ value: a.id, label: a.name + (a.role ? " · " + a.role : "") })),
  ], [agents]);

  const repoOptions = useMemo(() => [
    { value: "", label: "None / agent default" },
    ...repos.map((r) => ({ value: r.path, label: r.name + (r.currentBranch ? " (" + r.currentBranch + ")" : "") })),
    { value: "__custom__", label: "Custom path…" },
  ], [repos]);

  const branchOptions = useMemo(() => {
    const list = selectedRepo?.branches || [];
    return [
      ...list.map((b) => ({ value: b, label: b })),
      { value: "__custom__", label: "Custom branch…" },
    ];
  }, [selectedRepo]);

  const nodeOptions = useMemo(() => targetNodeOptions(workerNodes), [workerNodes]);

  const resolvedRepoPath = repoChoice === "__custom__" ? customRepoPath.trim() : repoChoice;
  const resolvedBaseRef = (repoChoice === "__custom__" || branchChoice === "__custom__")
    ? customBranch.trim()
    : branchChoice;

  const submit = async (e) => {
    e?.preventDefault();
    if (!goal.trim()) return;
    setBusy(true);
    try {
      const res = await api("/api/missions", {
        method: "POST",
        body: JSON.stringify({
          title: title.trim() || undefined,
          goal: goal.trim(),
          supervisorAgentId: supervisorAgentId || undefined,
          maxWorkers: Math.max(1, Math.min(8, Number(maxWorkers) || 5)),
          maxCycles: Math.max(1, Math.min(50, Number(maxCycles) || 8)),
          budgetCapUsd: Math.max(0.5, Number(budgetCapUsd) || 15),
          maxTokens: Number(maxTokens) > 0 ? Math.round(Number(maxTokens)) : undefined,
          supervisorMode,
          autonomyPolicy,
          topologyId: topologyId || undefined,
          projectScopeId: projectScopeId || undefined,
          projectIds: projectIds.length ? projectIds : undefined,
          repoPath: resolvedRepoPath || undefined,
          baseRef: resolvedBaseRef || undefined,
          targetNode: targetNode || "auto",
        }),
      });
      onCreated(res.mission);
      pushToast({ ok: true, text: "Started mission: " + res.mission.title });
      onClose();
    } catch (err) {
      pushToast({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open onOpenChange={(o) => { if (!o) onClose(); }} label="New Supervisor Mission" className="pb-launch">
      <form onSubmit={submit} className="p-4 space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="mono text-[10px] tracking-[0.2em] text-accent">NEW SUPERVISOR MISSION</div>
            <div className="text-[15px] font-semibold">Launch an active orchestrator loop</div>
          </div>
          <button type="button" className="close-x" onClick={onClose} aria-label="Close"><X size={16} strokeWidth={1.75} /></button>
        </div>

        <MissionModeHint />

        <div className="msn-presets" role="group" aria-label="Mission presets" data-mission-presets="1">
          <span className="mono text-[10px] uppercase tracking-wider text-white/45 mr-1">Presets</span>
          {MISSION_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              className={"msn-preset-chip mono" + (presetId === p.id ? " on" : "")}
              data-preset={p.id}
              onClick={() => applyPreset(p)}
            >
              {p.label}
            </button>
          ))}
        </div>

        {allProjects.length > 0 && (
          <div className="pb-field" data-field="project-multi-select">
            <span>Projects (multi-select — first project auto-fills repo &amp; topology)</span>
            <div className="flex flex-wrap gap-1.5 pt-1">
              {allProjects.map((p) => {
                const on = projectIds.includes(p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => toggleProject(p.id)}
                    className={"msn-preset-chip mono inline-flex items-center gap-1.5" + (on ? " on" : "")}
                    data-project-pick={p.id}
                  >
                    <span className="w-2 h-2 rounded-full shrink-0" style={{ background: p.color || "#ff5500" }} />
                    {p.name}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <label className="pb-field">
          <span>Title (optional)</span>
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Ship OAuth2 PKCE login flow" />
        </label>

        <label className="pb-field">
          <span>Mission Goal</span>
          <Textarea
            rows={4}
            value={goal}
            onChange={(e) => { setGoal(e.target.value); setGoalDirty(true); }}
            placeholder="Describe the outcome. The Supervisor will split work across parallel workers, steer stuck branches, run Coder↔Reviewer loops, and escalate before completion."
            required
            autoFocus
          />
        </label>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <label className="pb-field">
            <span>Repository</span>
            <Select ariaLabel="Repository" value={repoChoice} onValueChange={handleRepoChange} options={repoOptions} data-field="repo-picker" />
            {repoChoice === "__custom__" && (
              <Input className="mt-1.5" value={customRepoPath} onChange={(e) => setCustomRepoPath(e.target.value)} placeholder="/data/repos/my-repo" aria-label="Custom repository path" />
            )}
          </label>
          <label className="pb-field">
            <span>Base Branch (baseRef)</span>
            {selectedRepo && branchChoice !== "__custom__" ? (
              <Select ariaLabel="Base branch" value={branchChoice} onValueChange={setBranchChoice} options={branchOptions} data-field="branch-picker" />
            ) : (
              <Input
                value={customBranch}
                onChange={(e) => setCustomBranch(e.target.value)}
                placeholder={selectedRepo?.currentBranch || "main"}
                aria-label="Base branch"
              />
            )}
          </label>
        </div>

        <label className="pb-field" data-field="target-node">
          <span>Target Node</span>
          <Select ariaLabel="Target Node" value={targetNode} onValueChange={setTargetNode} options={nodeOptions} />
        </label>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <label className="pb-field">
            <span>Supervisor Agent</span>
            <Select ariaLabel="Supervisor Agent" value={supervisorAgentId} onValueChange={setSupervisorAgentId} options={agentOptions} />
          </label>
          <label className="pb-field">
            <span>Budget Cap ($)</span>
            <Input type="number" min="0.5" step="0.5" value={budgetCapUsd} onChange={(e) => setBudgetCapUsd(e.target.value)} />
          </label>
          <label className="pb-field">
            <span>Token Budget (uncached, optional)</span>
            <Input type="number" min="1000" step="10000" value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} placeholder="e.g. 500000 · excludes cache reads" data-field="max-tokens" />
          </label>
          <label className="pb-field">
            <span>Supervisor Mode</span>
            <Select
              ariaLabel="Supervisor mode"
              value={supervisorMode}
              onValueChange={setSupervisorMode}
              options={[
                { value: "auto", label: "Auto · " + (supervisorApiConfigured ? "API (key configured)" : "Agent / CLI") },
                { value: "agent", label: "Agent · CLI supervisor issue per cycle" },
                { value: "api", label: supervisorApiConfigured ? "API · one JSON call per cycle" : "API · needs SUPERVISOR_API_KEY (falls back to Agent)" },
              ]}
            />
          </label>
          <label className="pb-field">
            <span>Max Parallel Workers (1–8)</span>
            <Input type="number" min="1" max="8" step="1" value={maxWorkers} onChange={(e) => setMaxWorkers(e.target.value)} />
          </label>
          <label className="pb-field">
            <span>Max Cycles (1–15)</span>
            <Input type="number" min="1" max="50" step="1" value={maxCycles} onChange={(e) => setMaxCycles(e.target.value)} />
          </label>
          <label className="pb-field">
            <span>Topology</span>
            <Select
              ariaLabel="Topology"
              value={topologyId}
              onValueChange={setTopologyId}
              options={[
                { value: "", label: "No topology" },
                ...topologies.map((t) => ({ value: t.id, label: t.name })),
                ...(topologyId && !topologies.some((t) => t.id === topologyId) ? [{ value: topologyId, label: "Selected topology" }] : []),
              ]}
            />
          </label>
          <label className="pb-field">
            <span>Project Memory</span>
            <Select ariaLabel="Project memory" value={projectScopeId} onValueChange={setProjectScopeId} options={[{ value: "", label: "None" }, ...projectScopes.map((s) => ({ value: s.id, label: s.name }))]} />
          </label>
        </div>

        <div className="pb-field pt-1">
          <span>Autonomy Policy</span>
          <div className="msn-policy-seg" role="radiogroup" aria-label="Autonomy policy">
            {AUTONOMY_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={autonomyPolicy === opt.id}
                className={"msn-policy-btn" + (autonomyPolicy === opt.id ? " on" : "")}
                data-policy={opt.id}
                onClick={() => setAutonomyPolicy(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <div className="mono text-[10px] text-white/45">{AUTONOMY_OPTIONS.find((o) => o.id === autonomyPolicy)?.hint}</div>
        </div>

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-white/10">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={busy || !goal.trim()} data-action="start-mission">
            <Play size={14} strokeWidth={1.75} /> {busy ? "Starting…" : "Launch Mission"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function HubSpokeGraph({ mission, selectedWorkerId, onSelectWorker, onNudge, onAction, busy }) {
  const wrapRef = useRef(null);
  const hubRef = useRef(null);
  const workerRefs = useRef(new Map());
  const [edges, setEdges] = useState([]);
  const [reviewEdges, setReviewEdges] = useState([]);
  const [svgSize, setSvgSize] = useState({ w: 0, h: 0 });
  const [nudgeText, setNudgeText] = useState("");
  const [goalExpanded, setGoalExpanded] = useState(false);
  useEffect(() => { setGoalExpanded(false); }, [mission?.id]);

  const workers = mission?.workers || [];
  const active = ACTIVE_STATUS.has(mission?.status);
  const lastDecision = (mission?.decisions || []).slice(-1)[0];

  const recomputeEdges = useCallback(() => {
    const wrap = wrapRef.current;
    const hub = hubRef.current;
    if (!wrap || !hub) return;
    const wr = wrap.getBoundingClientRect();
    const hr = hub.getBoundingClientRect();
    const hx = hr.left - wr.left + hr.width / 2;
    const hy = hr.bottom - wr.top;
    const nextEdges = [];
    const nextReview = [];
    const centers = new Map();

    for (const w of workers) {
      const el = workerRefs.current.get(w.id);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      const tx = r.left - wr.left + r.width / 2;
      const ty = r.top - wr.top;
      centers.set(w.id, { cx: tx, cy: r.top - wr.top + r.height / 2, top: ty, left: r.left - wr.left, right: r.right - wr.left, bottom: r.bottom - wr.top });
      const midY = hy + Math.max(20, (ty - hy) * 0.5);
      nextEdges.push({
        id: "hub>" + w.id,
        status: workerVisualStatus(w.status),
        d: "M " + hx + " " + hy + " C " + hx + " " + midY + ", " + tx + " " + midY + ", " + tx + " " + ty,
      });
    }

    for (const w of workers) {
      if (!w.parentWorkerId) continue;
      const from = centers.get(w.parentWorkerId);
      const to = centers.get(w.id);
      if (!from || !to) continue;
      const x1 = from.cx < to.cx ? from.right : from.left;
      const y1 = from.cy;
      const x2 = from.cx < to.cx ? to.left : to.right;
      const y2 = to.cy;
      const ctrlY = Math.min(y1, y2) - 22;
      nextReview.push({
        id: "rev:" + w.parentWorkerId + ">" + w.id,
        d: "M " + x1 + " " + y1 + " Q " + ((x1 + x2) / 2) + " " + ctrlY + ", " + x2 + " " + y2,
      });
    }

    setSvgSize({ w: wr.width, h: wr.height });
    setEdges(nextEdges);
    setReviewEdges(nextReview);
  }, [workers]);

  useLayoutEffect(() => {
    recomputeEdges();
    const wrap = wrapRef.current;
    if (!wrap || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => recomputeEdges());
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [recomputeEdges, mission?.id, mission?.status, workers.length]);

  const submitNudge = async (e) => {
    e?.preventDefault();
    if (!nudgeText.trim()) return;
    const msg = nudgeText.trim();
    setNudgeText("");
    await onNudge(mission.id, msg);
  };

  const spendPct = mission.budgetCapUsd ? Math.min(100, Math.round((Number(mission.costUsd || 0) / Number(mission.budgetCapUsd)) * 100)) : 0;

  return (
    <div className="msn-graph" ref={wrapRef} data-mission-graph={mission.id}>
      <svg className="msn-svg" width={svgSize.w} height={svgSize.h} aria-hidden="true">
        {edges.map((e) => (
          <path key={e.id} d={e.d} className={"msn-edge msn-edge-" + e.status} />
        ))}
        {reviewEdges.map((e) => (
          <path key={e.id} d={e.d} className="msn-edge-review" />
        ))}
      </svg>

      {/* Supervisor Hub Node */}
      <div className={"msn-hub msn-hub-" + mission.status} ref={hubRef} data-supervisor-hub="1">
        <div className="msn-hub-head">
          <div className="flex items-center gap-2 min-w-0">
            <span className="msn-hub-badge mono"><Cpu size={12} strokeWidth={1.75} /> SUPERVISOR</span>
            <span className="text-[14px] font-semibold truncate">{mission.supervisorAgentName || "Supervisor"}</span>
            {mission.supervisorBusy && <span className="mono text-[10px] text-accent">thinking…</span>}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span className="mono text-[11px] text-white/60">Cycle {mission.cycle}/{mission.maxCycles}</span>
            <MissionStatusPill status={mission.status} />
          </div>
        </div>

        {(() => {
          const goalText = String(mission.goal || "");
          const isLong = goalText.length > 210 || goalText.split("\n").length > 3;
          return (
            <div>
              <div className={"msn-hub-goal" + (isLong && !goalExpanded ? " is-collapsed" : "")}>{goalText}</div>
              {isLong && (
                <button
                  type="button"
                  className="msn-goal-toggle"
                  onClick={() => setGoalExpanded((v) => !v)}
                  aria-expanded={goalExpanded}
                >
                  {goalExpanded ? <><ChevronUp size={12} strokeWidth={1.75} /> Show less</> : <><ChevronDown size={12} strokeWidth={1.75} /> Show more</>}
                </button>
              )}
            </div>
          );
        })()}

        <div className="msn-hub-stats mono">
          <span><Coins size={12} strokeWidth={1.75} /> {fmtUsd(mission.costUsd)} / {fmtUsd(mission.budgetCapUsd)} ({spendPct}%)</span>
          <span><Clock size={12} strokeWidth={1.75} /> {fmtSecs(mission.elapsedSec)}</span>
          <span data-workers-live={workers.length}><Bot size={12} strokeWidth={1.75} /> {workers.length ? "×" + workers.length + " live · " : ""}{workers.length}/{mission.maxWorkers} workers</span>
          <span data-mission-tokens="1">
            {fmtTokens(mission.tokens)} tok
            {Number(mission.cachedTokens || 0) > 0 && <span className="text-white/45"> · {fmtTokens(mission.cachedTokens)} cached</span>}
          </span>
          {mission.prUrl && (
            <a href={mission.prUrl} target="_blank" rel="noopener noreferrer" className="msn-pr-chip mono" data-mission-pr="1">
              <GitPullRequest size={12} /> {prLabel(mission.prUrl)} <ExternalLink size={12} />
            </a>
          )}
        </div>

        {lastDecision && (
          <div className="msn-hub-last mono">
            <Sparkles size={12} strokeWidth={1.75} className="shrink-0 text-accent" />
            <span className="truncate" title={cleanFeedText(lastDecision.summary)}>C{lastDecision.cycle} · {cleanFeedText(lastDecision.summary)}</span>
          </div>
        )}

        {mission.lastSupervisorOutput && (mission.status !== "running" || workers.length === 0) && (
          <details className="msn-sup-output" data-supervisor-output="1" open={mission.status === "waiting_human"}>
            <summary className="mono text-[10px] uppercase tracking-wider text-white/55">Latest supervisor output</summary>
            <pre className="msn-worker-log scroll-thin mono text-[11px] whitespace-pre-wrap break-words">{mission.lastSupervisorOutput}</pre>
          </details>
        )}

        {mission.status === "waiting_human" && mission.escalation && (
          <div className="msn-escalation" data-mission-escalation="1">
            <div className="flex items-start gap-2 min-w-0">
              <Hand size={14} strokeWidth={1.75} className="shrink-0 text-amber-300 mt-0.5" />
              <div className="min-w-0 flex-1">
                <div className="mono text-[10px] uppercase tracking-wider text-amber-300">Human Approval Requested</div>
                <div className="text-[12.5px] text-white/90 mt-0.5">{mission.escalation.question}</div>
              </div>
            </div>
            <div className="flex items-center gap-2 mt-2">
              <Button variant="primary" disabled={busy} data-action="approve-mission" onClick={() => onAction(mission.id, "approve")}>
                <Check size={14} strokeWidth={1.75} /> {(mission.escalation?.kind === "max_cycles" || mission.cycle >= mission.maxCycles) ? "Approve (+10 cycles)" : "Approve"}
              </Button>
              <Button variant="danger" disabled={busy} data-action="reject-mission" onClick={() => onAction(mission.id, "reject")}>
                <X size={14} strokeWidth={1.75} /> Reject
              </Button>
            </div>
          </div>
        )}

        {RESUMABLE_STATUS.has(mission.status) && (
          <div className="msn-resume-bar" data-resume-bar="1">
            <div className="mono text-[11px] text-white/65 truncate">
              {mission.status === "budget_stopped"
                ? "Stopped at budget cap — Resume keeps Blackboard, skips done workers & lifts cap."
                : "Mission paused/stopped — Resume continues from Blackboard & current branch."}
            </div>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => onAction(mission.id, "resume")} data-action="resume-mission">
              <RotateCcw size={12} strokeWidth={1.75} /> Resume Mission
            </Button>
          </div>
        )}

        {active && (
          <div className="msn-hub-controls">
            <form onSubmit={submitNudge} className="msn-nudge-form">
              <Input
                value={nudgeText}
                onChange={(e) => setNudgeText(e.target.value)}
                placeholder="Nudge supervisor (e.g. prioritize tests or add reviewer)…"
                aria-label="Nudge supervisor"
              />
              <Button variant="ghost" type="submit" disabled={busy || !nudgeText.trim()} title="Send guidance to Supervisor">
                <Send size={14} strokeWidth={1.75} /> Nudge
              </Button>
            </form>
            <Button variant="danger" disabled={busy} onClick={() => onAction(mission.id, "stop")} data-action="stop-mission">
              <Square size={12} strokeWidth={1.75} /> Stop
            </Button>
          </div>
        )}
      </div>

      {/* Worker Spokes */}
      <div className="msn-spokes" data-mission-spokes={workers.length}>
        {workers.length === 0 ? (
          <div className="msn-empty-spokes mono text-[11px] text-white/45">
            {mission.lastSupervisorOutput
              ? (mission.status === "waiting_human" ? "Supervisor replied without spawning workers — see its output above. Approve to complete or Nudge to continue." : "Supervisor replied without spawning workers — see its output above.")
              : mission.status === "running" ? "Supervisor is planning initial worker branches…" : "No workers were spawned."}
          </div>
        ) : workers.map((w) => {
          const st = workerVisualStatus(w.status);
          const roleInfo = ROLE_META[w.role] || { label: w.role || "worker", cls: "msn-role-coder" };
          const selected = selectedWorkerId === w.id;
          return (
            <div
              key={w.id}
              ref={(el) => { if (el) workerRefs.current.set(w.id, el); else workerRefs.current.delete(w.id); }}
              role="button"
              tabIndex={0}
              className={"msn-worker msn-worker-" + st + (selected ? " msn-worker-selected" : "")}
              data-worker={w.id}
              data-worker-role={w.role}
              data-worker-status={w.status}
              onClick={() => onSelectWorker(w)}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelectWorker(w); } }}
            >
              <div className="msn-worker-head">
                <i className="pb-node-dot" />
                <span className="msn-worker-title truncate" title={w.title}>{w.title}</span>
              </div>
              <div className="msn-worker-badges">
                <span className={"msn-role mono " + roleInfo.cls}>{roleInfo.label}</span>
                {(w.iteration || 1) > 1 && <span className="msn-iter mono">iter #{w.iteration}</span>}
                {w.parentWorkerId && <span className="msn-iter mono" title="Linked review branch"><GitPullRequest size={12} /> review</span>}
                {w.steeredCount > 0 && <span className="msn-iter mono">steered ×{w.steeredCount}</span>}
                {(w.respawnCount || 0) > 0 && <span className="msn-iter mono" title="Watchdog fresh worktree respawns">respawn ×{w.respawnCount}</span>}
              </div>
              {(w.prUrl || (w.diffSummary && ((w.diffSummary.changedFiles || []).length > 0 || w.diffSummary.insertions > 0 || w.diffSummary.deletions > 0)) || (w.lockConflicts || []).length > 0) && (
                <div className="msn-worker-chips mono">
                  {w.prUrl && (
                    <a
                      href={w.prUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      className="msn-pr-chip"
                      data-worker-pr={w.id}
                      title={w.prUrl}
                    >
                      <GitPullRequest size={12} /> {prLabel(w.prUrl)}
                    </a>
                  )}
                  {w.diffSummary && ((w.diffSummary.changedFiles || []).length > 0 || w.diffSummary.insertions > 0 || w.diffSummary.deletions > 0) && (
                    <span className="msn-diff-chip" data-worker-diff={w.id} title={(w.diffSummary.changedFiles || []).join(", ")}>
                      +{w.diffSummary.insertions || 0}/-{w.diffSummary.deletions || 0} · {(w.diffSummary.changedFiles || []).length}f
                    </span>
                  )}
                  {(w.lockConflicts || []).length > 0 && (
                    <span className="msn-lock-chip" data-worker-lock-conflict={w.id} title={w.lockConflicts.map((c) => c.file + " (locked by " + c.lockedBy + ")").join("; ")}>
                      <Lock size={12} /> Lock conflict
                    </span>
                  )}
                </div>
              )}
              <div className="msn-worker-agent mono">{w.agentName || "worker"}</div>
              <div className="msn-worker-meta mono">
                <span className="pb-node-status">{w.status === "stuck" ? "stuck" : st}</span>
                {(w.status === "stuck" || ACTIVE_WORKER_UI.has(w.status)) && (
                  <span className={"msn-heartbeat mono" + (w.status === "stuck" ? " msn-heartbeat-stuck" : "")} title={"Last heartbeat " + fmtSecs(w.heartbeatAgeSec || 0) + " ago" + (w.stuckCount ? " · stuck ×" + w.stuckCount : "")}>
                    {w.status === "stuck" ? "Stuck · " : <HeartPulse size={12} strokeWidth={1.75} className="inline mr-0.5 shrink-0" />}
                    {fmtSecs(w.heartbeatAgeSec || 0)}
                  </span>
                )}
                <span>{fmtSecs(w.elapsedSec || 0)}</span>
                <span>{fmtUsd(w.costUsd || 0)}</span>
              </div>
              {w.error && <div className="msn-worker-err mono truncate" title={w.error}>{w.error}</div>}
            </div>
          );
        })}
      </div>
    </div>
  );
}


// Blackboard entries may be plain strings, JSON text, or typed note objects
// ({ key, type, text, author }). Render all of them as readable text.
function bbParseJson(value) {
  if (typeof value !== "string") return null;
  const t = value.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return null;
  try { return JSON.parse(t); } catch { return null; }
}

function bbEntryText(item) {
  if (item == null) return "";
  if (typeof item === "string") {
    const parsed = bbParseJson(item);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const t = parsed.text ?? parsed.title ?? parsed.decision ?? parsed.contract ?? parsed.finding ?? parsed.note ?? parsed.message;
      if (typeof t === "string" && t.trim()) return t.trim();
    }
    return item;
  }
  if (typeof item === "object") {
    const t = item.text ?? item.title ?? item.decision ?? item.contract ?? item.file ?? item.path ?? item.finding ?? item.note;
    if (typeof t === "string" && t.trim()) return t.trim();
    try { return JSON.stringify(item); } catch { return ""; }
  }
  return String(item);
}

function bbEntryKey(item) {
  if (item && typeof item === "object" && item.key) return String(item.key);
  return "";
}

function bbEntryType(item) {
  if (item && typeof item === "object" && item.type) return String(item.type);
  return "";
}

function bbEntryAuthor(item) {
  if (item && typeof item === "object" && item.author) return typeof item.author === "string" ? item.author : (item.author.name || "");
  return "";
}

function parseLock(item) {
  if (item && typeof item === "object") return { file: item.file || item.path || bbEntryText(item), owner: item.owner || item.lockedBy || null };
  const raw = bbEntryText(item);
  const paren = raw.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
  if (paren) return { file: paren[1].trim(), owner: paren[2].trim() };
  const dash = raw.match(/^(.+?)\s+(?:→|[—–])\s+(.+)$/);
  if (dash) return { file: dash[1].trim(), owner: dash[2].trim() };
  return { file: raw, owner: null };
}

function StructuredValue({ value, depth = 0 }) {
  if (value == null || typeof value !== "object") return <span className="msn-bb-val">{String(value)}</span>;
  if (Array.isArray(value)) {
    return (
      <ul className="msn-bb-struct-list">
        {value.map((v, i) => <li key={i}><StructuredValue value={v} depth={depth + 1} /></li>)}
      </ul>
    );
  }
  return (
    <dl className="msn-bb-struct">
      {Object.entries(value).map(([k, v]) => (
        <div key={k} className="msn-bb-struct-row">
          <dt className="mono">{k}</dt>
          <dd><StructuredValue value={v} depth={depth + 1} /></dd>
        </div>
      ))}
    </dl>
  );
}

function BlackboardEntry({ item }) {
  const source = typeof item === "string" ? bbParseJson(item) : (item && typeof item === "object" ? item : null);
  const text = bbEntryText(item);
  const structured = Boolean(source && typeof source === "object" && (typeof item !== "string" || text === item.trim()));
  if (structured) {
    return (
      <details className="msn-bb-structured" data-bb-structured="1">
        <summary className="mono">{Array.isArray(source) ? "List · " + source.length + " items" : "Structured entry · " + Object.keys(source).slice(0, 4).join(", ")}</summary>
        <StructuredValue value={source} />
      </details>
    );
  }
  // Plain text that itself contains an embedded JSON block: show text, offer structure.
  return <div className="msn-bb-text">{text}</div>;
}

const BLACKBOARD_SECTIONS = [
  ["decisions", "Decisions"],
  ["contracts", "Contracts"],
  ["lockedFiles", "Locked files"],
  ["findings", "Findings"],
];

function blackboardCount(bb) {
  if (!bb) return 0;
  if (Number.isFinite(bb.count)) return bb.count;
  return BLACKBOARD_SECTIONS.reduce((n, [k]) => n + (Array.isArray(bb[k]) ? bb[k].length : 0), 0);
}

function BlackboardPanel({ mission, onUpdated }) {
  const bb = mission.blackboard || {};
  const [section, setSection] = useState("findings");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [projectScopes, setProjectScopes] = useState([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [showReleased, setShowReleased] = useState(false);
  const missionEnded = !["running", "waiting_human"].includes(mission.status);
  useEffect(() => {
    listMemoryScopes().then((r) => setProjectScopes((r.scopes || []).filter((s) => s.scopeType === "project"))).catch(() => {});
  }, [mission.id]);
  const promote = async (category, item) => {
    const entry = bbEntryText(item);
    const targetScopeId = mission.projectScopeId || projectScopes[0]?.id;
    if (!targetScopeId) {
      pushToast({ ok: false, text: "Create a project memory scope first" });
      return;
    }
    try {
      await promoteMemory({ missionId: mission.id, category, text: entry, key: category, targetScopeId });
      pushToast({ ok: true, text: "Promoted to project memory" });
    } catch (err) {
      pushToast({ ok: false, text: err.message });
    }
  };
  const submit = async (e) => {
    e?.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    try {
      const res = await api("/api/missions/" + encodeURIComponent(mission.id) + "/blackboard", {
        method: "POST",
        body: JSON.stringify({ [section]: [text.trim()] }),
      });
      if (res.mission) onUpdated?.(res.mission);
      setText("");
    } catch (err) {
      pushToast({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  };
  const lockConflicts = Array.isArray(mission.fileLockConflicts) ? mission.fileLockConflicts : [];
  const rows = useMemo(() => {
    const out = [];
    for (const [key, label] of BLACKBOARD_SECTIONS) {
      const items = Array.isArray(bb[key]) ? bb[key] : [];
      items.forEach((item, i) => out.push({ id: key + ":" + i, section: key, sectionLabel: label, item, ...(key === "lockedFiles" ? parseLock(item) : {}) }));
    }
    return out;
  }, [bb.decisions, bb.contracts, bb.lockedFiles, bb.findings]);
  const counts = useMemo(() => {
    const c = { all: 0 };
    for (const r of rows) {
      if (r.section === "lockedFiles" && missionEnded) continue;
      c[r.section] = (c[r.section] || 0) + 1;
      c.all += 1;
    }
    return c;
  }, [rows, missionEnded]);
  const releasedLocks = missionEnded ? rows.filter((r) => r.section === "lockedFiles") : [];
  const q = query.trim().toLowerCase();
  const visible = rows.filter((r) => {
    if (r.section === "lockedFiles" && missionEnded) return false;
    if (filter !== "all" && r.section !== filter) return false;
    if (!q) return true;
    return (bbEntryText(r.item) + " " + (r.file || "") + " " + (r.owner || "") + " " + bbEntryKey(r.item)).toLowerCase().includes(q);
  });
  return (
    <div className="msn-blackboard msn-bb-v2 scroll-thin" data-blackboard="1">
      {lockConflicts.length > 0 && !missionEnded && (
        <div className="msn-lock-alert" data-blackboard-lock-conflicts="1">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-300">
            <Lock size={12} /> File Lock Conflicts ({lockConflicts.length})
          </div>
          <ul className="mono text-[11px] mt-1 space-y-0.5 text-amber-100/90">
            {lockConflicts.map((c, idx) => (
              <li key={idx}>
                <strong>{c.workerTitle}</strong> edited <code>{c.file}</code> (locked by {c.lockedBy})
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="msn-bb-toolbar" data-blackboard-toolbar="1">
        <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search blackboard…" aria-label="Search blackboard" className="msn-bb-search" />
        <div className="msn-bb-filters" role="group" aria-label="Filter by type">
          {[["all", "All"], ...BLACKBOARD_SECTIONS].map(([key, label]) => {
            const n = key === "lockedFiles" && missionEnded ? releasedLocks.length : (counts[key] || 0);
            return (
              <button key={key} type="button" className={"msn-bb-filter mono" + (filter === key ? " on" : "")} aria-pressed={filter === key} onClick={() => { setFilter(key); if (key === "lockedFiles" && missionEnded) setShowReleased(true); }} data-bb-filter={key}>
                {label} <span className="msn-bb-filter-n">{n}</span>
              </button>
            );
          })}
        </div>
      </div>
      {blackboardCount(bb) === 0 && (
        <div className="mono text-[11px] text-white/40 py-3 text-center">Blackboard is empty. The Supervisor and workers share decisions, contracts, locked files and findings here.</div>
      )}
      {blackboardCount(bb) > 0 && visible.length === 0 && !(filter === "lockedFiles" && missionEnded) && (
        <div className="mono text-[11px] text-white/40 py-3 text-center">No entries match.</div>
      )}
      {visible.length > 0 && (
        <ul className="msn-bb-rows" data-blackboard-rows="1">
          {visible.map((r) => (
            <li key={r.id} className="msn-bb-row" data-bb-row={r.section}>
              <span className={"msn-bb-type mono msn-bb-type-" + r.section}>{bbEntryType(r.item) || r.sectionLabel.replace(/s$/, "")}</span>
              <div className="msn-bb-body">
                {r.section === "lockedFiles" ? (
                  <div className="msn-bb-lock mono">
                    <Lock size={12} className="shrink-0" /> <span className="break-all">{r.file}</span>
                    {r.owner && <span className="msn-bb-meta">locked by {r.owner}</span>}
                  </div>
                ) : <BlackboardEntry item={r.item} />}
                {(bbEntryKey(r.item) || bbEntryAuthor(r.item)) && (
                  <div className="msn-bb-meta mono">
                    {bbEntryKey(r.item) && <span>key: {bbEntryKey(r.item)}</span>}
                    {bbEntryAuthor(r.item) && <span>· {bbEntryAuthor(r.item)}</span>}
                  </div>
                )}
              </div>
              <button type="button" className="msn-promote msn-bb-promote" data-action="promote-project" onClick={() => promote(r.section, r.item)} title="Promote to project memory">Promote → Project</button>
            </li>
          ))}
        </ul>
      )}
      {releasedLocks.length > 0 && (filter === "all" || filter === "lockedFiles") && (
        <details className="msn-bb-released" open={showReleased || filter === "lockedFiles"} onToggle={(e) => setShowReleased(e.currentTarget.open)} data-blackboard-released="1">
          <summary className="mono text-[11px]">
            <Lock size={12} className="inline mr-1" /> Released locks · {releasedLocks.length}
            <span className="msn-bb-meta"> · mission {mission.status}, locks no longer held</span>
          </summary>
          <ul className="msn-bb-rows">
            {releasedLocks.filter((r) => !q || (r.file + " " + (r.owner || "")).toLowerCase().includes(q)).map((r) => (
              <li key={r.id} className="msn-bb-row msn-bb-row-released" data-bb-row="released">
                <span className="msn-bb-type mono">Released</span>
                <div className="msn-bb-body msn-bb-lock mono">
                  <span className="break-all">{r.file}</span>
                  {r.owner && <span className="msn-bb-meta">was locked by {r.owner}</span>}
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
      <form onSubmit={submit} className="msn-bb-form">
        <Select ariaLabel="Blackboard section" value={section} onValueChange={setSection} options={BLACKBOARD_SECTIONS.map(([k, l]) => ({ value: k, label: l }))} />
        <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Add note or lock…" aria-label="Blackboard note" />
        <Button variant="ghost" type="submit" disabled={busy || !text.trim()} data-action="blackboard-add"><Plus size={14} strokeWidth={1.75} /> Add</Button>
      </form>
    </div>
  );
}


const GATE_LABEL = {
  idle: "Gate: Idle",
  passed: "Gate: Passed",
  conflicts: "Gate: Conflicts",
  failed: "Gate: Failed",
  skipped: "Gate: Skipped",
};

function IntegrationGatePill({ gate }) {
  const status = gate?.status || "idle";
  return (
    <Hint content={gate?.summary || "Integration & Merge-Conflict Gate status"} side="top">
      <span className={"msn-gate-pill mono msn-gate-" + status} data-gate-status={status}>
        <GitMerge size={12} strokeWidth={1.75} className="shrink-0" /> {GATE_LABEL[status] || ("Gate: " + status)}
      </span>
    </Hint>
  );
}

function TelemetryPanel({ mission }) {
  const metrics = Array.isArray(mission.cycleMetrics) ? mission.cycleMetrics : [];
  const workers = Array.isArray(mission.workers) ? mission.workers : [];
  const decisions = Array.isArray(mission.decisions) ? mission.decisions : [];
  const mailbox = Array.isArray(mission.mailbox) ? mission.mailbox : [];

  const maxCycle = Math.max(1, mission.cycle || 1, ...metrics.map((c) => c.cycle || 1), ...decisions.map((d) => d.cycle || 1));
  const [scrubCycle, setScrubCycle] = useState(maxCycle);

  useEffect(() => {
    setScrubCycle(maxCycle);
  }, [mission.id, maxCycle]);

  const cycleTok = (c) => Number(c.cycleTokens ?? c.deltaTokens ?? c.totalTokens ?? 0);
  const cycleCost = (c) => Number(c.cycleCostUsd ?? c.totalCostUsd ?? 0);
  const maxTokens = Math.max(1, ...metrics.map(cycleTok));
  const maxCost = Math.max(0.01, ...metrics.map(cycleCost));

  const scrubMetric = metrics.find((c) => c.cycle === scrubCycle) || metrics.filter((c) => c.cycle <= scrubCycle).slice(-1)[0] || null;
  const scrubDecisions = decisions.filter((d) => (d.cycle || 1) === scrubCycle);
  const scrubWorkers = workers.filter((w) => (w.cycleSpawned || 1) <= scrubCycle);

  return (
    <div className="msn-telemetry scroll-thin" data-telemetry="1">
      {/* 1. Per-Cycle Cost & Token Bars */}
      <div className="msn-tel-section">
        <div className="mono text-[10px] uppercase tracking-wider text-white/50 mb-1.5">Per-Cycle Token &amp; Cost Spend <span className="normal-case tracking-normal text-white/35">(bars = this cycle · Σ = cumulative)</span></div>
        {metrics.length === 0 ? (
          <div className="mono text-[11px] text-white/40 py-2">No completed cycles recorded yet.</div>
        ) : (
          <div className="msn-cycle-bars">
            {metrics.map((c) => {
              const tokPct = cycleTok(c) > 0 ? Math.max(6, Math.round((cycleTok(c) / maxTokens) * 100)) : 0;
              const costPct = cycleCost(c) > 0 ? Math.max(6, Math.round((cycleCost(c) / maxCost) * 100)) : 0;
              const isSelected = c.cycle === scrubCycle;
              return (
                <button
                  key={c.cycle}
                  type="button"
                  className={"msn-cycle-row" + (isSelected ? " on" : "")}
                  onClick={() => setScrubCycle(c.cycle)}
                  data-cycle-row={c.cycle}
                >
                  <span className="mono text-[10px] text-white/75 w-8 text-left">C{c.cycle}</span>
                  <div className="msn-cycle-tracks">
                    <div className="msn-cycle-track" title={"This cycle: " + fmtTokens(cycleTok(c)) + " tokens · cumulative: " + fmtTokens(c.totalTokens)}>
                      <div className="msn-cycle-fill-tok" style={{ width: tokPct + "%" }} />
                    </div>
                    <div className="msn-cycle-track" title={"This cycle: " + fmtUsd(cycleCost(c)) + " · cumulative: " + fmtUsd(c.totalCostUsd)}>
                      <div className="msn-cycle-fill-cost" style={{ width: costPct + "%" }} />
                    </div>
                  </div>
                  <span className="mono text-[10px] text-white/65 shrink-0 text-right" title={"Cumulative: " + fmtTokens(c.totalTokens) + " · " + fmtUsd(c.totalCostUsd)}>
                    +{fmtTokens(cycleTok(c))} · Σ {fmtTokens(c.totalTokens)} · {Math.round((c.durationMs || 0) / 1000)}s
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* 2. Per-Worker Breakdown Table */}
      <div className="msn-tel-section">
        <div className="mono text-[10px] uppercase tracking-wider text-white/50 mb-1.5">Per-Worker Breakdown ({workers.length})</div>
        {workers.length === 0 ? (
          <div className="mono text-[11px] text-white/40 py-2">No workers spawned yet.</div>
        ) : (
          <div className="msn-worker-table-wrap">
            <table className="msn-worker-table mono">
              <thead>
                <tr>
                  <th>Worker</th>
                  <th>Role / Tier</th>
                  <th>Status</th>
                  <th className="text-right">Tokens</th>
                  <th className="text-right">Cost</th>
                  <th className="text-right">Stuck</th>
                </tr>
              </thead>
              <tbody>
                {workers.map((w) => (
                  <tr key={w.id}>
                    <td className="truncate max-w-[110px]" title={w.title}>{w.title}</td>
                    <td>
                      <span className="text-white/75">{w.role}</span>
                      <span className={"msn-tier-chip msn-tier-" + (w.modelTier || "balanced")}>{w.modelTier || "balanced"}</span>
                    </td>
                    <td><span className={"msn-wstatus msn-ws-" + workerVisualStatus(w.status)}>{w.status}</span></td>
                    <td className="text-right">{fmtTokens(w.tokens)}</td>
                    <td className="text-right">{fmtUsd(w.costUsd)}</td>
                    <td className="text-right">{w.stuckCount || 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 3. Decision Timeline Scrubber */}
      <div className="msn-tel-section" data-timeline-scrubber="1">
        <div className="flex items-center justify-between gap-2 mb-1">
          <span className="mono text-[10px] uppercase tracking-wider text-white/50">Decision Timeline Scrubber</span>
          <span className="mono text-[11px] text-accent">Cycle {scrubCycle} / {maxCycle}</span>
        </div>
        <input
          type="range"
          min={1}
          max={maxCycle}
          value={scrubCycle}
          onChange={(e) => setScrubCycle(Number(e.target.value))}
          className="msn-scrubber"
          aria-label="Scrub mission cycle"
        />
        <div className="msn-scrub-summary mono text-[11px]">
          <span>Workers ≤ C{scrubCycle}: <strong>{scrubWorkers.length}</strong></span>
          <span>Cost: <strong>{fmtUsd(scrubMetric?.totalCostUsd ?? mission.costUsd)}</strong></span>
          <span>Tokens: <strong>{fmtTokens(scrubMetric?.totalTokens ?? mission.tokens)}</strong>{scrubMetric?.cycleTokens != null ? " (+" + fmtTokens(scrubMetric.cycleTokens) + " this cycle)" : ""}</span>
          <span data-supervisor-mode={mission.supervisorModeActive || "agent"}>Supervisor: <strong>{(mission.supervisorModeActive || "agent") === "api" ? "API" : "Agent"}</strong></span>
          {mission.maxTokens ? <span data-token-budget="1">Token budget: <strong>{fmtTokens(mission.tokens)} / {fmtTokens(mission.maxTokens)}</strong></span> : null}
        </div>
        {scrubDecisions.length === 0 ? (
          <div className="mono text-[11px] text-white/40 py-1.5">No decisions logged in Cycle {scrubCycle}.</div>
        ) : (
          <div className="msn-scrub-list">
            {scrubDecisions.map((d, idx) => (
              <div key={idx} className="msn-scrub-item">
                <span className="mono text-[10px] text-accent uppercase">{d.action}</span>
                <span className="text-[12px] text-white/85">{cleanFeedText(d.summary)}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 4. Peer Mailbox Snapshot */}
      {mailbox.length > 0 && (
        <div className="msn-tel-section" data-mailbox="1">
          <div className="mono text-[10px] uppercase tracking-wider text-white/50 mb-1.5">Peer Mailbox ({mailbox.length})</div>
          <div className="msn-mailbox-list">
            {mailbox.slice(-8).reverse().map((msg) => (
              <div key={msg.id} className="msn-mailbox-item">
                <div className="flex items-center justify-between gap-2 mono text-[10px]">
                  <span className="text-accent">{msg.from} → {msg.to}</span>
                  <span className="text-white/45">{msg.delivered ? "delivered" : "unread"} · C{msg.cycle || 1}</span>
                </div>
                <div className="text-[12px] text-white/80 mt-0.5">{msg.message}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}


function MissionArtifactsPanel({ mission, state }) {
  const pullStates = usePullStates([mission.prUrl, ...(mission.workers || []).map((w) => w.prUrl)].filter(Boolean));
  const prs = useMemo(() => {
    const out = [];
    const seen = new Set();
    if (mission.prUrl && !seen.has(mission.prUrl)) {
      seen.add(mission.prUrl);
      out.push({ url: mission.prUrl, label: prLabel(mission.prUrl), by: mission.supervisorAgentName || "Mission" });
    }
    for (const w of mission.workers || []) {
      if (w.prUrl && !seen.has(w.prUrl)) {
        seen.add(w.prUrl);
        out.push({ url: w.prUrl, label: prLabel(w.prUrl), by: w.agentName || w.role || "Worker", branch: w.branch });
      }
    }
    return out;
  }, [mission]);

  const branches = useMemo(() => {
    const seen = new Set();
    const out = [];
    for (const w of mission.workers || []) {
      if (w.branch && !seen.has(w.branch)) {
        seen.add(w.branch);
        out.push({ branch: w.branch, agent: w.agentName || w.role, status: w.status });
      }
    }
    return out;
  }, [mission]);

  const handoffEvents = useMemo(() => {
    const workers = mission.workers || [];
    const byId = new Map(workers.map((w) => [w.id, w]));
    const supervisor = mission.supervisorAgentName || "Supervisor";
    const out = [];
    // Mission handoffs: Supervisor → worker on spawn, worker → reviewer on review request,
    // and mailbox messages between workers.
    for (const w of workers) {
      const parent = w.parentWorkerId ? byId.get(w.parentWorkerId) : null;
      out.push({
        id: "spawn-" + w.id,
        from: parent ? (parent.agentName || parent.title) : supervisor,
        to: w.agentName || w.title,
        kind: (parent ? "review requested · " : "spawned · ") + (w.title || w.role || "worker"),
        count: 1,
        at: w.startedAt || null,
      });
    }
    for (const msg of mission.mailbox || []) {
      const from = byId.get(msg.from);
      const to = byId.get(msg.to);
      out.push({
        id: "mail-" + (msg.id || out.length),
        from: from ? (from.agentName || from.title) : (msg.from === "supervisor" ? supervisor : msg.from || supervisor),
        to: to ? (to.agentName || to.title) : (msg.to === "supervisor" ? supervisor : msg.to || "worker"),
        kind: "message · " + String(msg.message || msg.body || "").slice(0, 120),
        count: 1,
        at: msg.at || null,
      });
    }
    if (!out.length) {
      const agentById = new Map((state?.agents || []).map((a) => [a.id, a.name]));
      for (const h of state?.handoffs || []) {
        out.push({ id: h.id || (h.fromAgentId + "-" + h.toAgentId), from: agentById.get(h.fromAgentId) || h.fromAgentId, to: agentById.get(h.toAgentId) || h.toAgentId, kind: h.kind || "handoff", count: h.count || 1, at: h.lastAt || h.at || null });
      }
    }
    return out.sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));
  }, [mission, state?.agents, state?.handoffs]);

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 p-1" data-mission-artifacts="1">
      <div className="lg:col-span-7 space-y-3 min-w-0">
        <div className="glass p-3 space-y-2">
          <div className="mono text-[10px] uppercase tracking-[0.2em] text-white/45">Pull Requests ({prs.length})</div>
          {prs.length === 0 ? (
            <div className="text-xs text-white/40">No pull requests opened yet.</div>
          ) : prs.map((pr) => (
            <div key={pr.url} className="flex items-center justify-between gap-2 py-1 border-t border-white/[0.06] first:border-t-0">
              <a href={pr.url} target="_blank" rel="noopener noreferrer" className="text-xs text-white/90 hover:text-accent inline-flex items-center gap-1.5 min-w-0">
                <GitPullRequest size={13} className="text-accent shrink-0" />
                <span className="font-medium truncate">{pr.label}</span>
                {pr.branch && <span className="mono text-[10px] text-white/45 truncate">· {pr.branch}</span>}
                <ExternalLink size={10} className="shrink-0 opacity-60" />
              </a>
              <span className="inline-flex items-center gap-2 shrink-0">
                <span className="mono text-[10px] text-white/45">{pr.by}</span>
                <PullStateBadge info={pullStates[pr.url]} />
              </span>
            </div>
          ))}
        </div>

        <div className="glass p-3 space-y-2">
          <div className="mono text-[10px] uppercase tracking-[0.2em] text-white/45">Branches ({branches.length})</div>
          {branches.length === 0 ? (
            <div className="text-xs text-white/40">No worker branches recorded yet.</div>
          ) : branches.map((b) => (
            <div key={b.branch} className="flex items-center justify-between gap-2 py-1 border-t border-white/[0.06] first:border-t-0">
              <span className="mono text-xs text-white/85 inline-flex items-center gap-1.5 truncate">
                <GitBranch size={12} className="text-white/45 shrink-0" /> {b.branch}
              </span>
              <span className="mono text-[10px] text-white/45 shrink-0">{b.agent} · {b.status}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="lg:col-span-5 glass p-3 space-y-2 min-w-0">
        <div className="mono text-[10px] uppercase tracking-[0.2em] text-white/45">Handoffs &amp; Events ({handoffEvents.length})</div>
        {handoffEvents.length === 0 ? (
          <div className="text-xs text-white/40">No agent handoffs derived yet. Handoffs appear here automatically as agents delegate and review work.</div>
        ) : (
          <div className="space-y-2">
            {handoffEvents.map((ev) => (
              <div key={ev.id} className="p-2 rounded border border-white/[0.06] bg-white/[0.02] text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-white/90 inline-flex items-center gap-1 truncate">
                    {ev.from} <ArrowRight size={11} className="text-accent shrink-0" /> {ev.to}
                  </span>
                  <span className="mono text-[10px] text-white/40 shrink-0">
                    {ev.at ? new Date(ev.at).toLocaleTimeString("en-GB", { timeZone: "Europe/Kyiv", hour12: false, hour: "2-digit", minute: "2-digit" }) : ""}
                  </span>
                </div>
                <div className="mono text-[10px] text-white/45 mt-0.5">{ev.kind}{ev.count > 1 ? " · ×" + ev.count : ""}</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default function MissionsPanel({ state, container, initialMissionId, onActiveCountChange, launchRequest = null, onOpenProject = null }) {
  const [missions, setMissions] = useState([]);
  const [selectedId, setSelectedId] = useState(initialMissionId || null);
  const [selectedWorker, setSelectedWorker] = useState(null);
  const [newOpen, setNewOpen] = useState(false);
  const [cloneSource, setCloneSource] = useState(null);
  const [missionFilter, setMissionFilter] = useState("all");
  const [presetTopologyId, setPresetTopologyId] = useState("");
  const [presetLaunch, setPresetLaunch] = useState(null);
  const [busy, setBusy] = useState(false);
  const [feedTab, setFeedTab] = useState("overview");
  const loaded = useRef(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [supervisorApiConfigured, setSupervisorApiConfigured] = useState(false);

  const reload = useCallback(async () => {
    try {
      const res = await api("/api/missions");
      const list = Array.isArray(res.missions) ? res.missions : [];
      setMissions(list);
      setSupervisorApiConfigured(Boolean(res.supervisorApiConfigured));
      loaded.current = true;
      setInitialLoading(false);
      setLoadError("");
    } catch (err) {
      // Don't spin forever if the first fetch fails; the 8s poll keeps retrying.
      setLoadError(err?.message || "Request failed");
      if (!loaded.current) setInitialLoading(false);
    }
  }, []);

  useEffect(() => { reload(); }, [reload]);
  useEffect(() => {
    if (!launchRequest?.nonce) return;
    setPresetTopologyId(launchRequest.topologyId || "");
    setNewOpen(true);
  }, [launchRequest]);

  useEffect(() => {
    if (initialMissionId) setSelectedId(initialMissionId);
  }, [initialMissionId]);

  useEffect(() => {
    const active = missions.filter((m) => ACTIVE_STATUS.has(m.status)).length;
    onActiveCountChange?.(active);
  }, [missions, onActiveCountChange]);

  useEffect(() => onWsMessage((m) => {
    if (m.type === "mission_deleted" && m.id) {
      setMissions((prev) => prev.filter((x) => x.id !== m.id));
    } else if (m.type === "missions_cleared") {
      reload();
    } else if (m.type === "mission" && m.mission) {
      setMissions((prev) => {
        const idx = prev.findIndex((x) => x.id === m.mission.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = m.mission;
          return next;
        }
        return [m.mission, ...prev];
      });
      setInitialLoading(false);
    }
  }), []);

  useEffect(() => {
    const t = setInterval(reload, 8000);
    return () => clearInterval(t);
  }, [reload]);

  const finishedMissionsCount = useMemo(() => countFinished(missions), [missions]);
  const filteredMissions = useMemo(() => missions.filter((m) => matchesHistoryFilter(m.status, missionFilter)), [missions, missionFilter]);

  const removeMission = async (m) => {
    try {
      await deleteMission(m.id);
      setMissions((prev) => prev.filter((x) => x.id !== m.id));
      if (selectedId === m.id) setSelectedId(null);
      pushToast({ ok: true, text: "Mission deleted" });
    } catch (e) { pushToast({ ok: false, text: e.message }); }
  };

  const clearFinished = async () => {
    try {
      const res = await clearFinishedMissions();
      setMissions((prev) => prev.filter((x) => ACTIVE_STATUS.has(x.status)));
      pushToast({ ok: true, text: "Cleared " + (res.removed || 0) + " finished missions" });
    } catch (e) { pushToast({ ok: false, text: e.message }); }
  };

  const openClone = (m) => {
    setPresetTopologyId(m.topologyId || "");
    setCloneSource(m);
    setNewOpen(true);
    pushToast({ ok: true, text: "Cloned mission settings" });
  };

  const shown = useMemo(() => {
    const pool = filteredMissions.length ? filteredMissions : missions;
    if (selectedId) return pool.find((m) => m.id === selectedId) || pool[0] || null;
    return pool.find((m) => ACTIVE_STATUS.has(m.status)) || pool[0] || null;
  }, [missions, filteredMissions, selectedId]);

  const liveSelectedWorker = useMemo(() => {
    if (!selectedWorker || !shown) return null;
    return (shown.workers || []).find((w) => w.id === selectedWorker.id) || null;
  }, [shown, selectedWorker]);

  const doAction = async (id, action) => {
    setBusy(true);
    try {
      const res = await api("/api/missions/" + encodeURIComponent(id) + "/" + action, { method: "POST", body: "{}" });
      if (res.mission) {
        setMissions((prev) => prev.map((m) => (m.id === res.mission.id ? res.mission : m)));
      }
      pushToast({
        ok: true,
        text: action === "approve" ? "Mission approved" : action === "reject" ? "Mission rejected" : action === "resume" ? "Mission resumed" : "Mission stopped",
      });
    } catch (e) {
      pushToast({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const doNudge = async (id, message) => {
    setBusy(true);
    try {
      const res = await api("/api/missions/" + encodeURIComponent(id) + "/nudge", {
        method: "POST",
        body: JSON.stringify({ message }),
      });
      if (res.mission) {
        setMissions((prev) => prev.map((m) => (m.id === res.mission.id ? res.mission : m)));
      }
      pushToast({ ok: true, text: "Nudge queued for Supervisor" });
    } catch (e) {
      pushToast({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const doRunGate = async (id) => {
    setBusy(true);
    try {
      const res = await runMissionGate(id, {});
      if (res.mission) {
        setMissions((prev) => prev.map((m) => (m.id === res.mission.id ? res.mission : m)));
      }
      pushToast({
        ok: res.gate?.status === "passed" || res.gate?.status === "skipped",
        text: "Integration Gate: " + (res.gate?.summary || res.gate?.status || "checked"),
      });
    } catch (e) {
      pushToast({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const agents = state?.agents || [];

  return (
    <div className="msn-panel" data-missions-panel="1">
      <div className="msn-toolbar">
        <div className="min-w-0">
          <div className="text-[13px] font-semibold">Supervisor Orchestrator Missions</div>
          <MissionModeHint />
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <Button variant="ghost" onClick={reload} title="Refresh missions"><RefreshCw size={14} strokeWidth={1.75} /></Button>
          <Button variant="primary" size="md" onClick={() => { setPresetTopologyId(""); setCloneSource(null); setNewOpen(true); }} data-action="new-mission">
            <Plus size={14} strokeWidth={1.75} /> New Mission
          </Button>
        </div>
      </div>

      {!shown && initialLoading ? (
        <Panel className="msn-empty msn-loading" data-missions-loading="1" role="status" aria-live="polite">
          <RefreshCw size={16} strokeWidth={1.75} className="msn-loading-spin text-white/45" />
          <div className="mono text-[11px] text-white/50">Loading Supervisor Missions…</div>
        </Panel>
      ) : !shown && loadError ? (
        <LoadError title="missions" message={loadError} onRetry={() => { setInitialLoading(true); reload(); }} />
      ) : !shown ? (
        <Panel className="msn-empty">
          <Cpu size={16} strokeWidth={1.75} className="text-accent" />
          <div className="text-[14px] font-semibold">No Supervisor Missions yet</div>
          <p className="text-[12px] text-white/55 max-w-md text-center">
            Give a high-level goal and budget cap. The Supervisor spawns parallel workers, steers stuck agents, runs review iterations, and escalates to you in Inbox &amp; Telegram before finishing.
          </p>
          <Button variant="primary" size="md" onClick={() => { setPresetTopologyId(""); setNewOpen(true); }} data-action="new-mission-empty">
            <Plus size={14} strokeWidth={1.75} /> Launch First Mission
          </Button>
        </Panel>
      ) : (
        <div className="msn-workspace">
          <Panel className="msn-graph-card msn-detail-card" data-mission-detail="1">
            <div className="flex items-center justify-between gap-2 pb-2 mb-3 border-b border-white/10">
              <div className="min-w-0">
                <div className="text-[14px] font-semibold truncate">{shown.title}</div>
                <div className="copy-host inline-flex items-center gap-1 mono text-[10px] text-white/45">
                  <span>{shown.id} · mode: {shown.adapterMode} · {shown.requireHumanApproval ? "human gate on" : "auto-complete"}</span>
                  <CopyButton value={shown.id} label="Copy mission ID" />
                </div>
                {(shown.topologyName || (shown.memoryBadges || []).length > 0) && (
                  <div className="msn-topo-badges">
                    {shown.topologyName && <span className="msn-topo-badge" data-topology={shown.topologyId || ""}>{shown.topologyName}</span>}
                    {(shown.memoryBadges || []).map((badge) => (
                      <span key={badge.scopeId} className={"msn-topo-badge msn-topo-" + (badge.scopeType || "project")} data-scope={badge.scopeId}>
                        {badge.label} <em>{badge.access}</em>
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                <IntegrationGatePill gate={shown.integrationGate} />
                <Hint content="Run dry-run Integration & Merge-Conflict Gate" side="top">
                  <Button variant="secondary" size="sm" className="msn-gate-run" disabled={busy} onClick={() => doRunGate(shown.id)} data-action="run-gate">
                    <GitMerge size={14} strokeWidth={1.75} /> Run Gate
                  </Button>
                </Hint>
                <PolicyPill policy={shown.autonomyPolicy} />
                <Hint content="Clone mission goal & settings into New Mission" side="top">
                  <Button variant="ghost" size="sm" onClick={() => openClone(shown)} data-action="clone-mission">
                    <Copy size={14} strokeWidth={1.75} /> Clone
                  </Button>
                </Hint>
                {!ACTIVE_STATUS.has(shown.status) && (
                  <ConfirmDeleteButton
                    iconOnly
                    tooltip="Delete mission"
                    ariaLabel={"Delete mission " + shown.title}
                    dataAction="delete-mission"
                    onConfirm={() => removeMission(shown)}
                  />
                )}
              </div>
              {shown.summary && shown.status === "done" && (
                <span className="mono text-[11px] text-green-300 hidden sm:inline truncate max-w-[260px]" title={shown.summary}>
                  <ShieldCheck size={12} className="inline mr-1" />{shown.summary}
                </span>
              )}
              {shown.error && shown.status !== "done" && (
                <span className="mono text-[11px] text-red-300 hidden sm:inline truncate max-w-[260px]" title={shown.error}>
                  <AlertTriangle size={12} className="inline mr-1" />{shown.error}
                </span>
              )}
            </div>

            {(shown.parentMissionId || (shown.childMissionIds || []).length > 0 || (shown.mailbox || []).length > 0) && (
              <div className="msn-hierarchy-links mono text-[11px]">
                {shown.parentMissionId && (
                  <button type="button" className="msn-link-chip" onClick={() => setSelectedId(shown.parentMissionId)} data-parent-link={shown.parentMissionId}>
                    <GitBranch size={12} /> Parent: {missions.find((x) => x.id === shown.parentMissionId)?.title || shown.parentMissionId}
                  </button>
                )}
                {shown.domain && <span className="msn-domain-chip">domain: {shown.domain}</span>}
                {(shown.childMissionIds || []).map((cid) => (
                  <button key={cid} type="button" className="msn-link-chip" onClick={() => setSelectedId(cid)} data-child-link={cid}>
                    <GitBranch size={12} /> Sub: {missions.find((x) => x.id === cid)?.title || cid}
                  </button>
                ))}
                {(shown.mailbox || []).length > 0 && (
                  <button type="button" className="msn-link-chip" onClick={() => setFeedTab("telemetry")} data-mailbox-pill="1">
                    <Mail size={12} /> Mailbox: {shown.mailbox.length} ({shown.mailbox.filter((x) => !x.delivered).length} unread)
                  </button>
                )}
              </div>
            )}

            {(shown.fileLockConflicts || []).length > 0 && (
              <div className="msn-lock-alert mb-2" data-mission-lock-conflicts="1">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-amber-300">
                  <Lock size={14} /> File Lock Conflict: {shown.fileLockConflicts.length} locked file(s) edited by another worker
                </div>
                <ul className="msn-gate-conflicts mono text-[11px]">
                  {shown.fileLockConflicts.slice(-5).map((c, idx) => (
                    <li key={idx}>
                      <strong>{c.workerTitle}</strong> touched <code>{c.file}</code> (locked by {c.lockedBy})
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {shown.integrationGate && (shown.integrationGate.status === "conflicts" || shown.integrationGate.status === "failed") && (
              <div className="msn-gate-alert" data-gate-conflicts="1">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-red-300">
                  <AlertTriangle size={14} /> Integration Gate: {shown.integrationGate.summary}
                </div>
                {(shown.integrationGate.conflicts || []).length > 0 && (
                  <ul className="msn-gate-conflicts mono text-[11px]">
                    {shown.integrationGate.conflicts.map((c, idx) => (
                      <li key={idx}>
                        <strong>{c.branch}</strong>: {(c.files || []).join(", ")}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}



        <div className="msn-context-row" data-mission-context="1">
          <div className="msn-context-group">
            <span className="msn-context-label mono">Projects</span>
            {(shown.projects || []).length > 0 ? (shown.projects || []).map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => onOpenProject?.(p.id)}
                className="proj-chip mono hover:border-accent/60 transition"
              >
                <span className="w-2 h-2 rounded-full shrink-0" style={{ background: p.color || "#ff5500" }} />
                {p.name}
              </button>
            )) : <span className="mono text-[10px] text-white/35">Unassigned</span>}
          </div>
          {shown.repoPath && (
            <div className="msn-context-group">
              <span className="msn-context-label mono">Repo</span>
              <span className="proj-chip mono" title={shown.repoPath}><FolderGit2 size={11} /> {shown.repoPath.split("/").filter(Boolean).pop()}</span>
            </div>
          )}
          {shown.topologyName && (
            <div className="msn-context-group">
              <span className="msn-context-label mono">Topology</span>
              <span className="proj-chip proj-chip-accent mono"><Workflow size={11} /> {shown.topologyName}</span>
            </div>
          )}
          {(shown.memoryBadges || []).length > 0 && (
            <div className="msn-context-group">
              <span className="msn-context-label mono">Memory</span>
              {(shown.memoryBadges || []).slice(0, 4).map((mb) => (
                <span key={mb.scopeId} className="proj-chip mono">
                  <Database size={10} /> {mb.label || mb.scopeId} · {mb.access}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="msn-detail-tabs" role="tablist" aria-label="Mission detail">
          <button type="button" role="tab" id="msn-tab-overview" aria-controls="msn-tabpanel" aria-selected={feedTab === "overview"} className={"msn-detail-tab" + (feedTab === "overview" ? " on" : "")} onClick={() => setFeedTab("overview")} data-feed-tab="overview">
            <LayoutDashboard size={14} strokeWidth={1.75} className="shrink-0" /> Overview
          </button>
          <button type="button" role="tab" id="msn-tab-artifacts" aria-controls="msn-tabpanel" aria-selected={feedTab === "artifacts"} className={"msn-detail-tab" + (feedTab === "artifacts" ? " on" : "")} onClick={() => setFeedTab("artifacts")} data-feed-tab="artifacts">
            <GitPullRequest size={14} strokeWidth={1.75} className="shrink-0" /> Artifacts
            <span className="msn-detail-tab-count mono">{((shown.prUrl ? 1 : 0) + (shown.workers || []).filter((w) => w.branch).length)}</span>
          </button>
          <button type="button" role="tab" id="msn-tab-feed" aria-controls="msn-tabpanel" aria-selected={feedTab === "feed"} className={"msn-detail-tab" + (feedTab === "feed" ? " on" : "")} onClick={() => setFeedTab("feed")} data-feed-tab="feed">
            <Activity size={14} strokeWidth={1.75} className="shrink-0" /> Feed
            <span className="msn-detail-tab-count mono" data-feed-count="1">{(shown.decisions || []).length}</span>
          </button>
          <button type="button" role="tab" id="msn-tab-blackboard" aria-controls="msn-tabpanel" aria-selected={feedTab === "blackboard"} className={"msn-detail-tab" + (feedTab === "blackboard" ? " on" : "")} onClick={() => setFeedTab("blackboard")} data-feed-tab="blackboard">
            <ClipboardList size={14} strokeWidth={1.75} className="shrink-0" /> Blackboard
            <span className="msn-detail-tab-count mono" data-blackboard-count="1">{blackboardCount(shown.blackboard)}</span>
          </button>
          <button type="button" role="tab" id="msn-tab-telemetry" aria-controls="msn-tabpanel" aria-selected={feedTab === "telemetry"} className={"msn-detail-tab" + (feedTab === "telemetry" ? " on" : "")} onClick={() => setFeedTab("telemetry")} data-feed-tab="telemetry">
            <BarChart3 size={14} strokeWidth={1.75} className="shrink-0" /> Telemetry
          </button>
        </div>

        <div className="msn-detail-body" role="tabpanel" id="msn-tabpanel" aria-labelledby={"msn-tab-" + feedTab} data-mission-tab={feedTab}>
          {feedTab === "overview" ? (
            <div className="space-y-3">
              <MissionTopologyMap key={shown.id} mission={shown} state={state} onSelectWorker={(w) => setSelectedWorker(w)} />
              <HubSpokeGraph
                mission={shown}
                selectedWorkerId={liveSelectedWorker?.id || null}
                onSelectWorker={(w) => setSelectedWorker(w)}
                onNudge={doNudge}
                onAction={doAction}
                busy={busy}
              />
              <WorkGrid
                mission={shown}
                state={state}
                onSelectWorker={(w) => setSelectedWorker(w)}
                compact
              />
            </div>
          ) : feedTab === "artifacts" ? (
            <MissionArtifactsPanel mission={shown} state={state} />
          ) : feedTab === "blackboard" ? (
            <BlackboardPanel mission={shown} onUpdated={(m) => setMissions((prev) => prev.map((x) => (x.id === m.id ? m : x)))} />
          ) : feedTab === "telemetry" ? (
            <TelemetryPanel mission={shown} />
          ) : (
            <div className="msn-feed scroll-thin">
              {(shown.decisions || []).length === 0 ? (
                <div className="mono text-[11px] text-white/40 py-4 text-center">Waiting for first supervisor cycle…</div>
              ) : [...(shown.decisions || [])].reverse().map((d, i) => (
                <div key={i} className="msn-feed-item">
                  <div className="flex items-center justify-between gap-2 mono text-[10px] text-white/50">
                    <span className="text-accent font-semibold">Cycle {d.cycle} · {d.action}</span>
                    <span>{d.at ? new Date(d.at).toLocaleTimeString("en-GB", { hour12: false }) : ""}</span>
                  </div>
                  <div className="text-[12px] text-white/85 mt-0.5">{cleanFeedText(d.summary)}</div>
                  {d.reason && <div className="mono text-[10px] text-white/45 mt-0.5">{d.reason}</div>}
                </div>
              ))}
            </div>
          )}
        </div>
      </Panel>
        </div>
      )}

      {missions.length > 0 && (
        <Panel className="msn-history-panel history-panel" data-run-history="missions">
          <HistoryToolbar
            title="Run History"
            count={filteredMissions.length}
            totalCount={missions.length}
            filter={missionFilter}
            onFilterChange={setMissionFilter}
            filterAriaLabel="Filter missions by status"
            filterAttr="mission"
            finishedCount={finishedMissionsCount}
            onClearFinished={clearFinished}
            clearTooltip="Remove all completed, failed, and stopped missions"
            clearDataAction="clear-finished-missions"
          />
          <div className="history-list scroll-thin" role="list" aria-label="Run History">
            {filteredMissions.map((m) => {
              const workerCount = Array.isArray(m.workers) ? m.workers.length : 0;
              const startedTime = (m.startedAt || m.createdAt)
                ? new Date(m.startedAt || m.createdAt).toLocaleTimeString("en-GB", { timeZone: "Europe/Kyiv", hour12: false, hour: "2-digit", minute: "2-digit" })
                : "";
              return (
                <HistoryItem
                  key={m.id}
                  id={m.id}
                  selected={shown?.id === m.id}
                  onSelect={() => { setSelectedId(m.id); setSelectedWorker(null); }}
                  status={m.status}
                  title={m.title}
                  tooltip={m.title + " · Cycle " + m.cycle + "/" + m.maxCycles + " · " + m.status}
                  meta={[
                    startedTime,
                    "C" + (m.cycle || 0) + "/" + (m.maxCycles || 0),
                    workerCount + (workerCount === 1 ? " worker" : " workers"),
                    m.topologyName || m.targetNodeId || null,
                    m.costUsd != null ? fmtUsd(m.costUsd) : null,
                  ]}
                  dataAttr={{ "data-mission-history-item": m.id }}
                  actions={
                    <HistoryActions
                      id={m.id}
                      status={m.status}
                      kind="mission"
                      title={m.title}
                      onRepeat={() => openClone(m)}
                      onDelete={() => removeMission(m)}
                    />
                  }
                />
              );
            })}
            {filteredMissions.length === 0 && (
              <div className="mono text-[11px] text-white/50 px-2 py-3 text-center">No missions match this filter.</div>
            )}
          </div>
        </Panel>
      )}
      {liveSelectedWorker && (
        <Drawer
          open
          onOpenChange={(o) => { if (!o) setSelectedWorker(null); }}
          title={liveSelectedWorker.title}
          label="Worker details"
          container={container}
        >
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={workerVisualStatus(liveSelectedWorker.status) === "running" ? "running" : workerVisualStatus(liveSelectedWorker.status) === "succeeded" ? "idle" : workerVisualStatus(liveSelectedWorker.status) === "failed" ? "error" : "stuck"} dot>
                {liveSelectedWorker.status}
              </Badge>
              <span className="pb-chip mono">{liveSelectedWorker.role}</span>
              <span className="pb-chip mono">iter #{liveSelectedWorker.iteration || 1}</span>
              <span className="pb-chip mono">{fmtSecs(liveSelectedWorker.elapsedSec || 0)}</span>
              <span className="pb-chip mono">{fmtUsd(liveSelectedWorker.costUsd || 0)}</span>
            </div>
            <div className="mono text-[11px] text-white/55">
              Agent: <span className="text-white/85">{liveSelectedWorker.agentName || "worker"}</span>
              {liveSelectedWorker.issueIdentifier ? " · " + liveSelectedWorker.issueIdentifier : ""}
            </div>
            {liveSelectedWorker.error && (
              <div className="p-2.5 rounded-md bg-red-500/10 border border-red-500/30 mono text-[11px] text-red-300">
                {liveSelectedWorker.error}
              </div>
            )}
            <LiveRunPanel key={liveSelectedWorker.id}
              runId={liveSelectedWorker.runId || null}
              status={liveSelectedWorker.status || ""}
              stuck={liveSelectedWorker.status === "stuck"}
              stdoutTail={liveSelectedWorker.stdoutTail || ""}
              stderrTail={liveSelectedWorker.stderrTail || ""}
              branch={liveSelectedWorker.branch || null}
              prUrl={liveSelectedWorker.prUrl || null}
              diffSummary={liveSelectedWorker.diffSummary || null}
              diffStat={liveSelectedWorker.diffStat || liveSelectedWorker.diffSummary?.diffStat || ""}
              steerIssueId={liveSelectedWorker.issueId || null}
              steerAgentId={liveSelectedWorker.agentId || null}
              workerOutput={liveSelectedWorker.output || ""}
            />
          </div>
        </Drawer>
      )}

      {newOpen && (
        <NewMissionModal
          agents={agents}
          initialTopologyId={presetTopologyId}
          initialProjectIds={presetLaunch?.projectIds || []}
          initialRepoPath={presetLaunch?.repoPath || ""}
          initialProjectScopeId={presetLaunch?.projectScopeId || ""}
          initialMission={cloneSource}
          supervisorApiConfigured={supervisorApiConfigured}
          onClose={() => { setNewOpen(false); setCloneSource(null); setPresetLaunch(null); }}
          onCreated={(m) => {
            setMissions((prev) => [m, ...prev.filter((x) => x.id !== m.id)]);
            setSelectedId(m.id);
          }}
        />
      )}
    </div>
  );
}

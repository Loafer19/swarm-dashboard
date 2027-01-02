import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity, AlertTriangle, ArrowLeft, ArrowRight, BarChart3, Bot, ClipboardList, Database, Folder, FolderGit2, Layers, LayoutDashboard, Search, SlidersHorizontal, Workflow, Check, ChevronDown, ChevronUp, Clock, Coins, Copy, Cpu, Flag, ExternalLink, GitBranch, GitMerge, GitPullRequest, Hand, HeartPulse, Lock, Mail, Play, Plus, RefreshCw, RotateCcw, Send, ShieldCheck, Sparkles, Square, X,
} from "lucide-react";
import { api, clearFinishedMissions, deleteMission, listMemoryScopes, listProjects, listRepos, assignMissionWorkerNode, listTopologies, listWorkers, missionIsArchived, MISSIONS_LIST_PATH, promoteMemory, runMissionGate } from "../api.js";
import LiveRunPanel from "./LiveRunPanel.jsx";
import { LoadError } from "../ui/LoadError.jsx";
import { ArtifactList, fmtBytes } from "../ui/ArtifactList.jsx";
import { Markdown } from "../ui/Markdown.jsx";
import { usePullStates, PullStateBadge } from "../ui/PullState.jsx";
import { useCiGate, CiGateBadge, ciGateBlocks } from "../ui/CiGate.jsx";
import { MissionModeHint, MissionTopologyMap } from "./TopologyExplain.jsx";
import { targetNodeOptions } from "./workerNodes.js";
import { parentsOf } from "./topologyMatrixModel.js";
import { pushToast } from "../toast.js";
import { Badge, Button, ConfirmDeleteButton, CopyButton, Drawer, EmptyState, Hint, HistoryActions, HistoryItem, HistoryToolbar, matchesHistoryFilter, Input, Modal, PageHeader, DetailHeader, DetailBack, PageSearch, PageSubnav, PageToolbar, Panel, Segmented, Select, Textarea } from "../ui/index.js";
import { isWsLive, onWsMessage } from "../wsBus.js";
import { summarizeMission } from "../missionSummary.js";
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

// Items a follow-up can pick from the parent report: markdown headings and list items.
export function parseReportItems(text) {
  const out = [];
  const seen = new Set();
  let inCode = false;
  for (const raw of String(text || "").split(/\r?\n/)) {
    if (/^\s*```/.test(raw)) { inCode = !inCode; continue; }
    if (inCode) continue;
    let m = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(raw);
    let kind = "heading";
    if (!m) { m = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(raw); kind = "item"; }
    if (!m) continue;
    const t = m[1].replace(/\*\*|__|`/g, "").trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push({ text: t.slice(0, 300), kind });
    if (out.length >= 60) break;
  }
  return out;
}

function NewMissionModal({
  agents,
  initialTopologyId = "",
  initialProjectIds = [],
  initialRepoPath = "",
  initialProjectScopeId = "",
  initialMission = null,
  followUpParent = null,
  initialBaseRef = "",
  supervisorApiConfigured = false,
  onClose,
  onCreated,
}) {
  const [presetId, setPresetId] = useState("");
  const [title, setTitle] = useState(() => followUpParent?.title ? ("Follow-up: " + followUpParent.title).slice(0, 100) : (initialMission?.title ? (initialMission.title + " (copy)").slice(0, 100) : ""));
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
  const [repoChoice, setRepoChoice] = useState(initialRepoPath || initialMission?.repoPath || "");
  const [customRepoPath, setCustomRepoPath] = useState("");
  const [branchChoice, setBranchChoice] = useState(initialBaseRef || initialMission?.baseRef || "");
  const [customBranch, setCustomBranch] = useState("");
  const [targetNode, setTargetNode] = useState(() => initialMission?.targetNode || "auto");
  const [workerNodes, setWorkerNodes] = useState([]);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const followUp = Boolean(followUpParent);
  const [parentArtifacts, setParentArtifacts] = useState([]);
  const [pickedArtifacts, setPickedArtifacts] = useState([]);
  const [reportItems, setReportItems] = useState([]);
  const [pickedItems, setPickedItems] = useState([]);

  useEffect(() => {
    if (!followUpParent) return;
    let cancelled = false;
    api("/api/missions/" + encodeURIComponent(followUpParent.id) + "/artifacts")
      .then((r) => {
        if (cancelled) return;
        const list = r.artifacts || [];
        setParentArtifacts(list);
        const rep = list.find((a) => a.virtual && a.type === "report");
        setPickedArtifacts(rep ? [rep.id] : []);
      })
      .catch(() => {});
    if (followUpParent.result) setReportItems(parseReportItems(followUpParent.result));
    return () => { cancelled = true; };
  }, [followUpParent?.id]);

  useEffect(() => { if (initialTopologyId) setTopologyId(initialTopologyId); }, [initialTopologyId]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      listProjects().catch(() => ({ projects: [] })),
      listRepos().catch(() => ({ repos: [] })),
      listTopologies().catch(() => ({ topologies: [] })),
      listMemoryScopes().catch(() => ({ scopes: [] })),
      listWorkers().catch(() => ({ nodes: [] })),
    ]).then(([projRes, repoRes, topoRes, scopeRes, nodeRes]) => {
      if (cancelled) return;
      const projList = projRes.projects || [];
      const repoList = repoRes.repos || [];
      const topoList = topoRes.topologies || [];
      const scopeList = (scopeRes.scopes || []).filter((s) => s.scopeType === "project");
      setAllProjects(projList);
      setRepos(repoList);
      setTopologies(topoList);
      setProjectScopes(scopeList);
      setWorkerNodes(Array.isArray(nodeRes?.nodes) ? nodeRes.nodes : []);

      // Determine preselected project: explicit initialProjectIds -> cloned mission -> first project
      const pickedIds = initialProjectIds?.length
        ? initialProjectIds
        : (initialMission?.projectIds?.length ? initialMission.projectIds : (projList[0]?.id ? [projList[0].id] : []));
      if (pickedIds.length) setProjectIds(pickedIds);
      const primary = pickedIds.length ? projList.find((p) => p.id === pickedIds[0]) : null;

      // Default repo strictly from the preselected project's repos (never blindly repos[0] like platform)
      const explicitRepo = initialRepoPath || initialMission?.repoPath || "";
      const projectDefaultRepo = primary?.repos?.find((r) => r.isDefault)?.path || primary?.repos?.[0]?.path || "";
      const desiredRepo = explicitRepo || projectDefaultRepo;

      if (desiredRepo) {
        const match = repoList.find((r) => r.path === desiredRepo);
        if (match) {
          setRepoChoice(match.path);
          setBranchChoice((cur) => cur || match.currentBranch || match.branches?.[0] || "main");
        } else {
          setRepoChoice("__custom__");
          setCustomRepoPath(desiredRepo);
          const defBr = primary?.repos?.[0]?.baseBranch?.replace(/^origin\//, "") || "main";
          setBranchChoice("__custom__");
          setCustomBranch((cur) => cur || defBr);
        }
      } else {
        setRepoChoice("");
        setBranchChoice("");
      }

      if (followUpParent) {
        const fs = topoList.find((t) => t.id === "topo-fs") || topoList.find((t) => /full-?stack/i.test(t.name || ""));
        if (fs) setTopologyId(fs.id);
      } else if (primary?.defaultTopologyId && !initialTopologyId && !initialMission?.topologyId) {
        setTopologyId(primary.defaultTopologyId);
      }
      if (primary?.memoryScopeId && !initialProjectScopeId && !initialMission?.projectScopeId) {
        setProjectScopeId(primary.memoryScopeId);
      } else if (!initialProjectScopeId && !initialMission?.projectScopeId && scopeList[0]?.id) {
        setProjectScopeId((cur) => cur || scopeList[0].id);
      }
    });
    return () => { cancelled = true; };
  }, []);

  const selectedRepo = useMemo(() => repos.find((r) => r.path === repoChoice) || null, [repos, repoChoice]);

  const applyProjectDefaults = (p) => {
    if (!p) return;
    const defRepo = p.repos?.find((r) => r.isDefault)?.path || p.repos?.[0]?.path || "";
    if (defRepo) {
      const match = repos.find((r) => r.path === defRepo);
      if (match) {
        setRepoChoice(match.path);
        setBranchChoice(match.currentBranch || match.branches?.[0] || "main");
      } else {
        setRepoChoice("__custom__");
        setCustomRepoPath(defRepo);
        setBranchChoice("__custom__");
        setCustomBranch(p.repos?.[0]?.baseBranch?.replace(/^origin\//, "") || "main");
      }
    }
    if (p.defaultTopologyId) setTopologyId(p.defaultTopologyId);
    if (p.memoryScopeId) setProjectScopeId(p.memoryScopeId);
  };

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
      if (!exists && (prev.length === 0 || !repoChoice)) {
        const p = allProjects.find((x) => x.id === pid);
        applyProjectDefaults(p);
      } else if (exists && next.length > 0 && prev[0] === pid) {
        const p = allProjects.find((x) => x.id === next[0]);
        applyProjectDefaults(p);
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

  // Prioritize repos belonging to selected projects at the top of the picker
  const repoOptions = useMemo(() => {
    const projRepoPaths = new Set();
    for (const pid of projectIds) {
      const p = allProjects.find((x) => x.id === pid);
      for (const r of p?.repos || []) if (r.path) projRepoPaths.add(r.path);
    }
    const sorted = [...repos].sort((a, b) => {
      const aHit = projRepoPaths.has(a.path) ? 0 : 1;
      const bHit = projRepoPaths.has(b.path) ? 0 : 1;
      return aHit - bHit;
    });
    return [
      { value: "", label: "None / agent default" },
      ...sorted.map((r) => ({
        value: r.path,
        label: (projRepoPaths.has(r.path) ? "★ " : "") + r.name + (r.currentBranch ? " (" + r.currentBranch + ")" : ""),
      })),
      { value: "__custom__", label: "Custom path…" },
    ];
  }, [repos, projectIds, allProjects]);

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
          ...(followUpParent ? {
            parentMissionId: followUpParent.id,
            followUp: true,
            inputArtifactIds: pickedArtifacts,
            inputItems: pickedItems,
          } : {}),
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

  const advancedSummary = [
    POLICY_LABEL[autonomyPolicy] || autonomyPolicy,
    maxWorkers + "w",
    maxCycles + "c",
    "$" + (Number(budgetCapUsd) || 15),
    targetNode && targetNode !== "auto" ? targetNode : "Auto machine",
  ].join(" · ");

  return (
    <Modal open onOpenChange={(o) => { if (!o) onClose(); }} label="New mission" className="pb-launch msn-launch-modal">
      <form onSubmit={submit} className="msn-modal-form" data-new-mission-form="1">
        <div className="msn-modal-head">
          <div className="min-w-0">
            <div className="mono text-[10px] tracking-[0.2em] text-accent">{followUp ? "Follow-up mission" : "New mission"}</div>
            <div className="text-[15px] font-semibold">{followUp ? "Continue from: " + followUpParent.title : "Describe the goal"}</div>
          </div>
          <button type="button" className="close-x" onClick={onClose} aria-label="Close"><X size={16} strokeWidth={1.75} /></button>
        </div>

        <div className="msn-modal-body scroll-thin">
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
              <span>Projects (preselected — first project sets default repo &amp; topology)</span>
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
                      aria-pressed={on}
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
            <span>Mission Goal</span>
            <Textarea
              rows={4}
              value={goal}
              onChange={(e) => { setGoal(e.target.value); setGoalDirty(true); }}
              required
              autoFocus
              placeholder={followUp ? "What should this follow-up do with the parent results? e.g. Implement fixes for the selected items." : "Describe the outcome. The Supervisor will split work across parallel workers, steer stuck branches, run Coder↔Reviewer loops, and escalate before completion."}
            />
            {followUp && (
              <span className="mono text-[10px] text-white/45 normal-case tracking-normal" data-followup-goal-hint="1">
                Describe the follow-up work. The parent artifacts below are passed by reference; agents fetch them on demand.
              </span>
            )}
          </label>

          {followUp && (
            <div className="pb-field space-y-2" data-followup-inputs="1">
              <span>Inputs from parent mission</span>
              <div className="space-y-1" data-followup-artifacts="1">
                {parentArtifacts.length === 0 && <div className="mono text-[10px] text-white/40">No artifacts on the parent mission.</div>}
                {parentArtifacts.map((a) => (
                  <label key={a.id} className="flex items-center gap-2 text-xs text-white/85 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={pickedArtifacts.includes(a.id)}
                      onChange={(e) => setPickedArtifacts((prev) => e.target.checked ? [...prev, a.id] : prev.filter((x) => x !== a.id))}
                      data-followup-artifact={a.id}
                    />
                    <span className={"mono text-[9px] uppercase px-1 rounded border " + (a.type === "report" ? "border-accent/40 text-accent" : "border-white/15 text-white/50")}>{a.type === "report" ? "Report" : "File"}</span>
                    <span className="truncate">{a.title || a.name}</span>
                    <span className="mono text-[10px] text-white/40 shrink-0">{fmtBytes(a.size)}</span>
                  </label>
                ))}
              </div>
              {reportItems.length > 0 && (
                <details className="mt-1" open data-followup-items="1">
                  <summary className="mono text-[10px] text-white/55 cursor-pointer">Report items to include ({pickedItems.length}/{reportItems.length})</summary>
                  <div className="mt-1 space-y-1 max-h-48 overflow-auto scroll-thin">
                    {reportItems.map((it) => (
                      <label key={it.text} className={"flex items-start gap-2 text-xs text-white/80 cursor-pointer " + (it.kind === "heading" ? "font-semibold" : "pl-3")}>
                        <input
                          type="checkbox"
                          className="mt-0.5"
                          checked={pickedItems.includes(it.text)}
                          onChange={(e) => setPickedItems((prev) => e.target.checked ? [...prev, it.text] : prev.filter((x) => x !== it.text))}
                          data-followup-item="1"
                        />
                        <span>{it.text}</span>
                      </label>
                    ))}
                  </div>
                </details>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <label className="pb-field">
              <span>Repository</span>
              <Select ariaLabel="Repository" value={repoChoice} onValueChange={handleRepoChange} options={repoOptions} data-field="repo-picker" />
              {repoChoice === "__custom__" && (
                <Input className="mt-1.5" value={customRepoPath} onChange={(e) => setCustomRepoPath(e.target.value)} placeholder="/data/repos/my-repo" aria-label="Custom repository path" />
              )}
            </label>
            <label className="pb-field">
              <span>Base branch</span>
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

          {topologies.length > 0 && (
            <label className="pb-field">
              <span>Topology</span>
              <Select
                ariaLabel="Topology"
                value={topologyId && topologies.some((t) => t.id === topologyId) ? topologyId : "__default__"}
                onValueChange={(v) => setTopologyId(v === "__default__" ? "" : v)}
                options={[
                  { value: "__default__", label: "Default (Hub & Spoke)" },
                  ...topologies.map((t) => ({ value: t.id, label: t.name })),
                ]}
              />
            </label>
          )}

          <div className="msn-adv-box">
            <button
              type="button"
              className="msn-adv-toggle"
              onClick={() => setShowAdvanced((v) => !v)}
              aria-expanded={showAdvanced}
              data-action="toggle-advanced"
            >
              <span className="inline-flex items-center gap-1.5 mono text-[11px] font-semibold">
                <SlidersHorizontal size={12} /> Advanced settings
              </span>
              <span className="mono text-[10px] text-white/45 truncate">{advancedSummary}</span>
              {showAdvanced ? <ChevronUp size={13} className="shrink-0" /> : <ChevronDown size={13} className="shrink-0" />}
            </button>

            {showAdvanced && (
              <div className="msn-adv-body space-y-2.5" data-advanced-section="1">
                <label className="pb-field">
                  <span>Title (optional)</span>
                  <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Auto-generated from goal if left blank" />
                </label>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <label className="pb-field" data-field="target-node">
                    <span>Target Machine</span>
                    <Select ariaLabel="Target Machine" value={targetNode} onValueChange={setTargetNode} options={nodeOptions} />
                  </label>
                  <label className="pb-field">
                    <span>Supervisor Agent</span>
                    <Select ariaLabel="Supervisor Agent" value={supervisorAgentId} onValueChange={setSupervisorAgentId} options={agentOptions} />
                  </label>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <label className="pb-field">
                    <span>Autonomy Policy</span>
                    <Select
                      ariaLabel="Autonomy Policy"
                      value={autonomyPolicy}
                      onValueChange={setAutonomyPolicy}
                      options={AUTONOMY_OPTIONS.map((o) => ({ value: o.id, label: o.label }))}
                    />
                  </label>
                  <label className="pb-field">
                    <span>Supervisor mode</span>
                    <Select
                      ariaLabel="Supervisor mode"
                      value={supervisorMode}
                      onValueChange={setSupervisorMode}
                      options={[
                        { value: "auto", label: "Auto · Agent / CLI" },
                        ...(supervisorApiConfigured ? [{ value: "api", label: "Direct API" }] : []),
                      ]}
                    />
                  </label>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <label className="pb-field">
                    <span>Max Workers</span>
                    <Input type="number" min={1} max={8} value={maxWorkers} onChange={(e) => setMaxWorkers(e.target.value)} />
                  </label>
                  <label className="pb-field">
                    <span>Max Cycles</span>
                    <Input type="number" min={1} max={50} value={maxCycles} onChange={(e) => setMaxCycles(e.target.value)} />
                  </label>
                  <label className="pb-field">
                    <span>Budget Cap ($)</span>
                    <Input type="number" min={0.5} step="0.5" value={budgetCapUsd} onChange={(e) => setBudgetCapUsd(e.target.value)} />
                  </label>
                  <label className="pb-field">
                    <span>Token Cap</span>
                    <Input type="number" min={0} placeholder="optional" value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} />
                  </label>
                </div>

                {projectScopes.length > 0 && (
                  <label className="pb-field">
                    <span>Project Memory Scope</span>
                    <Select
                      ariaLabel="Project Memory Scope"
                      value={projectScopeId || "__none__"}
                      onValueChange={(v) => setProjectScopeId(v === "__none__" ? "" : v)}
                      options={[
                        { value: "__none__", label: "None" },
                        ...projectScopes.map((s) => ({ value: s.id, label: s.name })),
                      ]}
                    />
                  </label>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="msn-modal-foot" data-new-mission-footer="1">
          <Button type="button" variant="ghost" size="md" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" size="md" disabled={busy || !goal.trim()} data-action="launch-mission-submit">
            <Play size={14} strokeWidth={1.75} /> {busy ? "Launching…" : "Launch Mission"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

const INTEGRATION_LABEL = {
  waiting_children: "waiting for sub-missions",
  children_failed: "sub-mission failed",
  running: "integrator working",
  verifying: "verifying",
  retrying: "retrying",
  verified: "verified",
  failed: "failed",
};

function MissionLineage({ mission, onOpenMission }) {
  const parent = mission.parentMissionId ? (mission.parentMission || { id: mission.parentMissionId }) : null;
  const children = Array.isArray(mission.childMissions) ? mission.childMissions : [];
  const inputs = mission.inputs;
  if (!parent && !children.length) return null;
  return (
    <div className="glass px-3 py-2 space-y-1.5 text-xs" data-mission-lineage="1">
      {parent && (
        <div className="flex items-center gap-1.5 flex-wrap" data-lineage-parent="1">
          <ArrowLeft size={12} className="text-white/45" />
          <span className="text-white/55">{mission.followUp ? "Follow-up of" : "Sub-mission of"}</span>
          <button type="button" className="text-accent hover:underline truncate" onClick={() => onOpenMission(parent.id)} disabled={parent.status === "deleted"}>
            {parent.title || parent.id}
          </button>
          {inputs?.artifacts?.length > 0 && (
            <span className="mono text-[10px] text-white/45" data-lineage-inputs="1">
              · inputs: {inputs.artifacts.map((a) => (a.type === "report" ? "Report" : a.name || a.title)).join(", ")}
              {inputs.items?.length ? " · " + inputs.items.length + " selected item" + (inputs.items.length === 1 ? "" : "s") : ""}
            </span>
          )}
        </div>
      )}
      {children.length > 0 && (
        <div className="flex items-center gap-1.5 flex-wrap" data-lineage-children="1">
          <ArrowRight size={12} className="msn-lineage-muted" />
          <span className="msn-lineage-muted">{children.some((c) => c.followUp) ? "Follow-up missions:" : "Sub-missions:"}</span>
          {children.map((c) => (
            <button key={c.id} type="button" className="msn-result-worker mono" onClick={() => onOpenMission(c.id)} data-lineage-child={c.id} title={(c.branches || []).join(", ")}>
              {c.title} <span className={"msn-lineage-status is-" + c.status}>· {c.status}</span>
              {(c.branches || []).length > 0 && (
                <span className="msn-lineage-branch" data-lineage-child-branch={c.id}>
                  <GitBranch size={11} /> {(c.branches || []).length === 1 ? c.branches[0] : (c.branches || []).length + " branches"}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
      {mission.integration && (
        <div className="flex items-center gap-1.5 flex-wrap" data-mission-integration={mission.integration.status || ""}>
          <GitMerge size={12} className="msn-lineage-muted" />
          <span className="msn-lineage-muted">Integration</span>
          <span className={"msn-integration-pill is-" + (mission.integration.status || "waiting")} data-integration-status={mission.integration.status || ""}>
            {INTEGRATION_LABEL[mission.integration.status] || mission.integration.status}
          </span>
          {mission.integration.branch && <span className="mono msn-lineage-branch" data-integration-branch="1"><GitBranch size={11} /> {mission.integration.branch}</span>}
          {mission.integration.prUrl && (
            <a className="mono msn-lineage-branch text-accent hover:underline" href={mission.integration.prUrl} target="_blank" rel="noreferrer" data-integration-pr="1">
              <GitPullRequest size={11} /> PR
            </a>
          )}
          {mission.integration.attempts > 1 && <span className="mono msn-lineage-branch">attempt {mission.integration.attempts}</span>}
        </div>
      )}
      {mission.integration?.lastError && mission.integration.status !== "verified" && (
        <div className="mono msn-integration-error whitespace-pre-wrap" data-integration-error="1">{String(mission.integration.lastError).slice(0, 400)}</div>
      )}
    </div>
  );
}

const FINISHED_UI = new Set(["done", "failed", "stopped", "cancelled", "budget_stopped", "error"]);

function plainExcerpt(text, max = 220) {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, max);
}

// Prominent final report for finished missions.
function MissionResultPanel({ mission, onSelectWorker, onFollowUp }) {
  const [expanded, setExpanded] = useState(false);
  if (!FINISHED_UI.has(mission.status)) return null;
  const result = mission.result || "";
  const workers = mission.workers || [];
  const summary = String(mission.summary || "").trim();
  const showSummary = summary && plainExcerpt(summary) !== plainExcerpt(result) && !result.startsWith(summary.replace(/…$/, ""));
  const long = result.length > 2400 || result.split("\n").length > 40;
  const failed = mission.status !== "done";
  return (
    <section className={"msn-result" + (failed ? " msn-result-bad" : "")} data-mission-result="1" aria-label="Mission result">
      <div className="msn-result-head">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <span className="msn-section-title msn-result-title">
            <Flag size={13} strokeWidth={1.75} className="inline mr-1 -mt-0.5" />
            {mission.status === "done" ? "Result" : "Result · " + String(mission.status).replace(/_/g, " ")}
          </span>
          {mission.finishedAt && <span className="mono text-[10px] text-white/45">{fmtMissionTime(mission.finishedAt)}</span>}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {mission.prUrl && (
            <a href={mission.prUrl} target="_blank" rel="noopener noreferrer" className="msn-pr-chip mono" data-result-pr="1">
              <GitPullRequest size={12} /> {prLabel(mission.prUrl)} <ExternalLink size={12} />
            </a>
          )}
          {result && <CopyButton value={result} label="Copy result" alwaysVisible />}
          {onFollowUp && (
            <Button variant="secondary" size="sm" onClick={() => onFollowUp(mission)} data-action="followup-mission-result">
              <ArrowRight size={13} strokeWidth={1.75} /> Follow-up mission
            </Button>
          )}
        </div>
      </div>
      {failed && mission.error && (
        <div className="msn-result-error mono">{mission.error}</div>
      )}
      {result ? (
        <div className={"msn-result-body scroll-thin" + (long && !expanded ? " is-collapsed" : "")} data-mission-result-body="1">
          <Markdown text={result} />
        </div>
      ) : (
        <div className="mono text-[11px] text-white/45">No final report was recorded for this mission.</div>
      )}
      {long && (
        <button type="button" className="msn-goal-toggle" onClick={() => setExpanded((v) => !v)} aria-expanded={expanded} data-action="toggle-result">
          {expanded ? <><ChevronUp size={12} /> Show less</> : <><ChevronDown size={12} /> Show full result</>}
        </button>
      )}
      {showSummary && (
        <div className="msn-result-summary"><span className="mono text-[10px] uppercase tracking-wider text-white/45 mr-1.5">Summary</span>{summary}</div>
      )}
      {workers.length > 0 && (
        <div className="msn-result-workers" data-result-workers="1">
          <span className="mono text-[10px] uppercase tracking-wider text-white/45">Worker outputs</span>
          <div className="flex flex-wrap gap-1.5 mt-1">
            {workers.map((w) => (
              <button key={w.id} type="button" className="msn-result-worker mono" onClick={() => onSelectWorker(w)} data-result-worker={w.id} title={w.output ? plainExcerpt(w.output, 300) : "Open worker"}>
                <span className={"pb-node-dot msn-dot-" + workerVisualStatus(w.status)} />
                {w.title}
                <span className="text-white/40">· {w.status}</span>
                <ArrowRight size={11} />
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

// Supervisor (Architect) details opened from the live topology.
function SupervisorDrawer({ mission, onClose, container, onSelectWorker }) {
  const decisions = [...(mission.decisions || [])].reverse();
  const mailbox = [...(mission.mailbox || [])].reverse();
  const supTokens = Number(mission.supervisorTokens || 0);
  return (
    <Drawer open onOpenChange={(o) => { if (!o) onClose(); }} title={(mission.supervisorAgentName || "Supervisor") + " · Supervisor"} label="Supervisor details" container={container}>
      <div className="space-y-3" data-supervisor-drawer="1">
        <div className="flex flex-wrap items-center gap-1.5">
          <MissionStatusPill status={mission.status} />
          <span className="pb-chip mono">Cycle {mission.cycle || 0}/{mission.maxCycles || 0}</span>
          <span className="pb-chip mono">{(mission.decisions || []).length} decisions</span>
          <span className="pb-chip mono">{fmtTokens(supTokens)} supervisor tok</span>
          <span className="pb-chip mono">{fmtTokens(mission.tokens)} mission tok{Number(mission.cachedTokens || 0) > 0 ? " · " + fmtTokens(mission.cachedTokens) + " cached" : ""}</span>
          {Number(mission.costUsd || 0) > 0 && <span className="pb-chip mono">{fmtUsd(mission.costUsd)}</span>}
          <span className="pb-chip mono">{mission.supervisorModeActive || mission.supervisorMode || "auto"}</span>
        </div>
        {mission.result && (
          <div>
            <div className="mono text-[10px] uppercase tracking-wider text-white/45 mb-1">Result</div>
            <div className="msn-result-body scroll-thin"><Markdown text={mission.result} /></div>
          </div>
        )}
        {mission.lastSupervisorOutput && (
          <details className="msn-sup-out" open={!mission.result}>
            <summary className="mono text-[10px] text-white/50 cursor-pointer select-none">LAST SUPERVISOR OUTPUT</summary>
            <pre className="msn-sup-pre scroll-thin mono">{mission.lastSupervisorOutput}</pre>
          </details>
        )}
        <div>
          <div className="mono text-[10px] uppercase tracking-wider text-white/45 mb-1">Decisions ({decisions.length})</div>
          {decisions.length === 0 ? <div className="mono text-[11px] text-white/40">No decisions yet.</div> : (
            <div className="msn-feed scroll-thin" style={{ maxHeight: 320 }}>
              {decisions.map((d, i) => (
                <div key={i} className="msn-feed-item">
                  <div className="flex items-center justify-between gap-2 mono text-[10px] text-white/50">
                    <span className="text-accent font-semibold">Cycle {d.cycle} · {d.action}</span>
                    <span>{d.at ? new Date(d.at).toLocaleTimeString("en-GB", { hour12: false }) : ""}</span>
                  </div>
                  <div className="text-[12px] mt-0.5">{cleanFeedText(d.summary || d.action)}</div>
                  {d.reason && <div className="mono text-[10px] text-white/45 mt-0.5">{d.reason}</div>}
                </div>
              ))}
            </div>
          )}
        </div>
        <div>
          <div className="mono text-[10px] uppercase tracking-wider text-white/45 mb-1">Mailbox ({mailbox.length})</div>
          {mailbox.length === 0 ? <div className="mono text-[11px] text-white/40">No peer messages.</div> : (
            <div className="space-y-1 scroll-thin" style={{ maxHeight: 240, overflowY: "auto" }}>
              {mailbox.map((msg, i) => (
                <div key={msg.id || i} className="msn-feed-item">
                  <div className="mono text-[10px] text-white/50">C{msg.cycle || 1} · {msg.from} → {msg.to}</div>
                  <div className="text-[12px] mt-0.5 whitespace-pre-wrap">{msg.message}</div>
                </div>
              ))}
            </div>
          )}
        </div>
        {(mission.workers || []).length > 0 && (
          <div>
            <div className="mono text-[10px] uppercase tracking-wider text-white/45 mb-1">Workers</div>
            <div className="flex flex-wrap gap-1.5">
              {(mission.workers || []).map((w) => (
                <button key={w.id} type="button" className="msn-result-worker mono" onClick={() => { onClose(); onSelectWorker(w); }}>
                  {w.title} <span className="text-white/40">· {w.status}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </Drawer>
  );
}

function WorkerGroupDrawer({ group, onClose, container, onSelectWorker }) {
  return (
    <Drawer open onOpenChange={(o) => { if (!o) onClose(); }} title={group.label || "Workers"} label="Worker group" container={container}>
      <div className="space-y-1.5" data-worker-group-drawer="1">
        {group.workers.length === 0 && <div className="mono text-[11px] text-white/40">No workers mapped to this node.</div>}
        {group.workers.map((w) => (
          <button key={w.id} type="button" className="msn-worker-row w-full text-left" onClick={() => { onClose(); onSelectWorker(w); }} data-group-worker={w.id}>
            <div className="msn-worker-row-top">
              <span className="pb-node-dot shrink-0 mt-1" />
              <div className="msn-worker-row-title">{w.title}</div>
              <span className="msn-worker-status-pill mono">{w.status}</span>
            </div>
            <div className="msn-worker-row-meta mono"><span>{w.role}</span><span>{w.agentName || "worker"}</span></div>
          </button>
        ))}
      </div>
    </Drawer>
  );
}

function HubSpokeGraph({ mission, selectedWorkerId, onSelectWorker, onNudge, onAction, busy }) {
  const ciGate = useCiGate(mission?.id, mission?.status === "waiting_human");
  const [ciConfirm, setCiConfirm] = useState(false);
  useEffect(() => { setCiConfirm(false); }, [mission?.id, mission?.status]);
  const approveWithGate = () => {
    if (ciGate?.warn && !ciConfirm) { setCiConfirm(true); return; }
    setCiConfirm(false);
    onAction(mission.id, "approve");
  };
  const [nudgeText, setNudgeText] = useState("");
  const [goalExpanded, setGoalExpanded] = useState(false);
  const [roleFilter, setRoleFilter] = useState("all");
  const workers = mission.workers || [];
  const spendPct = mission.budgetCapUsd > 0 ? Math.min(100, Math.round((Number(mission.costUsd || 0) / mission.budgetCapUsd) * 100)) : 0;

  const roles = useMemo(() => {
    const counts = {};
    for (const w of workers) {
      const r = w.role || "coder";
      counts[r] = (counts[r] || 0) + 1;
    }
    return counts;
  }, [workers]);

  const visibleWorkers = useMemo(() => {
    if (roleFilter === "all") return workers;
    return workers.filter((w) => (w.role || "coder") === roleFilter);
  }, [workers, roleFilter]);

  const activeCount = workers.filter((w) => ACTIVE_WORKER_UI.has(w.status)).length;
  const doneCount = workers.filter((w) => workerVisualStatus(w.status) === "succeeded").length;
  const failCount = workers.filter((w) => workerVisualStatus(w.status) === "failed" || w.status === "stuck").length;

  const sendNudge = (e) => {
    e.preventDefault();
    if (!nudgeText.trim()) return;
    onNudge(mission.id, nudgeText.trim());
    setNudgeText("");
  };

  return (
    <div className="msn-graph" data-mission-overview-body="1">
      <div className={"msn-hub msn-hub-" + mission.status} data-mission-hub="1">
        <div className="msn-hub-head">
          <div className="flex items-center gap-2 min-w-0">
            <span className="msn-role-badge msn-role-supervisor mono"><Cpu size={12} strokeWidth={1.75} /> Supervisor</span>
            <span className="font-semibold text-[13px] truncate">{mission.supervisorAgentName || "Supervisor"}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span className="mono text-[11px] text-[color:var(--text-muted)]">{mission.maxCycles ? "Cycle " + (mission.cycle || 0) + "/" + mission.maxCycles : "Cycle " + (mission.cycle || 0)}</span>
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
          <span data-workers-live={workers.length}><Bot size={12} strokeWidth={1.75} /> {activeCount > 0 ? activeCount + " running · " : ""}{workers.length} total{mission.maxWorkers != null && mission.maxWorkers !== "" ? " (cap " + mission.maxWorkers + ")" : ""}</span>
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

        {mission.lastDecision && (
          <div className="msn-hub-decision mono">
            <Sparkles size={12} strokeWidth={1.75} className="text-accent shrink-0" />
            <span className="truncate">C{mission.lastDecision.cycle} · {cleanFeedText(mission.lastDecision.summary || mission.lastDecision.action)}</span>
          </div>
        )}

        {mission.supervisorOutput && (
          <details className="msn-sup-out">
            <summary className="mono text-[10px] text-white/50 cursor-pointer select-none">LATEST SUPERVISOR OUTPUT</summary>
            <pre className="msn-sup-pre scroll-thin mono">{mission.supervisorOutput}</pre>
          </details>
        )}

        {mission.status === "waiting_human" && (
          <div className="msn-escalation" data-mission-escalation="1">
            <div className="flex items-start gap-2">
              <Hand size={15} className="text-amber-300 shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1">
                <div className="text-[12px] font-semibold text-amber-200">{mission.escalation?.question || "Supervisor needs your decision"}</div>
                {mission.escalation?.reason && <div className="mono text-[10px] text-white/55 mt-0.5">{mission.escalation.reason}</div>}
              </div>
            </div>
            <CiGateBadge gate={ciGate} />
            <div className="flex flex-wrap gap-1.5 mt-2">
              <Button variant="primary" size="sm" disabled={busy || ciGateBlocks(ciGate)} onClick={approveWithGate} data-action="approve-mission" title={ciGateBlocks(ciGate) ? "CI gate blocks approval while PR checks are " + ciGate.ci : undefined}>
                <Check size={13} /> {ciConfirm ? "Approve anyway" : "Approve"}
              </Button>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => onAction(mission.id, "reject")} data-action="reject-mission">
                <X size={13} /> Reject
              </Button>
            </div>
          </div>
        )}

        {ACTIVE_STATUS.has(mission.status) && (
          <form onSubmit={sendNudge} className="msn-nudge-row">
            <Input
              value={nudgeText}
              onChange={(e) => setNudgeText(e.target.value)}
              placeholder="Steer Supervisor (queued for next cycle)…"
              aria-label="Steer Supervisor"
            />
            <Button type="submit" variant="secondary" size="sm" disabled={busy || !nudgeText.trim()}>
              <Send size={12} /> Nudge
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => onAction(mission.id, "stop")} data-action="stop-mission">
              <Square size={12} /> Stop
            </Button>
          </form>
        )}

        {RESUMABLE_STATUS.has(mission.status) && (
          <div className="msn-resume-bar">
            <span className="mono text-[11px] text-white/60">Paused or stopped. Resume continues from the shared notes and the current branch.</span>
            <Button type="button" variant="primary" size="sm" disabled={busy} onClick={() => onAction(mission.id, "resume")} data-action="resume-mission">
              <RotateCcw size={12} /> Resume mission
            </Button>
          </div>
        )}
      </div>

      {/* Single readable Workers section (handoffs live in MissionTopologyMap above) */}
      <div className="msn-workers-section" data-mission-workers="1">
        <div className="msn-workers-head">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="msn-section-title">
              Workers ({workers.length})
            </span>
            {workers.length > 0 && (
              <span className="mono text-[10px] text-white/45">
                {activeCount > 0 ? activeCount + " active · " : ""}{doneCount} done{failCount > 0 ? " · " + failCount + " failed/stuck" : ""}
              </span>
            )}
          </div>
          {workers.length > 3 && Object.keys(roles).length > 1 && (
            <Segmented
              chips
              row
              ariaLabel="Filter workers by role"
              options={[["all", "All", workers.length], ...Object.entries(roles).map(([r, cnt]) => [r, ROLE_META[r]?.label || r, cnt])].map(([value, label, count]) => ({
                value,
                label: label + " (" + count + ")",
                selected: roleFilter === value,
                onSelect: () => setRoleFilter(value),
              }))}
            />
          )}
        </div>

        {workers.length === 0 ? (
          <div className="msn-no-workers">
            {ACTIVE_STATUS.has(mission.status)
              ? "Supervisor is analyzing the goal and spawning parallel workers…"
              : "No workers were spawned."}
          </div>
        ) : (
          <div className="msn-workers-list">
            {visibleWorkers.map((w) => {
              const st = workerVisualStatus(w.status);
              const rm = ROLE_META[w.role] || ROLE_META.coder;
              const sel = selectedWorkerId === w.id;
              const attempts = Math.max(1, Number(w.iteration || 1));
              return (
                <div key={w.id} className={"msn-worker-slot" + (w.selfCheck || w.selfCheckPending ? " msn-worker-card" + (sel ? " selected" : "") : "")}>
                <button
                  type="button"
                  onClick={() => onSelectWorker(w)}
                  className={"msn-worker-row msn-w-" + st + (w.status === "stuck" ? " msn-w-stuck" : "") + (sel ? " selected" : "")}
                  data-mission-worker={w.id}
                >
                  <div className="msn-worker-row-top">
                    <span className="pb-node-dot shrink-0 mt-1" />
                    <div className="msn-worker-row-title">{w.title}</div>
                    <span className={"msn-worker-status-pill mono msn-ws-" + (w.status === "stuck" ? "stuck" : st)}>
                      {w.status === "stuck" ? "stuck" : st}
                    </span>
                  </div>

                  <div className="msn-worker-row-meta mono">
                    <span className={"msn-role-tag " + rm.cls}>{rm.label}</span>
                    <span className="text-white/75">{w.agentName || "worker"}</span>
                    <span>C{w.cycleSpawned || 1}</span>
                    {attempts > 1 && <span className="msn-iter">Attempt #{attempts}</span>}
                    <span>{fmtSecs(w.elapsedSec || 0)}</span>
                    {(w.status === "stuck" || ACTIVE_WORKER_UI.has(w.status)) && (
                      <span className={"msn-heartbeat" + (w.status === "stuck" ? " msn-heartbeat-stuck" : "")}>
                        {w.status === "stuck" ? "Stuck · " : <HeartPulse size={11} className="inline mr-0.5" />}
                        {fmtSecs(w.heartbeatAgeSec || 0)}
                      </span>
                    )}
                    {w.branch && (
                      <span className="msn-branch-chip" title={w.branch}>
                        <GitBranch size={11} /> {w.branch}
                      </span>
                    )}
                    {w.prUrl && (
                      <a
                        href={w.prUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="msn-pr-chip"
                        data-worker-pr={w.id}
                      >
                        <GitPullRequest size={11} /> {prLabel(w.prUrl)}
                      </a>
                    )}
                    {w.diffSummary && (w.diffSummary.changedFiles?.length > 0 || w.diffSummary.insertions > 0 || w.diffSummary.deletions > 0) && (
                      <span className="msn-diff-chip" data-worker-diff={w.id} title={(w.diffSummary.changedFiles || []).join(", ")}>
                        +{w.diffSummary.insertions || 0}/-{w.diffSummary.deletions || 0} · {(w.diffSummary.changedFiles || []).length}f
                      </span>
                    )}
                    {(w.lockConflicts || []).length > 0 && (
                      <span className="msn-lock-chip" data-worker-lock-conflict={w.id}>
                        <Lock size={11} /> Lock conflict
                      </span>
                    )}
                  </div>

                  {w.error && <div className="msn-worker-err mono">{w.error}</div>}
                </button>
                <WorkerSelfCheck worker={w} />
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

const SELF_CHECK_LABELS = {
  goal: "Goal & acceptance criteria",
  scope: "Diff scoped, no stray files",
  edge: "Error, restart & lifecycle paths",
  security: "Security",
  checks: "Checks run on the real path",
  config: "Config & deploy",
  ui: "UI at desktop and 390px",
};
const SELF_CHECK_ORDER = Object.keys(SELF_CHECK_LABELS);

// Worker's self-check before review: chip + expandable list of claims (not proof).
function WorkerSelfCheck({ worker }) {
  const sc = worker.selfCheck;
  if (!sc && !worker.selfCheckPending) return null;
  const items = Array.isArray(sc?.items) ? sc.items : [];
  const byId = new Map(items.map((i) => [i.id, i]));
  const expected = Array.isArray(sc?.expected) ? sc.expected : null;
  const order = expected ? expected.map((e) => e.id) : SELF_CHECK_ORDER;
  const labels = expected
    ? Object.fromEntries(expected.map((e) => [e.id, String(e.text || e.id).split(" — ")[0].slice(0, 80) + (e.conditional ? " (if domain files)" : "")]))
    : SELF_CHECK_LABELS;
  const conditional = new Set((expected || []).filter((e) => e.conditional).map((e) => e.id));
  // Reported conditional checks count in both numbers; unreported ones are not applicable.
  const counted = order.filter((id) => !conditional.has(id) || byId.has(id));
  const total = counted.length;
  const ok = counted.filter((id) => ["pass", "na"].includes(byId.get(id)?.status)).length;
  const pending = Boolean(worker.selfCheckPending);
  const tone = pending || !sc ? "pending" : sc.status === "pass" ? "pass" : sc.status === "missing" ? "missing" : "fail";
  const label = pending
    ? "Self-check · follow-up running"
    : !sc
    ? "Self-check · follow-up running"
    : sc.status === "missing"
      ? "Self-check · not reported"
      : "Self-check " + ok + "/" + total + (sc.failed ? " · " + sc.failed + " fail" : "");
  return (
    <details className={"msn-selfcheck msn-selfcheck-" + tone} data-worker-selfcheck={worker.id} data-selfcheck-status={sc ? sc.status : "pending"}>
      <summary className="msn-selfcheck-chip mono" onClick={(e) => e.stopPropagation()}>
        <ClipboardList size={11} />
        <span>{label}</span>
        {(sc?.nudged || pending) && <span className="msn-selfcheck-nudged">· 1 follow-up</span>}
        <ChevronDown size={11} className="msn-selfcheck-caret" />
      </summary>
      <ul className="msn-selfcheck-list">
        {order.map((id) => {
          const it = byId.get(id);
          const skipped = !it && conditional.has(id);
          const st = it ? it.status : skipped ? "na" : "missing";
          return (
            <li key={id} className={"msn-selfcheck-item msn-sc-" + st} data-selfcheck-item={id} title={skipped ? "Conditional domain check: not reported" : undefined}>
              <span className="msn-selfcheck-mark mono">{st === "pass" ? "✓" : st === "fail" ? "✗" : st === "na" ? "–" : "?"}</span>
              <span className="msn-selfcheck-name">{labels[id] || id}</span>
              <span className="msn-selfcheck-status mono">{st === "na" ? "n.a." : st === "missing" ? "not reported" : st}</span>
              {it?.evidence && <span className="msn-selfcheck-evidence">{it.evidence}</span>}
            </li>
          );
        })}
        <li className="msn-selfcheck-note">Worker claims, verified by the reviewer.</li>
      </ul>
    </details>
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
      <PageToolbar className="msn-bb-toolbar" data-blackboard-toolbar="1">
        <PageSearch value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search shared notes…" label="Search shared notes" className="msn-bb-search" />
        <Segmented
          chips
          row
          ariaLabel="Filter by type"
          options={[["all", "All"], ...BLACKBOARD_SECTIONS].map(([key, label]) => {
            const n = key === "lockedFiles" && missionEnded ? releasedLocks.length : (counts[key] || 0);
            return { value: key, label: label + " " + n, selected: filter === key, onSelect: () => { setFilter(key); if (key === "lockedFiles" && missionEnded) setShowReleased(true); }, data: { "data-bb-filter": key } };
          })}
        />
      </PageToolbar>
      {blackboardCount(bb) === 0 && (
        <EmptyState icon={ClipboardList} title="No shared notes yet">The supervisor and workers share decisions, contracts, locked files, and findings here.</EmptyState>
      )}
      {blackboardCount(bb) > 0 && visible.length === 0 && !(filter === "lockedFiles" && missionEnded) && (
        <EmptyState icon={Search} title="No matching notes" />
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
        <Select ariaLabel="Shared notes section" value={section} onValueChange={setSection} options={BLACKBOARD_SECTIONS.map(([k, l]) => ({ value: k, label: l }))} />
        <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Add note or lock…" aria-label="Shared note" />
        <Button variant="secondary" size="md" type="submit" disabled={busy || !text.trim()} data-action="blackboard-add"><Plus size={14} strokeWidth={1.75} /> Add</Button>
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
        <div className="msn-section-title">Tokens and cost per cycle <span className="msn-section-note">(bars = this cycle · Σ = cumulative)</span></div>
        {metrics.length === 0 ? (
          <div className="msn-inline-empty">No completed cycles recorded yet.</div>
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

      {/* 2. Per worker Table */}
      <div className="msn-tel-section">
        <div className="msn-section-title">Per worker ({workers.length})</div>
        {workers.length === 0 ? (
          <div className="msn-inline-empty">No workers spawned yet.</div>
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

      {/* 3. Decision timeline */}
      <div className="msn-tel-section" data-timeline-scrubber="1">
        <div className="flex items-center justify-between gap-2 mb-1">
          <span className="msn-section-title">Decision timeline</span>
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
          <div className="msn-inline-empty">No decisions logged in Cycle {scrubCycle}.</div>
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

      {/* 4. Messages between agents Snapshot */}
      {mailbox.length > 0 && (
        <div className="msn-tel-section" data-mailbox="1">
          <div className="msn-section-title">Messages between agents ({mailbox.length})</div>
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
  const [artifacts, setArtifacts] = useState([]);
  const fileArtifactCount = (mission.workers || []).length;
  useEffect(() => {
    let cancelled = false;
    api("/api/missions/" + encodeURIComponent(mission.id) + "/artifacts")
      .then((r) => { if (!cancelled) setArtifacts(r.artifacts || []); })
      .catch(() => { if (!cancelled) setArtifacts([]); });
    return () => { cancelled = true; };
  }, [mission.id, mission.status, mission.finishedAt, fileArtifactCount]);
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
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4" data-mission-artifacts="1">
      <div className="lg:col-span-7 space-y-4 min-w-0">
        <div className="glass msn-section" data-mission-artifact-files="1">
          <div className="msn-section-title">Reports &amp; files ({artifacts.length})</div>
          <ArtifactList artifacts={artifacts} empty="No reports or files yet. Finished missions add their report here." />
        </div>
        <div className="glass msn-section">
          <div className="msn-section-title">Pull requests ({prs.length})</div>
          {prs.length === 0 ? (
            <div className="msn-inline-empty">No pull requests opened yet.</div>
          ) : prs.map((pr) => (
            <div key={pr.url} className="flex items-center justify-between gap-2 py-1 border-t border-[color:var(--border)] first:border-t-0">
              <a href={pr.url} target="_blank" rel="noopener noreferrer" className="text-xs text-[color:var(--text)] hover:text-accent inline-flex items-center gap-1.5 min-w-0">
                <GitPullRequest size={13} className="text-accent shrink-0" />
                <span className="font-medium truncate">{pr.label}</span>
                {pr.branch && <span className="mono text-[10px] text-[color:var(--text-muted)] truncate">· {pr.branch}</span>}
                <ExternalLink size={10} className="shrink-0 opacity-60" />
              </a>
              <span className="inline-flex items-center gap-2 shrink-0">
                <span className="mono text-[10px] text-[color:var(--text-muted)]">{pr.by}</span>
                <PullStateBadge info={pullStates[pr.url]} />
              </span>
            </div>
          ))}
        </div>

        <div className="glass msn-section">
          <div className="msn-section-title">Branches ({branches.length})</div>
          {branches.length === 0 ? (
            <div className="msn-inline-empty">No worker branches recorded yet.</div>
          ) : branches.map((b) => (
            <div key={b.branch} className="flex items-center justify-between gap-2 py-1 border-t border-[color:var(--border)] first:border-t-0">
              <span className="mono text-xs text-[color:var(--text)] inline-flex items-center gap-1.5 truncate">
                <GitBranch size={12} className="text-[color:var(--text-muted)] shrink-0" /> {b.branch}
              </span>
              <span className="mono text-[10px] text-[color:var(--text-muted)] shrink-0">{b.agent} · {b.status}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="lg:col-span-5 glass msn-section min-w-0">
        <div className="msn-section-title">Handoffs &amp; events ({handoffEvents.length})</div>
        {handoffEvents.length === 0 ? (
          <div className="msn-inline-empty">No agent handoffs derived yet. Handoffs appear here automatically as agents delegate and review work.</div>
        ) : (
          <div className="space-y-2">
            {handoffEvents.map((ev) => (
              <div key={ev.id} className="p-2 rounded border border-[color:var(--border)] bg-[color:var(--surface-2)] text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-[color:var(--text)] inline-flex items-center gap-1 truncate">
                    {ev.from} <ArrowRight size={11} className="text-accent shrink-0" /> {ev.to}
                  </span>
                  <span className="mono text-[10px] text-[color:var(--text-muted)] shrink-0">
                    {ev.at ? new Date(ev.at).toLocaleTimeString("en-GB", { timeZone: "Europe/Kyiv", hour12: false, hour: "2-digit", minute: "2-digit" }) : ""}
                  </span>
                </div>
                <div className="mono text-[10px] text-[color:var(--text-muted)] mt-0.5">{ev.kind}{ev.count > 1 ? " · ×" + ev.count : ""}</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function normalizeMissionGroupKey(m) {
  const raw = String(m?.title || m?.goal || m?.id || "")
    .toLowerCase()
    .replace(/\s*\(copy\)\s*$/i, "")
    .replace(/[^a-z0-9\u0400-\u04ff]+/gi, " ")
    .trim();
  return raw.slice(0, 80) || m?.id || "mission";
}

function fmtMissionTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString("en-GB", {
      timeZone: "Europe/Kyiv",
      hour12: false,
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export default function MissionsPanel({
  state,
  container,
  projects = [],
  projectFilter = "all",
  onProjectFilterChange = null,
  initialMissionId = null,
  onSelectMission = null,
  initialTab = "overview",
  onTabChange = null,
  onActiveCountChange = null,
  launchRequest = null,
  initialFollowUpId = "",
  onOpenProject = null,
}) {
  const [missions, setMissions] = useState([]);
  // Full mission for the open detail pane (the list only holds summaries).
  const [selectedDetail, setSelectedDetail] = useState(null);
  const detailSeq = useRef(0);
  const [selectedId, setSelectedId] = useState(initialMissionId || null);
  const [selectedWorker, setSelectedWorker] = useState(null);
  const [missionTopo, setMissionTopo] = useState(null);
  const [assigningNode, setAssigningNode] = useState(false);
  const [supervisorOpen, setSupervisorOpen] = useState(false);
  const [workerGroup, setWorkerGroup] = useState(null);
  const [newOpen, setNewOpen] = useState(false);
  const [cloneSource, setCloneSource] = useState(null);
  const [followUpSource, setFollowUpSource] = useState(null);
  const [missionFilter, setMissionFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [groupRuns, setGroupRuns] = useState(true);
  const [expandedGroups, setExpandedGroups] = useState({});
  const [presetTopologyId, setPresetTopologyId] = useState("");
  const [presetLaunch, setPresetLaunch] = useState(null);
  const [busy, setBusy] = useState(false);
  const [feedTab, setFeedTab] = useState(initialTab || "overview");
  const loaded = useRef(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [supervisorApiConfigured, setSupervisorApiConfigured] = useState(false);

  const reload = useCallback(async () => {
    try {
      const res = await api(MISSIONS_LIST_PATH);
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

  const loadDetail = useCallback((id) => {
    if (!id) return Promise.resolve(null);
    const seq = ++detailSeq.current;
    return api("/api/missions/" + encodeURIComponent(id))
      .then((res) => {
        if (res?.mission && seq === detailSeq.current) setSelectedDetail(res.mission);
        return res?.mission || null;
      })
      .catch(() => null);
  }, []);

  useEffect(() => {
    if (!selectedId) { setSelectedDetail(null); return undefined; }
    setSelectedDetail((prev) => (prev?.id === selectedId ? prev : null));
    loadDetail(selectedId);
    return undefined;
  }, [selectedId, loadDetail]);

  // Coalesce bursts of change events into one list reload.
  const reloadTimer = useRef(null);
  const scheduleReload = useCallback(() => {
    if (reloadTimer.current) return;
    reloadTimer.current = setTimeout(() => { reloadTimer.current = null; reload(); }, 400);
  }, [reload]);
  useEffect(() => () => { if (reloadTimer.current) clearTimeout(reloadTimer.current); }, []);

  useEffect(() => {
    if (!launchRequest?.nonce) return;
    setPresetTopologyId(launchRequest.topologyId || "");
    setPresetLaunch(launchRequest);
    setCloneSource(null);
    setFollowUpSource(null);
    setNewOpen(true);
  }, [launchRequest]);

  // Deep link from Telegram: ?view=missions&followup=<missionId> opens New Mission as a follow-up.
  const followUpHandled = useRef(null);
  if (followUpHandled.current === null) {
    followUpHandled.current = initialFollowUpId || "";
    followUpHandled.current = { id: followUpHandled.current, done: false };
  }
  useEffect(() => {
    const fid = followUpHandled.current.id;
    if (followUpHandled.current.done) return;
    if (!fid || !missions.length) return;
    const m = missions.find((x) => x.id === fid);
    if (!m) return;
    followUpHandled.current.done = true;
    openFollowUp(m);
  }, [missions]);

  useEffect(() => {
    setSelectedId(initialMissionId || null);
  }, [initialMissionId]);

  useEffect(() => {
    if (initialTab) setFeedTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    const active = missions.filter((m) => ACTIVE_STATUS.has(m.status)).length;
    onActiveCountChange?.(active);
  }, [missions, onActiveCountChange]);

  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;

  useEffect(() => onWsMessage((m) => {
    if (m.type === "mission_deleted" && m.id) {
      setMissions((prev) => prev.filter((x) => x.id !== m.id));
      if (selectedIdRef.current === m.id) setSelectedDetail(null);
    } else if (m.type === "missions_cleared") {
      scheduleReload();
    } else if (m.type === "mission" && m.mission) {
      const summary = summarizeMission(m.mission);
      setMissions((prev) => {
        const idx = prev.findIndex((x) => x.id === summary.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = summary;
          return next;
        }
        return [summary, ...prev];
      });
      if (selectedIdRef.current === m.mission.id && !m.mission.summaryView) {
        detailSeq.current++;
        setSelectedDetail(m.mission);
      }
      setInitialLoading(false);
    } else if (m.type === "sync_reset" || (m.type === "sync_replay" && m.entity === "mission") || (m.type === "sync" && m.entity === "artifact")) {
      // Missed events replayed from the sync log (or log reset): refresh once, coalesced.
      scheduleReload();
      if (selectedIdRef.current) loadDetail(selectedIdRef.current);
    } else if (m.type === "ws_open") {
      // Reconnected: the sync log catch-up replays missed events; nothing to do here.
      if (selectedIdRef.current) loadDetail(selectedIdRef.current);
    }
  }), [scheduleReload, loadDetail]);

  // No polling while the shared socket is live; slow fallback only while it is down.
  useEffect(() => {
    const t = setInterval(() => {
      if (isWsLive()) return;
      reload();
      if (selectedIdRef.current) loadDetail(selectedIdRef.current);
    }, 15000);
    return () => clearInterval(t);
  }, [reload, loadDetail]);

  const selectMission = (id) => {
    setSelectedId(id);
    setSelectedWorker(null);
    setFeedTab("overview");
    onSelectMission?.(id);
    onTabChange?.("overview");
  };

  const switchTab = (nextTab) => {
    setFeedTab(nextTab);
    onTabChange?.(nextTab);
  };

  // Clear finished only deletes finished missions that are not archived.
  const finishedMissionsCount = useMemo(
    () => missions.filter((m) => !ACTIVE_STATUS.has(m.status) && !missionIsArchived(m)).length,
    [missions],
  );
  const archivedCount = useMemo(() => missions.filter((m) => missionIsArchived(m)).length, [missions]);

  const filteredMissions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return missions.filter((m) => {
      if (missionFilter === "archived") {
        if (!missionIsArchived(m)) return false;
      } else if (!matchesHistoryFilter(m.status, missionFilter)) return false;
      if (projectFilter && projectFilter !== "all") {
        const pIds = new Set([...(m.projectIds || []), ...(m.projects || []).map((p) => p.id)]);
        if (!pIds.has(projectFilter)) return false;
      }
      if (q) {
        const hay = [
          m.title,
          m.goal,
          m.id,
          m.repoPath,
          m.prUrl,
          m.topologyName,
          ...(m.projects || []).map((p) => p.name),
        ].filter(Boolean).join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [missions, missionFilter, projectFilter, searchQuery]);

  const groupedRows = useMemo(() => {
    if (!groupRuns) {
      return filteredMissions.map((m) => ({ key: m.id, latest: m, runs: [m] }));
    }
    const map = new Map();
    for (const m of filteredMissions) {
      const key = normalizeMissionGroupKey(m);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(m);
    }
    return [...map.entries()].map(([key, runs]) => ({ key, latest: runs[0], runs }));
  }, [filteredMissions, groupRuns]);

  const removeMission = async (m) => {
    try {
      await deleteMission(m.id);
      setMissions((prev) => prev.filter((x) => x.id !== m.id));
      if (selectedId === m.id) selectMission(null);
      pushToast({ ok: true, text: "Mission deleted" });
    } catch (e) { pushToast({ ok: false, text: e.message }); }
  };

  const clearFinished = async () => {
    try {
      const res = await clearFinishedMissions();
      // The server keeps archived missions, so keep them in client state too.
      setMissions((prev) => prev.filter((x) => ACTIVE_STATUS.has(x.status) || missionIsArchived(x)));
      pushToast({ ok: true, text: "Cleared " + (res.removed || 0) + " finished missions" });
    } catch (e) { pushToast({ ok: false, text: e.message }); }
  };

  const openClone = (m) => {
    setPresetTopologyId(m.topologyId || "");
    setPresetLaunch(null);
    setCloneSource(m);
    setNewOpen(true);
    pushToast({ ok: true, text: "Cloned mission settings" });
  };

  const openFollowUp = (m) => {
    setPresetTopologyId("");
    setPresetLaunch(null);
    setCloneSource(null);
    setFollowUpSource(m);
    setNewOpen(true);
  };

  const openNewMission = () => {
    const activeProj = projectFilter && projectFilter !== "all"
      ? projects.find((p) => p.id === projectFilter)
      : null;
    setPresetTopologyId(activeProj?.defaultTopologyId || "");
    setPresetLaunch(activeProj ? {
      projectIds: [activeProj.id],
      repoPath: activeProj.repos?.[0]?.path || "",
      projectScopeId: activeProj.memoryScopeId || "",
    } : null);
    setCloneSource(null);
    setNewOpen(true);
  };

  const shown = useMemo(() => {
    if (!selectedId) return null;
    if (selectedDetail?.id === selectedId) return selectedDetail;
    return missions.find((m) => m.id === selectedId) || null;
  }, [missions, selectedDetail, selectedId]);

  useEffect(() => {
    const tid = shown?.topologyId;
    if (!tid) { setMissionTopo(null); return; }
    let alive = true;
    listTopologies().then((r) => {
      if (!alive) return;
      const found = (r?.topologies || []).find((t) => t.id === tid) || null;
      setMissionTopo(found);
    }).catch(() => {});
    return () => { alive = false; };
  }, [shown?.topologyId]);

  const handleAssignWorkerNode = async (workerId, nextNodeId) => {
    if (!shown?.id || !workerId) return;
    setAssigningNode(true);
    try {
      const res = await assignMissionWorkerNode(shown.id, workerId, nextNodeId === "__auto__" ? null : nextNodeId);
      if (res?.mission) {
        setSelectedDetail(res.mission);
        setMissions((prev) => prev.map((x) => (x.id === res.mission.id ? summarizeMission(res.mission) : x)));
      }
      pushToast({ ok: true, text: nextNodeId === "__auto__" ? "Cleared explicit node assignment" : "Assigned worker to topology node" });
    } catch (ex) {
      pushToast({ ok: false, text: ex?.message || "Failed to assign node" });
    } finally {
      setAssigningNode(false);
    }
  };

  const liveSelectedWorker = useMemo(() => {
    if (!selectedWorker || !shown) return null;
    return (shown.workers || []).find((w) => w.id === selectedWorker.id) || null;
  }, [shown, selectedWorker]);

  const doAction = async (id, action) => {
    setBusy(true);
    try {
      const res = await api("/api/missions/" + encodeURIComponent(id) + "/" + action, { method: "POST", body: "{}" });
      if (res.mission) {
        setMissions((prev) => prev.map((m) => (m.id === res.mission.id ? summarizeMission(res.mission) : m)));
        if (selectedIdRef.current === res.mission.id) setSelectedDetail(res.mission);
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
        setMissions((prev) => prev.map((m) => (m.id === res.mission.id ? summarizeMission(res.mission) : m)));
        if (selectedIdRef.current === res.mission.id) setSelectedDetail(res.mission);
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
        setMissions((prev) => prev.map((m) => (m.id === res.mission.id ? summarizeMission(res.mission) : m)));
        if (selectedIdRef.current === res.mission.id) setSelectedDetail(res.mission);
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
  const projectFilterOptions = useMemo(() => [
    { value: "all", label: "All projects" },
    ...(projects || []).map((p) => ({ value: p.id, label: p.name })),
  ], [projects]);

  return (
    <div className="msn-panel" data-missions-panel="1">
      {shown ? (
        <DetailHeader
          back={(
            <DetailBack onClick={() => selectMission(null)} data-action="back-to-missions-list">
              <ArrowLeft size={14} strokeWidth={1.75} /> All missions
            </DetailBack>
          )}
          icon={Cpu}
          title={shown.title}
          status={<>
            <MissionStatusPill status={shown.status} />
            {missionIsArchived(shown) && <Badge variant="paused">Archived</Badge>}
          </>}
          meta={<>
            <span>{shown.requireHumanApproval ? "Waits for your approval when it finishes" : "Finishes on its own"}</span>
            {" · "}
            <span>{fmtMissionTime(shown.startedAt || shown.createdAt)}</span>
            <span className="msn-meta-copy"><CopyButton value={shown.id} label="Copy mission ID" alwaysVisible /></span>
          </>}
          actions={(
            <>
              <Button variant="ghost" size="md" onClick={reload} title="Refresh missions" aria-label="Refresh missions"><RefreshCw size={14} strokeWidth={1.75} /></Button>
              <Hint content="Check whether this mission can merge without conflicts" side="top">
                <Button variant="secondary" size="md" className="msn-gate-run" disabled={busy} onClick={() => doRunGate(shown.id)} data-action="run-gate">
                  <GitMerge size={14} strokeWidth={1.75} /> Check merge
                </Button>
              </Hint>
              <Hint content="Clone mission goal & settings into New Mission" side="top">
                <Button variant="secondary" size="md" onClick={() => openClone(shown)} data-action="clone-mission">
                  <Copy size={14} strokeWidth={1.75} /> Clone
                </Button>
              </Hint>
              {!ACTIVE_STATUS.has(shown.status) && (
                <ConfirmDeleteButton
                  onConfirm={() => removeMission(shown)}
                  label=""
                  size="md"
                  confirmLabel="Delete?"
                  tooltip="Delete mission"
                  dataAction="delete-mission"
                />
              )}
              {FINISHED_UI.has(shown.status) ? (
                <Hint content="Start a follow-up mission that takes this mission's report and artifacts as inputs" side="top">
                  <Button variant="primary" size="md" onClick={() => openFollowUp(shown)} data-action="followup-mission">
                    <ArrowRight size={14} strokeWidth={1.75} /> Follow-up
                  </Button>
                </Hint>
              ) : (
                <Button variant="secondary" size="md" onClick={openNewMission} data-action="new-mission">
                  <Plus size={14} strokeWidth={1.75} /> New mission
                </Button>
              )}
            </>
          )}
        />
      ) : (
        <PageHeader
          icon={Cpu}
          title="Missions"
          subtitle="Goals a supervisor splits across workers and brings back for your approval"
          actions={(
            <>
              <Button variant="ghost" size="md" onClick={reload} title="Refresh missions" aria-label="Refresh missions"><RefreshCw size={14} strokeWidth={1.75} /></Button>
              <Button variant="primary" size="md" onClick={openNewMission} data-action="new-mission">
                <Plus size={14} strokeWidth={1.75} /> New mission
              </Button>
            </>
          )}
        />
      )}

      {initialLoading && missions.length === 0 ? (
        <Panel className="msn-empty msn-loading" data-missions-loading="1" role="status" aria-live="polite">
          <RefreshCw size={16} strokeWidth={1.75} className="msn-loading-spin text-white/45" />
          <div className="mono text-[11px] text-white/50">Loading missions…</div>
        </Panel>
      ) : !shown && loadError ? (
        <LoadError title="missions" message={loadError} onRetry={() => { setInitialLoading(true); reload(); }} />
      ) : missions.length === 0 ? (
        <EmptyState icon={Cpu} title="No missions yet" action={(
          <Button variant="primary" size="md" onClick={openNewMission} data-action="new-mission-empty">
            <Plus size={14} strokeWidth={1.75} /> New mission
          </Button>
        )}>
          A mission is a goal the Supervisor splits across parallel workers and brings back to you for approval.
        </EmptyState>
      ) : !shown ? (
        /* === MISSIONS LIST VIEW === */
        <>
          <PageToolbar className="msn-list-filters">
            <PageSearch
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search missions, goals, repos, PRs…"
              label="Search missions"
              data-missions-search="1"
            />

            {projects.length > 0 && onProjectFilterChange && (
              <div className="msn-project-filter">
                <Select
                  ariaLabel="Filter by project"
                  value={projectFilter || "all"}
                  onValueChange={onProjectFilterChange}
                  options={projectFilterOptions}
                />
              </div>
            )}

            <Segmented
              chips
              row
              ariaLabel="Filter missions"
              options={[
                { id: "all", label: "All" },
                { id: "active", label: "Active" },
                { id: "done", label: "Done" },
                { id: "failed", label: "Failed" },
                { id: "archived", label: archivedCount > 0 ? "Archived (" + archivedCount + ")" : "Archived" },
              ].map((f) => ({ value: f.id, label: f.label, selected: missionFilter === f.id, onSelect: () => setMissionFilter(f.id), data: { "data-mission-status-filter": f.id } }))}
            />

            <button
              type="button"
              onClick={() => setGroupRuns((v) => !v)}
              aria-pressed={groupRuns}
              data-action="toggle-group-runs"
              className={"page-toggle mono" + (groupRuns ? " on" : "")}
              title="Group repeated runs of the same mission goal"
            >
              <Layers size={14} strokeWidth={1.75} /> Group runs
            </button>

            {finishedMissionsCount > 0 && (
              <div className="page-toolbar-end">
                <ConfirmDeleteButton
                  onConfirm={clearFinished}
                  label={"Clear finished (" + finishedMissionsCount + ")"}
                  confirmLabel="Confirm clear?"
                  tooltip="Remove all completed, failed, and stopped missions"
                  dataAction="clear-finished-missions"
                />
              </div>
            )}
          </PageToolbar>

        <div className="msn-list-card" data-missions-list="1">
          <div className="msn-list-summary mono">
            {groupedRows.length} {groupRuns ? "mission group" + (groupedRows.length === 1 ? "" : "s") : "mission" + (groupedRows.length === 1 ? "" : "s")}
            {groupRuns && filteredMissions.length !== groupedRows.length ? " (" + filteredMissions.length + " total runs)" : ""}
            {missionFilter === "all" && archivedCount > 0 ? " · " + archivedCount + " archived" : ""}
          </div>

          {groupedRows.length === 0 ? (
            <EmptyState icon={Search} title="No matching missions" action={(
              <Button variant="secondary" size="md" onClick={() => {
                setSearchQuery("");
                setMissionFilter("all");
                if (projectFilter && projectFilter !== "all") onProjectFilterChange?.("all");
              }}>
                Clear filters
              </Button>
            )}>
              No missions match the current filters.
            </EmptyState>
          ) : (
            <div className="msn-list-rows" role="list" aria-label="Missions list">
              {groupedRows.map(({ key, latest, runs }) => {
                const isExpanded = Boolean(expandedGroups[key]);
                const workerCount = Array.isArray(latest.workers) ? latest.workers.length : 0;
                const projList = latest.projects || [];
                return (
                  <div key={key} className="glass msn-list-group" role="listitem" data-mission-list-item={latest.id} data-mission-archived={missionIsArchived(latest) ? "1" : "0"}>
                    <div
                      className="msn-list-row"
                      role="button"
                      tabIndex={0}
                      onClick={() => selectMission(latest.id)}
                      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectMission(latest.id); } }}
                    >
                      <div className="msn-list-row-main">
                        <div className="flex items-center gap-2 flex-wrap">
                          <MissionStatusPill status={latest.status} />
                          {missionIsArchived(latest) && <Badge variant="paused">Archived</Badge>}
                          <span className="msn-list-title">{latest.title}</span>
                          {runs.length > 1 && (
                            <button
                              type="button"
                              className="msn-runs-pill mono"
                              data-action="expand-mission-group"
                              onClick={(e) => {
                                e.stopPropagation();
                                setExpandedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
                              }}
                              aria-expanded={isExpanded}
                              title="Show previous runs of this mission"
                            >
                              ×{runs.length} runs {isExpanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
                            </button>
                          )}
                        </div>
                        <div className="msn-list-meta mono">
                          {projList.length > 0 ? projList.map((p) => (
                            <span key={p.id} className="proj-chip">
                              <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: p.color || "#ff5500" }} />
                              {p.name}
                            </span>
                          )) : <span className="text-white/35">Unassigned</span>}
                          <span>{latest.maxCycles ? "Cycle " + (latest.cycle || 0) + "/" + latest.maxCycles : "Cycle " + (latest.cycle || 0)}</span>
                          <span>{workerCount} {workerCount === 1 ? "worker" : "workers"}</span>
                          {latest.topologyName && <span>{latest.topologyName}</span>}
                          {latest.prUrl && (
                            <a
                              href={latest.prUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => e.stopPropagation()}
                              className="msn-pr-chip"
                            >
                              <GitPullRequest size={11} /> {prLabel(latest.prUrl)}
                            </a>
                          )}
                          <span className="text-white/40">{fmtMissionTime(latest.startedAt || latest.createdAt)}</span>
                        </div>
                        {FINISHED_UI.has(latest.status) && latest.resultExcerpt && (
                          <div className="msn-list-result" data-mission-result-excerpt="1" title={latest.resultExcerpt}>
                            <Flag size={11} className="shrink-0" /> <span className="truncate">{latest.resultExcerpt}</span>
                          </div>
                        )}
                      </div>
                      <div className="msn-list-actions" onClick={(e) => e.stopPropagation()}>
                        <Button variant="ghost" size="sm" onClick={() => openClone(latest)} title="Clone mission" aria-label="Clone mission">
                          <Copy size={13} />
                        </Button>
                        {!ACTIVE_STATUS.has(latest.status) && (
                          <ConfirmDeleteButton
                            onConfirm={() => removeMission(latest)}
                            label=""
                            confirmLabel="Del?"
                            tooltip="Delete mission"
                          />
                        )}
                      </div>
                    </div>

                    {isExpanded && runs.length > 1 && (
                      <div className="msn-list-subruns">
                        {runs.slice(1).map((r) => (
                          <button
                            key={r.id}
                            type="button"
                            className="msn-subrun-row mono"
                            onClick={() => selectMission(r.id)}
                            data-mission-archived={missionIsArchived(r) ? "1" : "0"}
                          >
                            <MissionStatusPill status={r.status} />
                            {missionIsArchived(r) && <Badge variant="paused">Archived</Badge>}
                            <span className="truncate text-[color:var(--text)]">{r.title || latest.title}</span>
                            <span>{r.maxCycles ? "Cycle " + (r.cycle || 0) + "/" + r.maxCycles : "Cycle " + (r.cycle || 0)}</span>
                            <span>{(r.workers || []).length} {(r.workers || []).length === 1 ? "worker" : "workers"}</span>
                            {r.prUrl && <span className="text-accent">{prLabel(r.prUrl)}</span>}
                            <span className="ml-auto text-white/45">{fmtMissionTime(r.startedAt || r.createdAt)}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
        </>
      ) : (
        /* === MISSION DETAIL VIEW === */
        <div className="msn-workspace">
          <div className="msn-detail-card" data-mission-detail="1" data-mission-archived={missionIsArchived(shown) ? "1" : "0"}>
            <PageSubnav
              label="Mission detail"
              value={feedTab}
              onChange={switchTab}
              items={[
                { id: "overview", label: "Overview", icon: LayoutDashboard },
                { id: "artifacts", label: "Artifacts", icon: GitPullRequest, count: ((shown.prUrl ? 1 : 0) + (shown.workers || []).filter((w) => w.branch).length) },
                { id: "feed", label: "Activity", icon: Activity, count: (shown.decisions || []).length, countData: { "data-feed-count": "1" } },
                { id: "blackboard", label: "Shared notes", icon: ClipboardList, count: blackboardCount(shown.blackboard), countData: { "data-blackboard-count": "1" } },
                { id: "telemetry", label: "Usage", icon: BarChart3 },
              ].map((t) => ({ ...t, tabProps: { id: "msn-tab-" + t.id, "aria-controls": "msn-tabpanel", "data-feed-tab": t.id } }))}
            />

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

            {/* Single Context Row (Projects, Repo, Topology, Memory — no duplicate badges above!) */}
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
                )) : <span className="msn-context-empty mono">Unassigned</span>}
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
              <div className="msn-context-end">
                <IntegrationGatePill gate={shown.integrationGate} />
                <PolicyPill policy={shown.autonomyPolicy} />
              </div>
            </div>

            <div className="msn-detail-body" role="tabpanel" id="msn-tabpanel" aria-labelledby={"msn-tab-" + feedTab} data-mission-tab={feedTab}>
              {feedTab === "overview" ? (
                <div className="msn-overview">
                  <MissionLineage mission={shown} onOpenMission={selectMission} />
                  <MissionResultPanel mission={shown} onSelectWorker={(w) => setSelectedWorker(w)} onFollowUp={openFollowUp} />
                  <MissionTopologyMap
                    key={shown.id}
                    mission={shown}
                    state={state}
                    onSelectWorker={(w) => setSelectedWorker(w)}
                    onSelectSupervisor={() => setSupervisorOpen(true)}
                    onSelectGroup={(g) => setWorkerGroup(g)}
                    onOpenBlackboard={() => switchTab("blackboard")}
                  />
                  <HubSpokeGraph
                    mission={shown}
                    selectedWorkerId={liveSelectedWorker?.id || null}
                    onSelectWorker={(w) => setSelectedWorker(w)}
                    onNudge={doNudge}
                    onAction={doAction}
                    busy={busy}
                  />
                </div>
              ) : feedTab === "artifacts" ? (
                <MissionArtifactsPanel mission={shown} state={state} />
              ) : feedTab === "blackboard" ? (
                <BlackboardPanel mission={shown} onUpdated={(m) => { setMissions((prev) => prev.map((x) => (x.id === m.id ? summarizeMission(m) : x))); if (selectedIdRef.current === m.id) setSelectedDetail(m); }} />
              ) : feedTab === "telemetry" ? (
                <TelemetryPanel mission={shown} />
              ) : (
                <div className="msn-feed scroll-thin">
                  {(shown.decisions || []).length === 0 ? (
                    <EmptyState icon={Activity} title="No activity yet">
                      {FINISHED_UI.has(shown.status) ? "No supervisor activity was recorded for this mission." : "Waiting for first supervisor cycle…"}
                    </EmptyState>
                  ) : [...(shown.decisions || [])].reverse().map((d, i) => (
                    <div key={i} className="msn-feed-item">
                      <div className="flex items-center justify-between gap-2 mono text-[10px] text-white/50">
                        <span className="text-accent font-semibold">Cycle {d.cycle} · {d.action}</span>
                        <span>{d.at ? new Date(d.at).toLocaleTimeString("en-GB", { hour12: false }) : ""}</span>
                      </div>
                      <div className="text-[12px] mt-0.5">{cleanFeedText(d.summary || d.action)}</div>
                      {d.reason && <div className="mono text-[10px] text-white/45 mt-0.5">{d.reason}</div>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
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
            {missionTopo && (
              <label className="pb-field" data-worker-node-picker="1">
                <span>Topology node (branch memory & handbook)</span>
                <Select
                  ariaLabel="Worker topology node"
                  disabled={assigningNode}
                  value={liveSelectedWorker.topologyNodeId || "__auto__"}
                  onValueChange={(v) => handleAssignWorkerNode(liveSelectedWorker.id, v)}
                  options={[
                    { value: "__auto__", label: "Auto (match by agent/role)" },
                    ...(missionTopo.nodes || [])
                      .filter((n) => n.kind === "agent")
                      .map((n) => {
                        const parents = parentsOf(missionTopo, n.id).map((id) => missionTopo.nodes.find((x) => x.id === id)?.label).filter(Boolean);
                        return { value: n.id, label: (parents.length ? parents.join(", ") + " → " : "") + n.label + " (" + (n.role || "worker") + ")" };
                      }),
                  ]}
                />
              </label>
            )}
            {liveSelectedWorker.error && (
              <div className="p-2.5 rounded-md bg-red-500/10 border border-red-500/30 mono text-[11px] text-red-300">
                {liveSelectedWorker.error}
              </div>
            )}
            <LiveRunPanel key={liveSelectedWorker.id} defaultOpen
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

      {supervisorOpen && shown && (
        <SupervisorDrawer mission={shown} container={container} onClose={() => setSupervisorOpen(false)} onSelectWorker={(w) => setSelectedWorker(w)} />
      )}

      {workerGroup && shown && (
        <WorkerGroupDrawer group={workerGroup} container={container} onClose={() => setWorkerGroup(null)} onSelectWorker={(w) => setSelectedWorker(w)} />
      )}

      {newOpen && (
        <NewMissionModal
          agents={agents}
          initialTopologyId={presetTopologyId}
          initialProjectIds={followUpSource?.projectIds?.length ? followUpSource.projectIds : (presetLaunch?.projectIds || (projectFilter && projectFilter !== "all" ? [projectFilter] : []))}
          initialRepoPath={followUpSource?.repoPath || presetLaunch?.repoPath || ""}
          initialProjectScopeId={presetLaunch?.projectScopeId || ""}
          initialMission={cloneSource}
          followUpParent={followUpSource}
          initialBaseRef={followUpSource?.baseRef || ""}
          supervisorApiConfigured={supervisorApiConfigured}
          onClose={() => { setNewOpen(false); setCloneSource(null); setPresetLaunch(null); setFollowUpSource(null); }}
          onCreated={(m) => {
            setMissions((prev) => [summarizeMission(m), ...prev.filter((x) => x.id !== m.id)]);
            selectMission(m.id);
          }}
        />
      )}
    </div>
  );
}

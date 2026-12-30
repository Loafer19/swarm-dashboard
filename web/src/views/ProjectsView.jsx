import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity, ArrowRight, CheckCircle2, Database, ExternalLink, Folder, FolderGit2,
  GitBranch, GitPullRequest, Globe, LayoutGrid, Plus, RefreshCw, Server, Settings,
  Pencil, Sparkles, Trash2, Workflow, X, XCircle, AlertCircle,
} from "lucide-react";
import {
  api, createProject, deleteProject, getProjectHealth, listProjects, listWorkers, mergeProject, missionIsArchived, MISSIONS_LIST_PATH, updateProject,
} from "../api.js";
import { ago, fmtCost, fmtNum, timeKyiv } from "../App.jsx";
import { pushToast } from "../toast.js";
import { Badge, Button, ConfirmDeleteButton, CopyButton, Input, Modal, Select, Textarea } from "../ui/index.js";
import WorkGrid from "../features/WorkGrid.jsx";
import { LoadError } from "../ui/LoadError.jsx";
import { ArtifactList } from "../ui/ArtifactList.jsx";
import { onWsMessage } from "../wsBus.js";
import { usePullStates, PullStateBadge } from "../ui/PullState.jsx";
import MemoryManager from "../features/MemoryManager.jsx";

const COLORS = ["#ff5500", "#38bdf8", "#a78bfa", "#3ddc97", "#f5c542", "#f472b6"];

function ProjectArtifactFiles({ missions, onOpenMission }) {
  const [items, setItems] = useState([]);
  const key = missions.map((m) => m.id + ":" + m.status + ":" + (m.finishedAt || "")).join("|");
  useEffect(() => {
    let cancelled = false;
    Promise.all(missions.map((m) => api("/api/missions/" + encodeURIComponent(m.id) + "/artifacts").then((r) => r.artifacts || []).catch(() => [])))
      .then((lists) => { if (!cancelled) setItems(lists.flat().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))); });
    return () => { cancelled = true; };
  }, [key]);
  return (
    <section className="glass p-4 space-y-2.5" data-project-artifact-files="1">
      <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45">Reports &amp; Files ({items.length})</div>
      <ArtifactList artifacts={items} onOpenMission={onOpenMission} showMission empty="No mission reports or uploaded files yet." />
    </section>
  );
}

function initials(name) {
  const parts = String(name || "P").trim().split(/[\s_-]+/).filter(Boolean);
  if (!parts.length) return "P";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function prLabel(url) {
  const m = String(url || "").match(/\/pull\/(\d+)/);
  return m ? "PR #" + m[1] : "PR";
}

function groupBranchesByMission(branches) {
  const map = new Map();
  for (const b of branches) {
    const g = map.get(b.missionId) || { missionId: b.missionId, missionTitle: b.missionTitle || b.missionId, items: [] };
    g.items.push(b);
    map.set(b.missionId, g);
  }
  return [...map.values()];
}

function collectArtifacts(projectMissions) {
  const prs = [];
  const seenPr = new Set();
  const branches = [];
  const seenBr = new Set();
  for (const m of projectMissions) {
    if (m.prUrl && !seenPr.has(m.prUrl)) {
      seenPr.add(m.prUrl);
      prs.push({ url: m.prUrl, label: prLabel(m.prUrl), missionId: m.id, missionTitle: m.title, status: m.status, at: m.finishedAt || m.startedAt || m.createdAt });
    }
    for (const w of m.workers || []) {
      if (w.prUrl && !seenPr.has(w.prUrl)) {
        seenPr.add(w.prUrl);
        prs.push({ url: w.prUrl, label: prLabel(w.prUrl), missionId: m.id, missionTitle: m.title, status: w.status, at: w.finishedAt || w.startedAt });
      }
      if (w.branch && !seenBr.has(w.branch)) {
        seenBr.add(w.branch);
        branches.push({ branch: w.branch, missionId: m.id, missionTitle: m.title, agentName: w.agentName || w.role, status: w.status });
      }
    }
  }
  return { prs, branches };
}

function missionStatusTone(st) {
  if (st === "running") return "running";
  if (st === "completed" || st === "done") return "idle";
  if (st === "waiting_human") return "stuck";
  if (st === "failed") return "error";
  return "paused";
}

function HealthPill({ check }) {
  if (!check || check.status === "unknown") {
    return <Badge variant="paused"><AlertCircle size={10} strokeWidth={1.75} /> unknown</Badge>;
  }
  if (check.status === "ok") {
    return (
      <Badge variant="idle">
        <CheckCircle2 size={10} strokeWidth={1.75} /> LIVE{check.latencyMs != null ? " · " + check.latencyMs + "ms" : ""}
      </Badge>
    );
  }
  return (
    <Badge variant="error">
      <XCircle size={10} strokeWidth={1.75} /> DOWN{check.error ? " · " + check.error : ""}
    </Badge>
  );
}

function NewProjectModal({ scopes, topologies, onClose, onCreated }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [repoSlug, setRepoSlug] = useState("");
  const [memoryScopeId, setMemoryScopeId] = useState("");
  const [defaultTopologyId, setDefaultTopologyId] = useState(topologies[0]?.id || "");
  const [color, setColor] = useState(COLORS[0]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const projectScopes = scopes.filter((s) => s.scopeType === "project");

  const submit = async (e) => {
    e.preventDefault();
    if (!name.trim()) { setErr("Project name is required"); return; }
    setBusy(true);
    setErr("");
    try {
      const repos = (repoPath.trim() || repoSlug.trim())
        ? [{ path: repoPath.trim(), slug: repoSlug.trim(), baseBranch: "origin/main", isDefault: true }]
        : [];
      const res = await createProject({
        name: name.trim(),
        description: description.trim(),
        repos,
        memoryScopeId: memoryScopeId || null,
        defaultTopologyId: defaultTopologyId || null,
        color,
      });
      pushToast({ ok: true, text: "Project created" });
      onCreated?.(res.project);
      onClose();
    } catch (ex) {
      setErr(ex.message || "Failed to create project");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open onOpenChange={(o) => { if (!o) onClose(); }} label="New Project" className="pb-launch msn-launch-modal">
      <form onSubmit={submit} className="msn-modal-form" data-new-project-form="1">
        <div className="msn-modal-head">
          <div className="min-w-0">
            <div className="mono text-[10px] tracking-[0.2em] text-accent">NEW PROJECT</div>
            <div className="text-[15px] font-semibold">Group repositories, memory, environments, and missions</div>
          </div>
          <button type="button" className="close-x" onClick={onClose} aria-label="Close"><X size={16} strokeWidth={1.75} /></button>
        </div>
        <div className="msn-modal-body scroll-thin">
          <label className="pb-field">
            <span>Name</span>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Cargofy Multimodal" autoFocus required />
          </label>
          <label className="pb-field">
            <span>Description</span>
            <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} placeholder="Short summary of what this project owns" />
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <label className="pb-field">
              <span>Primary repo path</span>
              <Input value={repoPath} onChange={(e) => setRepoPath(e.target.value)} placeholder="/data/repos/my-repo" className="mono" />
            </label>
            <label className="pb-field">
              <span>GitHub slug (optional)</span>
              <Input value={repoSlug} onChange={(e) => setRepoSlug(e.target.value)} placeholder="owner/repo" className="mono" />
            </label>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <label className="pb-field">
              <span>Project memory scope</span>
              <Select
                ariaLabel="Memory scope"
                value={memoryScopeId || "__none__"}
                onValueChange={(v) => setMemoryScopeId(v === "__none__" ? "" : v)}
                options={[{ value: "__none__", label: "None" }, ...projectScopes.map((s) => ({ value: s.id, label: s.name }))]}
              />
            </label>
            <label className="pb-field">
              <span>Default topology</span>
              <Select
                ariaLabel="Default topology"
                value={defaultTopologyId || "__none__"}
                onValueChange={(v) => setDefaultTopologyId(v === "__none__" ? "" : v)}
                options={[{ value: "__none__", label: "None" }, ...topologies.map((t) => ({ value: t.id, label: t.name }))]}
              />
            </label>
          </div>
          <div className="pb-field">
            <span>Accent color</span>
            <div className="flex items-center gap-2 pt-0.5">
              {COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setColor(c)}
                  aria-label={"Color " + c}
                  className={"w-6 h-6 rounded-full border-2 transition " + (color === c ? "border-white scale-110" : "border-transparent opacity-70 hover:opacity-100")}
                  style={{ background: c }}
                />
              ))}
            </div>
          </div>
          {err && <div className="mono text-[11px] text-red-400">{err}</div>}
        </div>
        <div className="msn-modal-foot">
          <Button type="button" variant="ghost" size="md" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="submit" variant="primary" size="md" disabled={busy || !name.trim()}>{busy ? "Creating…" : "Create project"}</Button>
        </div>
      </form>
    </Modal>
  );
}

function ProjectReposTab({ project, workers = [], onSaved }) {
  const repos = project.repos || [];
  const [adding, setAdding] = useState(false);
  const [editIdx, setEditIdx] = useState(null);
  const [draft, setDraft] = useState({ path: "", slug: "", baseBranch: "origin/main", isDefault: false });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    setAdding(false);
    setEditIdx(null);
    setErr("");
  }, [project.id]);

  const persistRepos = async (nextRepos, msg) => {
    setBusy(true);
    setErr("");
    try {
      const res = await updateProject(project.id, { repos: nextRepos });
      pushToast({ ok: true, text: msg });
      onSaved?.(res.project);
      return true;
    } catch (ex) {
      setErr(ex.message || "Failed to update repositories");
      pushToast({ ok: false, text: ex.message });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const startAdd = () => {
    setEditIdx(null);
    setDraft({ path: "", slug: "", baseBranch: "origin/main", isDefault: repos.length === 0 });
    setAdding(true);
    setErr("");
  };

  const startEdit = (idx) => {
    const r = repos[idx];
    setAdding(false);
    setEditIdx(idx);
    setDraft({ path: r.path || "", slug: r.slug || "", baseBranch: r.baseBranch || "origin/main", isDefault: Boolean(r.isDefault) });
    setErr("");
  };

  const submitForm = async (e) => {
    e.preventDefault();
    if (!draft.path.trim() && !draft.slug.trim()) {
      setErr("Provide a repository path or GitHub slug.");
      return;
    }
    const clean = {
      path: draft.path.trim(),
      slug: draft.slug.trim(),
      baseBranch: draft.baseBranch.trim() || "origin/main",
      isDefault: Boolean(draft.isDefault),
    };
    let next;
    if (editIdx != null) {
      next = repos.map((r, i) => (i === editIdx ? clean : (clean.isDefault ? { ...r, isDefault: false } : r)));
    } else {
      next = clean.isDefault
        ? [...repos.map((r) => ({ ...r, isDefault: false })), clean]
        : [...repos, clean];
    }
    const ok = await persistRepos(next, editIdx != null ? "Repository updated" : "Repository linked");
    if (ok) {
      setAdding(false);
      setEditIdx(null);
    }
  };

  const setDefaultRepo = (idx) => {
    const next = repos.map((r, i) => ({ ...r, isDefault: i === idx }));
    persistRepos(next, "Default repository updated");
  };

  const removeRepo = (idx) => {
    const next = repos.filter((_, i) => i !== idx);
    if (next.length > 0 && !next.some((r) => r.isDefault)) next[0] = { ...next[0], isDefault: true };
    persistRepos(next, "Repository removed");
  };

  return (
    <div className="space-y-3" data-project-repos-tab="1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45">
          Linked Repositories ({repos.length})
        </div>
        <Button variant="primary" size="sm" onClick={startAdd} disabled={busy} data-action="add-repo">
          <Plus size={12} /> Add repository
        </Button>
      </div>

      {(adding || editIdx != null) && (
        <form onSubmit={submitForm} className="glass p-4 space-y-3 border-accent/30" data-repo-form="1">
          <div className="mono text-[10px] uppercase tracking-[0.22em] text-accent">
            {editIdx != null ? "Edit repository" : "Link repository"}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
            <label className="pb-field sm:col-span-5">
              <span>Checkout path</span>
              <Input value={draft.path} onChange={(e) => setDraft((d) => ({ ...d, path: e.target.value }))} placeholder="/data/repos/my-repo" className="mono" autoFocus />
            </label>
            <label className="pb-field sm:col-span-4">
              <span>GitHub slug (optional)</span>
              <Input value={draft.slug} onChange={(e) => setDraft((d) => ({ ...d, slug: e.target.value }))} placeholder="owner/repo" className="mono" />
            </label>
            <label className="pb-field sm:col-span-3">
              <span>Base branch</span>
              <Input value={draft.baseBranch} onChange={(e) => setDraft((d) => ({ ...d, baseBranch: e.target.value }))} placeholder="origin/main" className="mono" />
            </label>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex items-center gap-2 text-xs text-white/75 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.isDefault}
                onChange={(e) => setDraft((d) => ({ ...d, isDefault: e.target.checked }))}
              />
              Default repository for new missions
            </label>
            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => { setAdding(false); setEditIdx(null); setErr(""); }} disabled={busy}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" disabled={busy}>{busy ? "Saving…" : (editIdx != null ? "Save repository" : "Link repository")}</Button>
            </div>
          </div>
          {err && <div className="mono text-[11px] text-red-400">{err}</div>}
        </form>
      )}

      {repos.length === 0 && !adding ? (
        <div className="glass p-6 text-center text-xs text-white/45 space-y-2">
          <div>No repositories linked yet.</div>
          <Button variant="primary" size="sm" onClick={startAdd}>Link a repository</Button>
        </div>
      ) : (
        repos.map((r, i) => {
          const base = (r.path || "").replace(/\/+$/, "").split("/").pop()?.toLowerCase();
          const matchingMachines = workers.filter((n) => (n.repos || []).some((nr) => {
            const p = typeof nr === "string" ? nr : (nr.path || "");
            return p === r.path || (base && p.toLowerCase().endsWith("/" + base));
          }));
          return (
            <div key={i} className="glass p-4 flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2">
                  <FolderGit2 size={15} className="text-accent shrink-0" />
                  <span className="text-sm font-semibold text-[var(--text)]">{r.slug || r.path}</span>
                  {r.isDefault && <Badge variant="running">default</Badge>}
                </div>
                <div className="mono text-xs text-white/55 flex items-center gap-1.5">
                  <span>{r.path || "—"}</span>
                  {r.path && <CopyButton text={r.path} label="Copy repo path" />}
                </div>
                <div className="mono text-[10px] text-white/40">Base branch: {r.baseBranch || "origin/main"}</div>
              </div>
              <div className="flex flex-col items-end gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {matchingMachines.length > 0 ? matchingMachines.map((n) => (
                    <span key={n.id} className="proj-chip mono"><Server size={11} /> {n.name || n.id}</span>
                  )) : <span className="mono text-[10px] text-white/35">No machine checkout detected</span>}
                </div>
                <div className="flex items-center gap-1">
                  {!r.isDefault && (
                    <Button variant="ghost" size="sm" onClick={() => setDefaultRepo(i)} disabled={busy}>Set default</Button>
                  )}
                  <Button variant="ghost" size="sm" onClick={() => startEdit(i)} disabled={busy} aria-label="Edit repository">
                    <Pencil size={12} /> Edit
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => removeRepo(i)} disabled={busy} aria-label="Remove repository">
                    <Trash2 size={12} />
                  </Button>
                </div>
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}

function ProjectSettingsTab({ project, allProjects = [], missionCount = 0, scopes, topologies, onSaved, onDeleted, onMerged }) {
  const [name, setName] = useState(project.name || "");
  const [description, setDescription] = useState(project.description || "");
  const [color, setColor] = useState(project.color || COLORS[0]);
  const [memoryScopeId, setMemoryScopeId] = useState(project.memoryScopeId || "");
  const [defaultTopologyId, setDefaultTopologyId] = useState(project.defaultTopologyId || "");
  const [ciGate, setCiGate] = useState(project.ciGate || "warn");
  const [selfCheck, setSelfCheck] = useState(project.selfCheck !== false);
  const [envs, setEnvs] = useState(() => (project.environments || []).map((e) => ({ ...e })));
  const [agentEnvRows, setAgentEnvRows] = useState(() => Object.entries(project.agentEnv || {}).map(([key, value]) => ({ key, value: String(value ?? "") })));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [delErr, setDelErr] = useState("");
  const otherProjects = useMemo(() => (allProjects || []).filter((p) => p.id !== project.id), [allProjects, project.id]);
  const [mergeTargetId, setMergeTargetId] = useState(() => (allProjects || []).find((p) => p.id !== project.id)?.id || "");
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeConfirm, setMergeConfirm] = useState(false);
  const [mergeErr, setMergeErr] = useState("");

  useEffect(() => {
    setName(project.name || "");
    setDescription(project.description || "");
    setColor(project.color || COLORS[0]);
    setMemoryScopeId(project.memoryScopeId || "");
    setDefaultTopologyId(project.defaultTopologyId || "");
    setCiGate(project.ciGate || "warn");
    setSelfCheck(project.selfCheck !== false);
    setEnvs((project.environments || []).map((e) => ({ ...e })));
    setAgentEnvRows(Object.entries(project.agentEnv || {}).map(([key, value]) => ({ key, value: String(value ?? "") })));
    setErr("");
    setDelErr("");
    setMergeConfirm(false);
    setMergeErr("");
    setMergeTargetId((allProjects || []).find((p) => p.id !== project.id)?.id || "");
  }, [project, allProjects]);

  const projectScopes = scopes.filter((s) => s.scopeType === "project");

  const addEnv = () => setEnvs((xs) => [...xs, { id: "", name: "", url: "", healthzUrl: "", provider: "Dokploy", externalId: "", externalUrl: "" }]);
  const patchEnv = (idx, patch) => setEnvs((xs) => xs.map((e, i) => (i === idx ? { ...e, ...patch } : e)));
  const removeEnv = (idx) => setEnvs((xs) => xs.filter((_, i) => i !== idx));
  const addAgentEnv = () => setAgentEnvRows((xs) => [...xs, { key: "", value: "" }]);
  const patchAgentEnv = (idx, patch) => setAgentEnvRows((xs) => xs.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  const removeAgentEnv = (idx) => setAgentEnvRows((xs) => xs.filter((_, i) => i !== idx));

  const save = async () => {
    setBusy(true);
    setErr("");
    try {
      const res = await updateProject(project.id, {
        name: name.trim(),
        description: description.trim(),
        color,
        memoryScopeId: memoryScopeId || null,
        defaultTopologyId: defaultTopologyId || null,
        ciGate,
        selfCheck,
        environments: envs,
        agentEnv: Object.fromEntries(agentEnvRows.map((r) => [String(r.key || "").trim(), String(r.value ?? "")]).filter(([k]) => k)),
      });
      pushToast({ ok: true, text: "Project settings saved" });
      onSaved?.(res.project);
    } catch (ex) {
      setErr(ex.message || "Failed to save project");
      pushToast({ ok: false, text: ex.message });
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    setDelErr("");
    try {
      await deleteProject(project.id);
      pushToast({ ok: true, text: "Project deleted" });
      onDeleted?.(project.id);
    } catch (ex) {
      setDelErr(ex.message || "Cannot delete project");
      pushToast({ ok: false, text: ex.message });
    }
  };

  return (
    <div className="space-y-4 max-w-4xl">
      <section className="glass p-4 space-y-3">
        <div className="mono text-[10px] uppercase tracking-[0.22em] text-accent">General</div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block text-xs text-white/60">Name
            <Input value={name} onChange={(e) => setName(e.target.value)} className="mt-1" />
          </label>
          <div>
            <div className="text-xs text-white/60 mb-1.5">Accent color</div>
            <div className="flex items-center gap-2 pt-1">
              {COLORS.map((c) => (
                <button key={c} type="button" onClick={() => setColor(c)} className={"w-6 h-6 rounded-full border-2 " + (color === c ? "border-white scale-110" : "border-transparent opacity-70")} style={{ background: c }} />
              ))}
            </div>
          </div>
        </div>
        <label className="block text-xs text-white/60">Description
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} className="mt-1" />
        </label>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block text-xs text-white/60">Linked memory scope
            <div className="mt-1">
              <Select
                ariaLabel="Linked memory scope"
                value={memoryScopeId || "__none__"}
                onValueChange={(v) => setMemoryScopeId(v === "__none__" ? "" : v)}
                options={[{ value: "__none__", label: "None" }, ...projectScopes.map((s) => ({ value: s.id, label: s.name }))]}
              />
            </div>
          </label>
          <label className="block text-xs text-white/60">Default topology
            <div className="mt-1">
              <Select
                ariaLabel="Default topology"
                value={defaultTopologyId || "__none__"}
                onValueChange={(v) => setDefaultTopologyId(v === "__none__" ? "" : v)}
                options={[{ value: "__none__", label: "None" }, ...topologies.map((t) => ({ value: t.id, label: t.name }))]}
              />
            </div>
          </label>
        </div>
      </section>

      <section className="glass p-4 space-y-3" data-project-ci-gate="1">
        <div>
          <div className="mono text-[10px] uppercase tracking-[0.22em] text-accent">CI gate before approval</div>
          <p className="text-[11px] text-white/45 mt-0.5">When a mission waits for approval with a linked PR, show its GitHub checks. Warn asks for a second click; Block refuses approval while checks are failing or pending.</p>
        </div>
        <div className="glass p-0.5 inline-flex" role="group" aria-label="CI gate mode">
          {[["off", "Off"], ["warn", "Warn"], ["block", "Block"]].map(([id, label]) => (
            <button key={id} type="button" onClick={() => setCiGate(id)} aria-pressed={ciGate === id} data-ci-gate-option={id} className={"h-7 px-3 rounded mono text-[11px] " + (ciGate === id ? "bg-accent text-black font-bold" : "text-white/60 hover:text-white")}>{label}</button>
          ))}
        </div>
        <div className="mono text-[10px] text-white/40">Saved with “Save changes”. Default: Warn.</div>
      </section>

      <section className="glass p-4 space-y-3" data-project-self-check="1">
        <div>
          <div className="mono text-[10px] uppercase tracking-[0.22em] text-accent">Worker self-check before review</div>
          <p className="text-[11px] text-white/45 mt-0.5">Coding workers check their diff against the reviewer's checklist, fix what fails, and report a SELF-CHECK block. If it is missing or has failures, the worker gets one follow-up, then the work goes to review. The reviewer sees the block as claims to verify.</p>
        </div>
        <div className="glass p-0.5 inline-flex" role="group" aria-label="Worker self-check">
          {[[true, "On"], [false, "Off"]].map(([id, label]) => (
            <button key={label} type="button" onClick={() => setSelfCheck(id)} aria-pressed={selfCheck === id} data-self-check-option={label.toLowerCase()} className={"h-7 px-3 rounded mono text-[11px] " + (selfCheck === id ? "bg-accent text-black font-bold" : "text-white/60 hover:text-white")}>{label}</button>
          ))}
        </div>
        <div className="mono text-[10px] text-white/40">Saved with “Save changes”. Default: On.</div>
      </section>


      <section className="glass p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="mono text-[10px] uppercase tracking-[0.22em] text-accent">Environments</div>
            <p className="text-[11px] text-white/45 mt-0.5">Live endpoints checked server-side (60s cache, no secrets stored).</p>
          </div>
          <Button variant="ghost" size="sm" onClick={addEnv}><Plus size={12} /> Add environment</Button>
        </div>
        {envs.length === 0 && <div className="text-xs text-white/40">No environments configured yet.</div>}
        <div className="space-y-2.5">
          {envs.map((env, idx) => (
            <div key={idx} className="p-2.5 rounded border border-white/10 bg-white/[0.02] space-y-2">
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                <Input value={env.name} onChange={(e) => patchEnv(idx, { name: e.target.value })} placeholder="Production" className="sm:col-span-3" />
                <Input value={env.provider} onChange={(e) => patchEnv(idx, { provider: e.target.value })} placeholder="Dokploy / Vercel" className="sm:col-span-3" />
                <Input value={env.url} onChange={(e) => patchEnv(idx, { url: e.target.value })} placeholder="https://app.example.com" className="sm:col-span-5 mono" />
                <div className="sm:col-span-1 flex justify-end">
                  <Button variant="ghost" size="sm" onClick={() => removeEnv(idx)} aria-label="Remove environment"><Trash2 size={12} /></Button>
                </div>
              </div>
              <Input value={env.healthzUrl} onChange={(e) => patchEnv(idx, { healthzUrl: e.target.value })} placeholder="https://app.example.com/api/health" className="mono" />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <Input value={env.externalId} onChange={(e) => patchEnv(idx, { externalId: e.target.value })} placeholder="External app ID (optional)" className="mono" />
                <Input value={env.externalUrl} onChange={(e) => patchEnv(idx, { externalUrl: e.target.value })} placeholder="Provider dashboard URL (optional)" className="mono" />
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="glass p-4 space-y-3" data-project-agent-env="1">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="mono text-[10px] uppercase tracking-[0.22em] text-accent">Agent Environment (non-secret)</div>
            <p className="text-[11px] text-white/45 mt-0.5">
              Explicit key/value variables forwarded to agent CLIs for this project. Hub secrets are always blocked; for extra hub vars use <span className="mono">SWARM_AGENT_ENV_ALLOW</span>.
            </p>
          </div>
          <Button variant="ghost" size="sm" onClick={addAgentEnv} data-action="add-agent-env"><Plus size={12} /> Add variable</Button>
        </div>
        {agentEnvRows.length === 0 && <div className="text-xs text-white/40">No project-specific agent variables configured.</div>}
        <div className="space-y-2">
          {agentEnvRows.map((row, idx) => (
            <div key={idx} className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
              <Input value={row.key} onChange={(e) => patchAgentEnv(idx, { key: e.target.value })} placeholder="VAR_NAME" className="sm:col-span-4 mono" />
              <Input value={row.value} onChange={(e) => patchAgentEnv(idx, { value: e.target.value })} placeholder="value (non-secret)" className="sm:col-span-7 mono" />
              <div className="sm:col-span-1 flex justify-end">
                <Button variant="ghost" size="sm" onClick={() => removeAgentEnv(idx)} aria-label="Remove variable"><Trash2 size={12} /></Button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {otherProjects.length > 0 && (
        <section className="glass p-4 space-y-3 border-amber-400/20" data-project-merge="1">
          <div>
            <div className="mono text-[10px] uppercase tracking-[0.22em] text-amber-300">Merge into another project</div>
            <p className="text-[11px] text-white/55 mt-0.5">
              Move all repositories ({(project.repos || []).length}), environments ({(project.environments || []).length}), missions ({missionCount}), and memory scope from <strong>{project.name}</strong> into the target project, then remove <strong>{project.name}</strong>.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-[200px] flex-1 max-w-xs">
              <Select
                ariaLabel="Target project for merge"
                value={mergeTargetId}
                onValueChange={(v) => { setMergeTargetId(v); setMergeConfirm(false); setMergeErr(""); }}
                options={otherProjects.map((p) => ({ value: p.id, label: p.name }))}
              />
            </div>
            {!mergeConfirm ? (
              <Button
                variant="secondary"
                size="md"
                disabled={!mergeTargetId || mergeBusy}
                onClick={() => setMergeConfirm(true)}
                data-action="merge-project-arm"
              >
                Merge into selected…
              </Button>
            ) : (
              <div className="flex items-center gap-1.5">
                <Button
                  variant="primary"
                  size="md"
                  disabled={!mergeTargetId || mergeBusy}
                  data-action="merge-project-confirm"
                  onClick={async () => {
                    setMergeBusy(true);
                    setMergeErr("");
                    try {
                      const res = await mergeProject(project.id, mergeTargetId);
                      const m = res.merged || {};
                      pushToast({
                        ok: true,
                        text: "Merged " + project.name + " → " + (m.targetName || mergeTargetId) + " (" + (m.missionsMoved || 0) + " missions, " + (m.reposMoved || 0) + " repos)",
                      });
                      onMerged?.(res.project || { id: mergeTargetId });
                    } catch (e) {
                      setMergeErr(e.message || "Merge failed");
                    } finally {
                      setMergeBusy(false);
                      setMergeConfirm(false);
                    }
                  }}
                >
                  {mergeBusy ? "Merging…" : "Confirm merge"}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setMergeConfirm(false)}>Cancel</Button>
              </div>
            )}
          </div>
          {mergeErr && <div className="mono text-[11px] text-red-400">{mergeErr}</div>}
        </section>
      )}

      {err && <div className="mono text-[11px] text-red-400">{err}</div>}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button variant="primary" size="md" onClick={save} disabled={busy}>{busy ? "Saving…" : "Save changes"}</Button>
        <div className="flex items-center gap-2">
          {delErr && <span className="mono text-[11px] text-red-400">{delErr}</span>}
          <ConfirmDeleteButton onConfirm={handleDelete} label="Delete project" confirmLabel="Confirm delete?" tooltip="Delete this project (blocked if missions reference it)" />
        </div>
      </div>
    </div>
  );
}

export default function ProjectsView({
  state,
  subView = "all",
  onSubView,
  selectedProjectId = null,
  onSelectProject,
  onOpenMission,
  onLaunchMission,
  onOpenTopology,
  onProjectsChanged,
  onOpenGlobalMemory,
  createRequest = null,
  container = null,
  gettingStarted = null,
}) {
  const [projects, setProjects] = useState([]);
  const [missions, setMissions] = useState([]);
  const [scopes, setScopes] = useState([]);
  const [topologies, setTopologies] = useState([]);
  const [workers, setWorkers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState("overview");
  const [newOpen, setNewOpen] = useState(false);
  useEffect(() => {
    if (createRequest?.nonce) setNewOpen(true);
  }, [createRequest?.nonce]);
  const [health, setHealth] = useState(null);
  const [healthBusy, setHealthBusy] = useState(false);
  const [listHealth, setListHealth] = useState({});
  const envProjectKey = projects.filter((p) => (p.environments || []).length).map((p) => p.id).join(",");
  useEffect(() => {
    if (subView !== "all" || !envProjectKey) return undefined;
    let cancelled = false;
    const load = () => Promise.all(envProjectKey.split(",").map((id) => getProjectHealth(id, false).then((r) => [id, r]).catch(() => [id, null])))
      .then((rows) => { if (!cancelled) setListHealth(Object.fromEntries(rows)); });
    load();
    const t = setInterval(load, 60000);
    return () => { cancelled = true; clearInterval(t); };
  }, [subView, envProjectKey]);
  const [noteKey, setNoteKey] = useState("");
  const [noteText, setNoteText] = useState("");
  const [noteBusy, setNoteBusy] = useState(false);
  const [loadError, setLoadError] = useState("");

  const loadAll = useCallback(async () => {
    try {
      const [pRes, mRes, sRes, tRes, wRes] = await Promise.all([
        listProjects(),
        api(MISSIONS_LIST_PATH).catch(() => ({ missions: [] })),
        api("/api/memory-scopes").catch(() => ({ scopes: [] })),
        api("/api/topologies").catch(() => ({ topologies: [] })),
        listWorkers().catch(() => ({ nodes: [] })),
      ]);
      const pList = pRes.projects || [];
      setProjects(pList);
      setMissions(mRes.missions || []);
      setScopes(sRes.scopes || []);
      setTopologies(tRes.topologies || []);
      setWorkers(wRes.nodes || []);
      onProjectsChanged?.(pList);
      setLoadError("");
    } catch (err) {
      setLoadError(err?.message || "Request failed");
    } finally {
      setLoading(false);
    }
  }, [onProjectsChanged]);

  useEffect(() => { loadAll(); }, [loadAll]);
  // Projects, missions and memory arrive as sync events; reload coalesced.
  useEffect(() => {
    let timer = null;
    const off = onWsMessage((m) => {
      const ent = m?.entity;
      const hit = m?.type === "sync_reset" || ["mission", "mission_deleted", "missions_cleared"].includes(m?.type)
        || ((m?.type === "sync" || m?.type === "sync_replay") && ["project", "mission", "memory", "artifact"].includes(ent));
      if (!hit || timer) return;
      timer = setTimeout(() => { timer = null; loadAll(); }, 800);
    });
    return () => { off(); if (timer) clearTimeout(timer); };
  }, [loadAll]);

  const activeProject = useMemo(() => {
    if (subView === "all") return null;
    if (selectedProjectId) {
      const exact = projects.find((p) => p.id === selectedProjectId);
      if (exact) return exact;
    }
    return projects[0] || null;
  }, [subView, selectedProjectId, projects]);

  const fetchHealth = useCallback(async (projectId, force = false) => {
    if (!projectId) return;
    setHealthBusy(true);
    try {
      const res = await getProjectHealth(projectId, force);
      setHealth(res);
    } catch {
      setHealth(null);
    } finally {
      setHealthBusy(false);
    }
  }, []);

  useEffect(() => {
    if (activeProject?.id) {
      setHealth(null);
      if ((activeProject.environments || []).length > 0) fetchHealth(activeProject.id, false);
    }
  }, [activeProject?.id, activeProject?.environments?.length, fetchHealth]);

  const missionsByProject = useMemo(() => {
    const map = new Map();
    for (const p of projects) map.set(p.id, []);
    for (const m of missions) {
      for (const pid of m.projectIds || []) {
        if (!map.has(pid)) map.set(pid, []);
        map.get(pid).push(m);
      }
    }
    return map;
  }, [projects, missions]);

  const openProject = (p, initialTab = "overview") => {
    onSelectProject?.(p.id);
    onSubView?.("overview");
    setTab(initialTab);
  };

  // === ALL PROJECTS LIST ===
  const pullStates = usePullStates(useMemo(() => collectArtifacts(missions.filter((m) => activeProject && (m.projectIds || []).includes(activeProject.id))).prs.map((p) => p.url), [missions, activeProject]));
  if (subView === "all" || !activeProject) {
    return (
      <div className="h-full min-w-0 overflow-y-auto scroll-thin p-3 lg:p-5 space-y-4" data-projects-view="list">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-base font-semibold text-[var(--text)] flex items-center gap-2">
              <Folder size={16} strokeWidth={1.75} className="text-accent" /> Projects
            </h1>
            <p className="text-xs text-white/50 mt-0.5">Repositories, memory scopes, environments, default topologies, and missions grouped by project.</p>
          </div>
          <Button variant="primary" size="md" onClick={() => setNewOpen(true)}>
            <Plus size={14} strokeWidth={1.75} /> New project
          </Button>
        </div>

        {loading && <div className="glass p-6 text-xs text-white/45 mono">Loading projects…</div>}

        {!loading && loadError && (
          <LoadError title="projects" message={loadError} onRetry={() => { setLoading(true); loadAll(); }} />
        )}

        {gettingStarted}

        {!loading && !loadError && projects.length === 0 && (
          <div className="glass p-8 text-center space-y-2">
            <div className="text-sm font-medium text-white/80">No projects yet</div>
            <p className="text-xs text-white/45">Create a project to link repositories, memory scopes, environments, and missions.</p>
            <Button variant="primary" size="sm" onClick={() => setNewOpen(true)}><Plus size={12} /> Create project</Button>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
          {projects.map((p) => {
            const pMissions = missionsByProject.get(p.id) || [];
            const activeM = pMissions.filter((m) => m.status === "running" || m.status === "waiting_human").length;
            const { prs } = collectArtifacts(pMissions);
            const topo = topologies.find((t) => t.id === p.defaultTopologyId);
            const scope = scopes.find((s) => s.id === p.memoryScopeId);
            return (
              <div
                key={p.id}
                role="button"
                tabIndex={0}
                onClick={() => openProject(p)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openProject(p); } }}
                className="glass proj-card p-4 flex flex-col gap-3 text-left"
                data-project-card={p.id}
              >
                <div className="flex items-start justify-between gap-2.5 min-w-0">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="proj-avatar mono shrink-0" style={{ background: (p.color || "#ff5500") + "22", borderColor: (p.color || "#ff5500") + "66", color: p.color || "#ff5500" }}>
                      {initials(p.name)}
                    </span>
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-[var(--text)] truncate">{p.name}</div>
                      {p.repos?.[0] && (
                        <div className="mono text-[10px] text-white/45 truncate">{p.repos[0].slug || p.repos[0].path}</div>
                      )}
                    </div>
                  </div>
                  {activeM > 0 && <Badge variant="running">{activeM} active</Badge>}
                </div>

                {p.description && <p className="text-xs text-white/55 line-clamp-2 leading-relaxed">{p.description}</p>}

                <div className="grid grid-cols-3 gap-1.5 pt-1">
                  <div className="proj-mini-stat">
                    <span className="mono text-[9px] uppercase text-white/40">Missions</span>
                    <span className="mono text-xs font-semibold text-white/90">{pMissions.length}</span>
                  </div>
                  <div className="proj-mini-stat">
                    <span className="mono text-[9px] uppercase text-white/40">PRs</span>
                    <span className="mono text-xs font-semibold text-white/90">{prs.length}</span>
                  </div>
                  <div className="proj-mini-stat">
                    <span className="mono text-[9px] uppercase text-white/40">Envs</span>
                    <span className="mono text-xs font-semibold text-white/90">{(p.environments || []).length}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-white/[0.06] mt-auto">
                  {topo && <span className="proj-chip mono"><Workflow size={11} /> {topo.name}</span>}
                  {scope && <span className="proj-chip mono"><Database size={11} /> {scope.items?.length || 0} mem</span>}
                  {(p.repos || []).length > 0 && <span className="proj-chip mono"><FolderGit2 size={11} /> {p.repos.length} repo{p.repos.length === 1 ? "" : "s"}</span>}
                </div>
              </div>
            );
          })}
        </div>

        {!loading && !loadError && (missions.length > 0 || projects.some((p) => (p.environments || []).length > 0)) && (
          <div className="proj-recent" data-projects-recent="1">
            <section className="glass p-4">
              <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45 mb-2">Recent missions · all projects</div>
              {missions.length === 0 ? <div className="text-xs text-white/40 py-2">No missions yet.</div> : (
                <div>
                  {[...missions].sort((a, b) => new Date(b.finishedAt || b.startedAt || b.createdAt || 0) - new Date(a.finishedAt || a.startedAt || a.createdAt || 0)).slice(0, 8).map((m) => {
                    const names = (m.projectIds || []).map((id) => projects.find((p) => p.id === id)?.name).filter(Boolean);
                    return (
                      <button key={m.id} type="button" className="proj-recent-row" onClick={() => onOpenMission?.(m.id)} data-recent-mission={m.id} data-mission-archived={missionIsArchived(m) ? "1" : "0"}>
                        <span className="min-w-0">
                          <span className="block text-xs font-medium truncate">{m.title}</span>
                          <span className="mono text-[10px] text-white/45">{names.length ? names.join(" · ") : "Unassigned"} · {(m.workers || []).length} workers</span>
                        </span>
                        <span className="mono text-[10px] text-white/40">{ago(m.finishedAt || m.startedAt || m.createdAt)}</span>
                        <Badge variant={missionStatusTone(m.status)}>{m.status}</Badge>
                        {missionIsArchived(m) && <Badge variant="paused">Archived</Badge>}
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
            <section className="glass p-4">
              <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45 mb-2">Environments</div>
              {projects.every((p) => !(p.environments || []).length) ? <div className="text-xs text-white/40 py-2">No environments configured.</div> : (
                <div className="divide-y divide-white/[0.06]">
                  {projects.flatMap((p) => (p.environments || []).map((env) => {
                    const chk = (listHealth[p.id]?.environments || []).find((c) => c.envId === env.id);
                    return (
                      <div key={p.id + env.id} className="py-2 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-xs font-medium truncate">{p.name} · {env.name}</div>
                          {env.url && <a href={env.url} target="_blank" rel="noopener noreferrer" className="mono text-[10px] text-white/45 hover:text-accent truncate block">{env.url}</a>}
                        </div>
                        <HealthPill check={chk} />
                      </div>
                    );
                  }))}
                </div>
              )}
            </section>
          </div>
        )}

        {newOpen && (
          <NewProjectModal
            scopes={scopes}
            topologies={topologies}
            onClose={() => setNewOpen(false)}
            onCreated={(created) => { loadAll(); if (created) openProject(created); }}
          />
        )}
      </div>
    );
  }

  // === PROJECT DETAIL ===
  const pMissions = missionsByProject.get(activeProject.id) || [];
  const activeMissions = pMissions.filter((m) => m.status === "running" || m.status === "waiting_human");
  const { prs, branches } = collectArtifacts(pMissions);
  const topo = topologies.find((t) => t.id === activeProject.defaultTopologyId) || null;
  const linkedScope = scopes.find((s) => s.id === activeProject.memoryScopeId) || null;
  const globalScope = scopes.find((s) => s.scopeType === "global") || null;
  const domainScopes = scopes.filter((s) => s.scopeType === "domain");
  const envChecks = health?.environments || [];
  const envsOk = envChecks.filter((e) => e.status === "ok").length;

  const addMemoryNote = async (e) => {
    e.preventDefault();
    if (!linkedScope || !noteText.trim()) return;
    setNoteBusy(true);
    try {
      await api("/api/memory-scopes/" + encodeURIComponent(linkedScope.id) + "/items", {
        method: "POST",
        body: JSON.stringify({ key: noteKey.trim() || "note", text: noteText.trim() }),
      });
      setNoteKey("");
      setNoteText("");
      pushToast({ ok: true, text: "Added memory note" });
      loadAll();
    } catch (ex) {
      pushToast({ ok: false, text: ex.message });
    } finally {
      setNoteBusy(false);
    }
  };

  const detailTabs = [
    { id: "overview", label: "Overview", icon: LayoutGrid },
    { id: "missions", label: "Missions", icon: Sparkles, count: pMissions.length },
    { id: "repos", label: "Repos", icon: FolderGit2, count: (activeProject.repos || []).length },
    { id: "memory", label: "Memory", icon: Database, count: linkedScope?.items?.length || 0 },
    { id: "artifacts", label: "Artifacts", icon: GitPullRequest, count: prs.length + branches.length },
    { id: "settings", label: "Settings", icon: Settings },
  ];

  return (
    <div className="h-full min-w-0 overflow-y-auto scroll-thin p-3 lg:p-5 space-y-4" data-projects-view="detail" data-project-id={activeProject.id}>
      {/* Breadcrumb */}
      <div className="flex items-center gap-1.5 mono text-[11px] text-white/45">
        <button type="button" onClick={() => onSubView?.("all")} className="hover:text-white transition">Projects</button>
        <span>›</span>
        <span className="text-white/85">{activeProject.name}</span>
      </div>

      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <span
            className="proj-avatar proj-avatar-lg mono shrink-0"
            style={{ background: (activeProject.color || "#ff5500") + "22", borderColor: (activeProject.color || "#ff5500") + "66", color: activeProject.color || "#ff5500" }}
          >
            {initials(activeProject.name)}
          </span>
          <div className="min-w-0">
            <h1 className="text-lg font-semibold text-[var(--text)] leading-tight">{activeProject.name}</h1>
            <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
              {(activeProject.repos || []).slice(0, 2).map((r, i) => (
                <span key={i} className="proj-chip mono">
                  <FolderGit2 size={11} /> {r.slug || r.path}
                </span>
              ))}
              {topo && (
                <span className="proj-chip proj-chip-accent mono">
                  <Workflow size={11} /> Default topology: {topo.name}
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Button variant="primary" size="md" onClick={() => onLaunchMission?.({ projectIds: [activeProject.id], repoPath: activeProject.repos?.[0]?.path || "", topologyId: activeProject.defaultTopologyId || "", projectScopeId: activeProject.memoryScopeId || "" })}>
            <Plus size={14} /> New mission
          </Button>
        </div>
      </div>

      {/* Project tabs */}
      <div className="proj-tabs border-b border-white/[0.08] flex items-center gap-1 overflow-x-auto scroll-thin" role="tablist" aria-label="Project sections">
        {detailTabs.map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(t.id)}
              className={"proj-tab mono" + (active ? " is-active" : "")}
              data-project-tab={t.id}
            >
              <Icon size={13} strokeWidth={1.75} className="shrink-0" />
              <span>{t.label}</span>
              {t.count != null && <span className="proj-tab-count">{t.count}</span>}
            </button>
          );
        })}
      </div>

      {/* === OVERVIEW TAB === */}
      {tab === "overview" && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
            <div className="glass px-3.5 py-3">
              <div className="mono text-[10px] uppercase tracking-widest text-white/40">Active Missions</div>
              <div className="mono text-xl font-bold mt-1">{activeMissions.length}</div>
            </div>
            <div className="glass px-3.5 py-3">
              <div className="mono text-[10px] uppercase tracking-widest text-white/40">Linked PRs</div>
              <div className="mono text-xl font-bold mt-1">{prs.length}</div>
            </div>
            <div className="glass px-3.5 py-3">
              <div className="mono text-[10px] uppercase tracking-widest text-white/40">Environments</div>
              <div className="mono text-xl font-bold mt-1 flex items-center gap-2">
                {(activeProject.environments || []).length === 0 ? "—" : (
                  health ? (envsOk + "/" + envChecks.length + " OK") : ((activeProject.environments || []).length + " cfg")
                )}
              </div>
            </div>
            <div className="glass px-3.5 py-3">
              <div className="mono text-[10px] uppercase tracking-widest text-white/40">Missions Total</div>
              <div className="mono text-xl font-bold mt-1">{pMissions.length}</div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            {/* Left column */}
            <div className="lg:col-span-7 space-y-4 min-w-0">
              <section className="glass p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45">Missions</div>
                  <button type="button" onClick={() => setTab("missions")} className="mono text-[11px] text-accent hover:underline inline-flex items-center gap-1">
                    View all {pMissions.length} <ArrowRight size={11} />
                  </button>
                </div>
                {pMissions.length === 0 ? (
                  <div className="text-xs text-white/40 py-2">No missions linked to this project yet.</div>
                ) : (
                  <div className="divide-y divide-white/[0.06]">
                    {pMissions.slice(0, 5).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => onOpenMission?.(m.id)}
                        className="w-full py-2 flex items-center justify-between gap-2 text-left hover:bg-white/[0.03] px-1.5 -mx-1.5 rounded transition"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-white/90 truncate">{m.title}</div>
                          <div className="mono text-[10px] text-white/40 mt-0.5">
                            {m.topologyName || "Default"} · cycle {m.cycle || 0}/{m.maxCycles || 0} · {ago(m.startedAt || m.createdAt)}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Badge variant={missionStatusTone(m.status)}>{m.status}</Badge>
                          {missionIsArchived(m) && <Badge variant="paused">Archived</Badge>}
                          {m.prUrl && <Badge variant="running">{prLabel(m.prUrl)}</Badge>}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </section>

              <section className="glass p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45">Artifacts · Auto-linked from missions</div>
                  <button type="button" onClick={() => setTab("artifacts")} className="mono text-[11px] text-accent hover:underline inline-flex items-center gap-1">
                    View all <ArrowRight size={11} />
                  </button>
                </div>
                {prs.length === 0 && branches.length === 0 ? (
                  <div className="text-xs text-white/40 py-2">Pull requests and branches created by missions will appear here automatically.</div>
                ) : (
                  <div className="divide-y divide-white/[0.06]">
                    {prs.slice(0, 5).map((pr) => (
                      <div key={pr.url} className="py-2 flex items-center justify-between gap-2">
                        <a href={pr.url} target="_blank" rel="noopener noreferrer" className="text-xs text-white/90 hover:text-accent inline-flex items-center gap-1.5 min-w-0">
                          <GitPullRequest size={13} className="text-accent shrink-0" />
                          <span className="truncate font-medium">{pr.label} · {pr.missionTitle}</span>
                          <ExternalLink size={11} className="shrink-0 opacity-60" />
                        </a>
                        <PullStateBadge info={pullStates[pr.url]} fallback={pr.status} />
                      </div>
                    ))}
                    {branches.slice(0, 3).map((b) => (
                      <div key={b.branch} className="py-2 flex items-center justify-between gap-2">
                        <div className="text-xs text-white/75 inline-flex items-center gap-1.5 min-w-0">
                          <GitBranch size={13} className="text-white/45 shrink-0" />
                          <span className="mono truncate">{b.branch}</span>
                        </div>
                        <span className="mono text-[10px] text-white/40 shrink-0">{b.agentName}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <WorkGrid
                missions={pMissions}
                projects={[activeProject]}
                state={state}
                compact
              />
            </div>

            {/* Right column */}
            <div className="lg:col-span-5 space-y-4 min-w-0">
              <section className="glass p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45">Environments</div>
                  <div className="flex items-center gap-1.5">
                    {(activeProject.environments || []).length > 0 && (
                      <Button variant="ghost" size="sm" onClick={() => fetchHealth(activeProject.id, true)} disabled={healthBusy}>
                        <RefreshCw size={11} className={healthBusy ? "animate-spin" : ""} /> Check
                      </Button>
                    )}
                    <button type="button" onClick={() => setTab("settings")} className="mono text-[11px] text-accent hover:underline">+ Edit</button>
                  </div>
                </div>
                {(activeProject.environments || []).length === 0 ? (
                  <div className="text-xs text-white/40">No environments configured. Add production/staging URLs in Settings.</div>
                ) : (
                  <div className="space-y-2">
                    {(activeProject.environments || []).map((env) => {
                      const chk = envChecks.find((c) => c.envId === env.id);
                      return (
                        <div key={env.id} className="p-2.5 rounded border border-white/[0.07] bg-white/[0.02] space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <Globe size={13} className="text-accent shrink-0" />
                              <span className="text-xs font-semibold text-white/90 truncate">{env.name}</span>
                              {env.provider && <span className="mono text-[10px] text-white/45 border border-white/10 rounded px-1">{env.provider}</span>}
                            </div>
                            <HealthPill check={chk} />
                          </div>
                          <div className="flex items-center justify-between gap-2 mono text-[10px] text-white/50">
                            {env.url ? (
                              <a href={env.url} target="_blank" rel="noopener noreferrer" className="hover:text-accent truncate inline-flex items-center gap-1">
                                <span className="truncate">{env.url}</span>
                                <ExternalLink size={10} className="shrink-0" />
                              </a>
                            ) : <span>No URL</span>}
                            {chk?.checkedAt && <span className="shrink-0 text-white/35">{timeKyiv(chk.checkedAt)}</span>}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              <section className="glass p-3.5 space-y-3" data-overview-summary="1">
                <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45">Project Setup</div>

                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    <div className="text-white/55">Repositories</div>
                    <div className="text-white/90 font-medium truncate mt-0.5">
                      {(activeProject.repos || []).length === 0
                        ? "None linked"
                        : ((activeProject.repos.find((r) => r.isDefault) || activeProject.repos[0]).slug
                          || (activeProject.repos.find((r) => r.isDefault) || activeProject.repos[0]).path)
                          + ((activeProject.repos || []).length > 1 ? " +" + ((activeProject.repos || []).length - 1) : "")}
                    </div>
                  </div>
                  <button type="button" onClick={() => setTab("repos")} className="mono text-[11px] text-accent hover:underline shrink-0 inline-flex items-center gap-1">
                    Manage <ArrowRight size={11} />
                  </button>
                </div>

                <div className="border-t border-white/[0.06] pt-2.5 flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    <div className="text-white/55">Memory</div>
                    <div className="mono text-[11px] text-white/85 mt-0.5">
                      Project: <span className="text-accent">{linkedScope?.items?.length || 0}</span> · Global: {globalScope?.items?.length || 0} · Domains: {domainScopes.length}
                    </div>
                  </div>
                  <button type="button" onClick={() => setTab("memory")} className="mono text-[11px] text-accent hover:underline shrink-0 inline-flex items-center gap-1">
                    Open <ArrowRight size={11} />
                  </button>
                </div>

                <div className="border-t border-white/[0.06] pt-2.5 flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    <div className="text-white/55">Default Topology</div>
                    <div className="text-white/90 font-medium truncate mt-0.5">
                      {topo ? topo.name : "Not set"}
                    </div>
                  </div>
                  <button type="button" onClick={() => onOpenTopology?.(topo?.id)} className="mono text-[11px] text-accent hover:underline shrink-0 inline-flex items-center gap-1">
                    Studio <ArrowRight size={11} />
                  </button>
                </div>
              </section>
            </div>
          </div>
        </div>
      )}

      {/* === MISSIONS TAB === */}
      {tab === "missions" && (
        <section className="glass p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45">Project Missions ({pMissions.length})</div>
            <Button variant="primary" size="sm" onClick={() => onLaunchMission?.({ projectIds: [activeProject.id], repoPath: activeProject.repos?.[0]?.path || "", topologyId: activeProject.defaultTopologyId || "", projectScopeId: activeProject.memoryScopeId || "" })}>
              <Plus size={12} /> New mission
            </Button>
          </div>
          {pMissions.length === 0 ? (
            <div className="text-xs text-white/45 py-4 text-center">No missions yet for {activeProject.name}.</div>
          ) : (
            <div className="divide-y divide-white/[0.06]">
              {pMissions.map((m) => (
                <div key={m.id} className="py-2.5 flex flex-wrap items-center justify-between gap-2">
                  <button type="button" onClick={() => onOpenMission?.(m.id)} className="text-left min-w-0 flex-1 hover:text-accent transition">
                    <div className="text-sm font-medium text-white/90 truncate">{m.title}</div>
                    <div className="mono text-[10px] text-white/45 mt-0.5">
                      {m.id} · {m.topologyName || "No topology"} · cycle {m.cycle}/{m.maxCycles} · {(m.workers || []).length} workers · {fmtNum(m.totalTokens || m.tokens)} tok · {fmtCost((m.costUsd || 0) * 100)}
                    </div>
                  </button>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Badge variant={missionStatusTone(m.status)}>{m.status}</Badge>
                    {missionIsArchived(m) && <Badge variant="paused">Archived</Badge>}
                    {m.prUrl && (
                      <a href={m.prUrl} target="_blank" rel="noopener noreferrer" className="proj-chip proj-chip-accent mono">
                        <GitPullRequest size={11} /> {prLabel(m.prUrl)} <ExternalLink size={10} />
                      </a>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* === REPOS TAB === */}
      {tab === "repos" && (
        <ProjectReposTab
          project={activeProject}
          workers={workers}
          onSaved={() => loadAll()}
        />
      )}

      {/* === MEMORY TAB === */}
      {tab === "memory" && (
        <MemoryManager
          scopes={scopes}
          project={activeProject}
          onRefresh={loadAll}
          onOpenGlobalMemory={onOpenGlobalMemory}
          container={container}
        />
      )}

      {/* === ARTIFACTS TAB === */}
      {tab === "artifacts" && (
        <div className="space-y-4">
          <ProjectArtifactFiles missions={pMissions} onOpenMission={onOpenMission} />
          <section className="glass p-4 space-y-2.5">
            <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45">Pull Requests ({prs.length})</div>
            {prs.length === 0 ? (
              <div className="text-xs text-white/40">No pull requests linked from missions yet.</div>
            ) : (
              <div className="divide-y divide-white/[0.06]">
                {prs.map((pr) => (
                  <div key={pr.url} className="py-2 flex items-center justify-between gap-2">
                    <a href={pr.url} target="_blank" rel="noopener noreferrer" className="text-xs text-white/90 hover:text-accent inline-flex items-center gap-1.5 min-w-0">
                      <GitPullRequest size={13} className="text-accent shrink-0" />
                      <span className="truncate font-medium">{pr.label} · {pr.missionTitle}</span>
                      <ExternalLink size={11} className="shrink-0 opacity-60" />
                    </a>
                    <div className="flex items-center gap-2 shrink-0">
                      <button type="button" onClick={() => onOpenMission?.(pr.missionId)} className="mono text-[10px] text-white/45 hover:text-white">Mission →</button>
                      <PullStateBadge info={pullStates[pr.url]} fallback={pr.status} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="glass p-4 space-y-2.5">
            <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45">Branches ({branches.length})</div>
            {branches.length === 0 ? (
              <div className="text-xs text-white/40">No worker branches recorded yet.</div>
            ) : (
              <div className="space-y-2" data-branch-groups="1">
                {groupBranchesByMission(branches).map((g) => (
                  <details key={g.missionId} className="branch-group" data-branch-group={g.missionId}>
                    <summary>
                      <GitBranch size={13} className="text-white/45 shrink-0" />
                      <span className="truncate flex-1">{g.missionTitle}</span>
                      <span className="mono text-[10px] text-white/45">{g.items.length} {g.items.length === 1 ? "branch" : "branches"}</span>
                    </summary>
                    <div className="divide-y divide-white/[0.06]">
                      {g.items.map((b) => (
                        <div key={b.branch} className="py-2 flex items-center justify-between gap-2">
                          <div className="mono text-xs text-white/85 inline-flex items-center gap-1.5 min-w-0">
                            <GitBranch size={13} className="text-white/45 shrink-0" />
                            <span className="truncate">{b.branch}</span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0 mono text-[10px] text-white/45">
                            <span>{b.agentName}</span>
                            <Badge variant={missionStatusTone(b.status)}>{b.status}</Badge>
                          </div>
                        </div>
                      ))}
                    </div>
                  </details>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* === SETTINGS TAB === */}
      {tab === "settings" && (
        <ProjectSettingsTab
          project={activeProject}
          allProjects={projects}
          missionCount={pMissions.length}
          scopes={scopes}
          topologies={topologies}
          onSaved={() => loadAll()}
          onDeleted={() => { loadAll(); onSubView?.("all"); }}
          onMerged={(targetProj) => {
            loadAll();
            if (targetProj?.id) {
              onSelectProject?.(targetProj.id);
              setTab("overview");
              onSubView?.("overview");
            } else {
              onSubView?.("all");
            }
          }}
        />
      )}
    </div>
  );
}

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle, BookOpen, Check, Clock, Database, ExternalLink, Filter,
  GitPullRequest, History, Info, Layers, Plus, RefreshCw, Search, Sparkles,
  Tag, Trash2, X, ArrowRightCircle,
} from "lucide-react";
import {
  addMemoryItem, approveMemoryRetro, createMemoryScope, deleteMemoryItem,
  deleteMemoryScope, getMemoryEvents, listMemoryRetro, rejectMemoryRetro,
  supersedeMemoryItem, updateMemoryItem,
} from "../api.js";
import { Badge, Button, ConfirmDeleteButton, DrawerShell, Input, Select, Textarea } from "../ui/index.js";
import { pushToast } from "../toast.js";
import MemoryChecksPanel from "./MemoryChecksPanel.jsx";

const ENTRY_TYPES = ["fact", "rule", "contract", "decision", "gotcha", "handbook-step", "note"];
const LAYER_LABELS = { global: "Global", project: "Project", domain: "Domain", handbook: "Handbook" };

function ago(iso) {
  if (!iso) return "—";
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return s + "s ago";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}

function statusVariant(st) {
  if (st === "active") return "running";
  if (st === "stale") return "stuck";
  if (st === "superseded") return "paused";
  return "paused";
}

function opTone(op) {
  if (op === "add") return "running";
  if (op === "supersede") return "stuck";
  return "idle";
}

export default function MemoryManager({
  scopes = [],
  project = null,
  onRefresh = null,
  showScopeCrud = false,
  initialLayer = null,
  initialMemoryFilter = null,
  onOpenGlobalMemory = null,
  container = null,
}) {
  const [layer, setLayer] = useState(() => initialLayer || (project ? "project" : "all"));
  const [scopeFilter, setScopeFilter] = useState(initialMemoryFilter);
  const [entryType, setEntryType] = useState("all");
  const [statusFilter, setStatusFilter] = useState("active");
  const [query, setQuery] = useState("");

  // Add entry form state
  const [addOpen, setAddOpen] = useState(false);
  const [addScopeId, setAddScopeId] = useState("");
  const [addKey, setAddKey] = useState("");
  const [addType, setAddType] = useState("fact");
  const [addText, setAddText] = useState("");
  const [addTags, setAddTags] = useState("");
  const [addBusy, setAddBusy] = useState(false);

  // New scope form (when showScopeCrud)
  const [newScopeOpen, setNewScopeOpen] = useState(false);
  const [newScopeName, setNewScopeName] = useState("");
  const [newScopeType, setNewScopeType] = useState("domain");
  const [newScopeRole, setNewScopeRole] = useState("");
  const [newScopeGlobs, setNewScopeGlobs] = useState("");
  const [newScopeDesc, setNewScopeDesc] = useState("");
  const [newScopeBusy, setNewScopeBusy] = useState(false);

  // Selected entry drawer
  const [selected, setSelected] = useState(null); // { scopeId, item }
  const [entryEvents, setEntryEvents] = useState([]);
  const [editMode, setEditMode] = useState(false);
  const [editKey, setEditKey] = useState("");
  const [editType, setEditType] = useState("fact");
  const [editText, setEditText] = useState("");
  const [editTags, setEditTags] = useState("");
  const [supersedeOpen, setSupersedeOpen] = useState(false);
  const [supersedeText, setSupersedeText] = useState("");
  const [drawerBusy, setDrawerBusy] = useState(false);

  // Retro proposals
  const [retroList, setRetroList] = useState([]);
  const [retroBusyId, setRetroBusyId] = useState(null);
  const [retroExpanded, setRetroExpanded] = useState(false);

  const loadRetro = useCallback(async () => {
    try {
      const res = await listMemoryRetro({ status: "pending", projectId: project?.id || "" });
      setRetroList(res.proposals || []);
    } catch {
      setRetroList([]);
    }
  }, [project?.id]);

  useEffect(() => { loadRetro(); }, [loadRetro]);
  useEffect(() => {
    if (initialLayer) setLayer(initialLayer);
    else if (project?.id) setLayer("project");
  }, [initialLayer, project?.id]);

  // Visible scopes: if inside a Project view, show linked project scope + global + domains + handbooks
  const visibleScopes = useMemo(() => {
    const base = !project ? scopes : scopes.filter((s) => {
      if (s.scopeType === "project") return s.id === project.memoryScopeId || s.projectId === project.id;
      return true;
    });
    if (!scopeFilter) return base;
    return base.filter((s) => scopeFilter.scopeId ? s.id === scopeFilter.scopeId : s.scopeType === scopeFilter.layer);
  }, [scopes, project, scopeFilter]);

  const handbooks = useMemo(
    () => visibleScopes.filter((s) => s.scopeType === "handbook"),
    [visibleScopes]
  );

  const overLimitScopes = useMemo(
    () => visibleScopes.filter((s) => s.overLimit),
    [visibleScopes]
  );

  // Default add scope
  useEffect(() => {
    if (addScopeId && visibleScopes.some((s) => s.id === addScopeId)) return;
    const preferred = (project?.memoryScopeId && visibleScopes.find((s) => s.id === project.memoryScopeId))
      || visibleScopes.find((s) => s.scopeType === "project")
      || visibleScopes[0];
    if (preferred) setAddScopeId(preferred.id);
  }, [visibleScopes, project?.memoryScopeId, addScopeId]);

  // Flatten and filter entries
  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = [];
    for (const sc of visibleScopes) {
      if (layer !== "all" && sc.scopeType !== layer) continue;
      for (const it of sc.items || []) {
        if (it.type === "check") continue; // shown in the Self-checks panel
        const st = it.status || "active";
        if (statusFilter !== "all" && st !== statusFilter) continue;
        if (entryType !== "all" && (it.type || "fact") !== entryType) continue;
        if (q) {
          const hay = [it.key, it.text, it.type, sc.name, sc.role || "", ...(it.tags || [])].join(" ").toLowerCase();
          if (!hay.includes(q)) continue;
        }
        rows.push({ scope: sc, item: it });
      }
    }
    rows.sort((a, b) => new Date(b.item.updatedAt || 0).getTime() - new Date(a.item.updatedAt || 0).getTime());
    return rows;
  }, [visibleScopes, layer, entryType, statusFilter, query]);

  const openEntry = async (scope, item) => {
    setSelected({ scope, item });
    setEditMode(false);
    setSupersedeOpen(false);
    setEditKey(item.key || "");
    setEditType(item.type || "fact");
    setEditText(item.text || "");
    setEditTags((item.tags || []).join(", "));
    setSupersedeText(item.text || "");
    try {
      const res = await getMemoryEvents({ entryId: item.id, limit: 25 });
      setEntryEvents(res.events || []);
    } catch {
      setEntryEvents([]);
    }
  };

  // Keep selected item synced after refresh
  useEffect(() => {
    if (!selected) return;
    const sc = scopes.find((s) => s.id === selected.scope.id);
    const it = sc?.items?.find((x) => x.id === selected.item.id);
    if (sc && it) setSelected({ scope: sc, item: it });
  }, [scopes]);

  const handleAddEntry = async (e) => {
    e.preventDefault();
    if (!addScopeId || !addText.trim()) return;
    setAddBusy(true);
    try {
      const res = await addMemoryItem(addScopeId, {
        key: addKey.trim() || "note",
        type: addType,
        text: addText.trim(),
        tags: addTags.split(",").map((t) => t.trim()).filter(Boolean),
        projectId: project?.id || null,
      });
      pushToast({ ok: true, text: res.item?._deduped ? "Updated existing matching entry (deduped)" : "Added memory entry" });
      setAddKey("");
      setAddText("");
      setAddTags("");
      setAddOpen(false);
      await onRefresh?.();
    } catch (ex) {
      pushToast({ ok: false, text: ex.message });
    } finally {
      setAddBusy(false);
    }
  };

  const handleCreateScope = async (e) => {
    e.preventDefault();
    if (!newScopeName.trim()) return;
    setNewScopeBusy(true);
    try {
      await createMemoryScope({
        name: newScopeName.trim(),
        scopeType: newScopeType,
        role: newScopeType === "handbook" ? (newScopeRole.trim() || newScopeName.trim().toLowerCase()) : undefined,
        fileGlobs: newScopeType === "domain" ? newScopeGlobs.split(",").map((g) => g.trim()).filter(Boolean) : undefined,
        description: newScopeDesc.trim(),
      });
      pushToast({ ok: true, text: "Created " + newScopeType + " scope" });
      setNewScopeName("");
      setNewScopeRole("");
      setNewScopeGlobs("");
      setNewScopeDesc("");
      setNewScopeOpen(false);
      setScopeFilter(null);
      await onRefresh?.();
    } catch (ex) {
      pushToast({ ok: false, text: ex.message });
    } finally {
      setNewScopeBusy(false);
    }
  };

  const handleSaveEdit = async () => {
    if (!selected || !editText.trim()) return;
    setDrawerBusy(true);
    try {
      await updateMemoryItem(selected.scope.id, selected.item.id, {
        key: editKey.trim() || selected.item.key,
        type: editType,
        text: editText.trim(),
        tags: editTags.split(",").map((t) => t.trim()).filter(Boolean),
      });
      pushToast({ ok: true, text: "Updated memory entry" });
      setEditMode(false);
      await onRefresh?.();
    } catch (ex) {
      pushToast({ ok: false, text: ex.message });
    } finally {
      setDrawerBusy(false);
    }
  };

  const handleSupersede = async () => {
    if (!selected || !supersedeText.trim()) return;
    setDrawerBusy(true);
    try {
      const res = await supersedeMemoryItem(selected.scope.id, selected.item.id, {
        text: supersedeText.trim(),
      });
      pushToast({ ok: true, text: "Superseded entry with " + res.item.id });
      setSupersedeOpen(false);
      setSelected(null);
      await onRefresh?.();
    } catch (ex) {
      pushToast({ ok: false, text: ex.message });
    } finally {
      setDrawerBusy(false);
    }
  };

  const handleToggleStale = async () => {
    if (!selected) return;
    const nextStatus = selected.item.status === "stale" ? "active" : "stale";
    setDrawerBusy(true);
    try {
      await updateMemoryItem(selected.scope.id, selected.item.id, {
        status: nextStatus,
        staleReason: nextStatus === "stale" ? "Marked stale by owner" : null,
      });
      pushToast({ ok: true, text: nextStatus === "stale" ? "Marked entry stale" : "Reactivated entry" });
      await onRefresh?.();
    } catch (ex) {
      pushToast({ ok: false, text: ex.message });
    } finally {
      setDrawerBusy(false);
    }
  };

  const handleDeleteEntry = async () => {
    if (!selected) return;
    setDrawerBusy(true);
    try {
      await deleteMemoryItem(selected.scope.id, selected.item.id);
      pushToast({ ok: true, text: "Deleted entry" });
      setSelected(null);
      await onRefresh?.();
    } catch (ex) {
      pushToast({ ok: false, text: ex.message });
    } finally {
      setDrawerBusy(false);
    }
  };

  const handleRetroAction = async (id, action) => {
    setRetroBusyId(id);
    try {
      if (action === "approve") {
        await approveMemoryRetro(id);
        pushToast({ ok: true, text: "Approved retro proposal and applied to memory" });
      } else {
        await rejectMemoryRetro(id);
        pushToast({ ok: true, text: "Rejected retro proposal" });
      }
      await Promise.all([loadRetro(), onRefresh?.()]);
    } catch (ex) {
      pushToast({ ok: false, text: ex.message });
    } finally {
      setRetroBusyId(null);
    }
  };

  const activeTotal = useMemo(
    () => visibleScopes.reduce((n, s) => n + (s.items || []).filter((it) => (it.status || "active") === "active").length, 0),
    [visibleScopes]
  );

  const visibleRetro = scopeFilter ? retroList.filter((r) => visibleScopes.some((s) => s.id === r.targetScopeId)) : retroList;

  return (
    <div className="space-y-4" data-memory-manager="v1">
      <MemoryChecksPanel scopes={visibleScopes} project={project} onRefresh={onRefresh} filteredScopeIds={scopeFilter ? visibleScopes.map((s) => s.id) : null} />
      {/* Over-limit warning banner (no silent eviction) */}
      {overLimitScopes.length > 0 && (
        <div className="mem-warn-banner p-3 rounded flex items-start gap-2.5 text-xs">
          <AlertTriangle size={15} className="shrink-0 mt-0.5 text-amber-400" />
          <div className="space-y-0.5">
            <div className="font-semibold text-[var(--text)]">Memory soft limit exceeded (no entries were evicted)</div>
            {overLimitScopes.map((s) => (
              <div key={s.id} className="text-[var(--text-muted)]">{s.name}: {s.warning}</div>
            ))}
          </div>
        </div>
      )}

      {/* Pending Post-Mission Retro Proposals */}
      {visibleRetro.length > 0 && (
        <section className="glass p-4 space-y-3 mem-retro-box" data-retro-queue="pending">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Sparkles size={14} className="text-accent" />
              <div className="mono text-[10px] uppercase tracking-[0.22em] text-accent">
                Pending Retro Proposals ({visibleRetro.length})
              </div>
            </div>
            <span className="mono text-[10px] text-white/45">Applied only after your approval</span>
          </div>
          <div className="space-y-1.5">
            {(retroExpanded ? visibleRetro : visibleRetro.slice(0, 2)).map((p) => (
              <div key={p.id} className="mem-entry-card p-3 rounded space-y-2" data-retro-proposal={p.id}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <Badge variant={opTone(p.op)}>{p.op.toUpperCase()}</Badge>
                    <span className="mem-type-pill mono">{p.entryType}</span>
                    <span className="mono text-xs font-semibold text-[var(--text)]">{p.key}</span>
                    <span className="mono text-[10px] text-white/45">→ {p.targetScopeName || p.targetScopeId}</span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={retroBusyId === p.id}
                      onClick={() => handleRetroAction(p.id, "approve")}
                    >
                      <Check size={12} /> Approve
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={retroBusyId === p.id}
                      onClick={() => handleRetroAction(p.id, "reject")}
                    >
                      <X size={12} /> Reject
                    </Button>
                  </div>
                </div>
                <p className="text-xs text-[var(--text)] leading-relaxed">{p.text}</p>
                <div className="flex flex-wrap items-center gap-3 mono text-[10px] text-white/45">
                  <span>Mission: {p.missionTitle}</span>
                  {p.reason && <span>· {p.reason}</span>}
                  {p.source?.prUrl && (
                    <a href={p.source.prUrl} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline inline-flex items-center gap-1">
                      <GitPullRequest size={10} /> PR <ExternalLink size={9} />
                    </a>
                  )}
                </div>
              </div>
            ))}
            {visibleRetro.length > 2 && (
              <button
                type="button"
                onClick={() => setRetroExpanded((v) => !v)}
                className="mono text-[11px] text-accent hover:underline pt-0.5"
              >
                {retroExpanded ? "Show fewer proposals" : "Show all " + visibleRetro.length + " pending proposals (" + (retroList.length - 2) + " more)"}
              </button>
            )}
          </div>
        </section>
      )}

      {/* Inherited global/domain scopes link when inside a project */}
      {project && onOpenGlobalMemory && (
        <div className="glass px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs" data-inherited-memory-banner="1">
          <div className="flex flex-wrap items-center gap-2 text-white/65">
            <Layers size={13} className="text-accent shrink-0" />
            <span>Inherited by missions in <strong className="text-[var(--text)]">{project.name}</strong>:</span>
            <span className="mono text-[11px] text-white/80">
              Global ({scopes.filter((s) => s.scopeType === "global").reduce((n, s) => n + (s.items || []).filter((it) => (it.status || "active") === "active").length, 0)})
              {" · "}
              Domain ({scopes.filter((s) => s.scopeType === "domain").length} scopes)
              {" · "}
              Handbooks ({scopes.filter((s) => s.scopeType === "handbook").length})
            </span>
          </div>
          <button
            type="button"
            onClick={() => onOpenGlobalMemory("global")}
            className="mono text-[11px] text-accent hover:underline inline-flex items-center gap-1"
            data-action="open-global-memory"
          >
            Open Global Memory <ArrowRightCircle size={12} />
          </button>
        </div>
      )}

      {/* Main grid: Entries (left 8 cols) + Role Handbooks & Scopes (right 4 cols) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <section className="lg:col-span-8 glass p-4 space-y-3">
          {/* Header + Actions */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="mono text-[10px] uppercase tracking-[0.22em] text-accent flex items-center gap-1.5">
                <Database size={12} /> Layered Memory · {activeTotal} active entries
              </div>
              <div className="text-xs text-white/50 mt-0.5">
                Hidden metadata (author, source, usage, status) stays out of agent prompts; click any entry to inspect.
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              {showScopeCrud && (
                <Button variant="ghost" size="sm" onClick={() => setNewScopeOpen((v) => !v)}>
                  <Layers size={12} /> New scope
                </Button>
              )}
              <Button variant="primary" size="sm" onClick={() => setAddOpen((v) => !v)}>
                <Plus size={12} /> Add entry
              </Button>
            </div>
          </div>

          {/* New Scope Form (Topology/Global Memory view) */}
          {showScopeCrud && newScopeOpen && (
            <form onSubmit={handleCreateScope} className="mem-form-box p-3 rounded space-y-2">
              <div className="mono text-[10px] uppercase tracking-widest text-accent">Create memory scope</div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <Input value={newScopeName} onChange={(e) => setNewScopeName(e.target.value)} placeholder="Scope name" required />
                <Select
                  value={newScopeType}
                  onValueChange={setNewScopeType}
                  options={[
                    { value: "project", label: "Project" },
                    { value: "domain", label: "Domain (globs)" },
                    { value: "handbook", label: "Role Handbook" },
                  ]}
                />
                {newScopeType === "handbook" ? (
                  <Input value={newScopeRole} onChange={(e) => setNewScopeRole(e.target.value)} placeholder="role (e.g. frontend)" className="mono" />
                ) : newScopeType === "domain" ? (
                  <Input value={newScopeGlobs} onChange={(e) => setNewScopeGlobs(e.target.value)} placeholder="globs (web/src/**, *.css)" className="mono" />
                ) : (
                  <Input value={newScopeDesc} onChange={(e) => setNewScopeDesc(e.target.value)} placeholder="Description" />
                )}
              </div>
              {newScopeType !== "project" && (
                <Input value={newScopeDesc} onChange={(e) => setNewScopeDesc(e.target.value)} placeholder="Short description" />
              )}
              <div className="flex items-center gap-2">
                <Button variant="primary" size="sm" type="submit" disabled={newScopeBusy || !newScopeName.trim()}>Create</Button>
                <Button variant="ghost" size="sm" type="button" onClick={() => setNewScopeOpen(false)}>Cancel</Button>
              </div>
            </form>
          )}

          {/* Add Entry Form */}
          {addOpen && (
            <form onSubmit={handleAddEntry} className="mem-form-box p-3 rounded space-y-2" data-memory-add-form="1">
              <div className="mono text-[10px] uppercase tracking-widest text-accent">Add memory entry (auto-dedupes by key/text)</div>
              <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1.65fr)_minmax(0,1.2fr)_minmax(105px,0.65fr)] gap-2">
                <Select
                  value={addScopeId}
                  onValueChange={setAddScopeId}
                  options={visibleScopes.map((s) => ({
                    value: s.id,
                    label: (LAYER_LABELS[s.scopeType] || s.scopeType) + ": " + s.name,
                  }))}
                />
                <Input value={addKey} onChange={(e) => setAddKey(e.target.value)} placeholder="key (e.g. deploy-rules)" className="mono" />
                <Select
                  value={addType}
                  onValueChange={setAddType}
                  options={ENTRY_TYPES.map((t) => ({ value: t, label: t }))}
                />
              </div>
              <Textarea value={addText} onChange={(e) => setAddText(e.target.value)} placeholder="Concise fact, rule, contract, gotcha, or handbook step…" rows={2} required />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Input value={addTags} onChange={(e) => setAddTags(e.target.value)} placeholder="tags (comma-separated, optional)" className="mono sm:w-64" />
                <div className="flex items-center gap-1.5">
                  <Button variant="ghost" size="sm" type="button" onClick={() => setAddOpen(false)}>Cancel</Button>
                  <Button variant="primary" size="sm" type="submit" disabled={addBusy || !addText.trim()}>
                    {addBusy ? "Saving…" : "Save entry"}
                  </Button>
                </div>
              </div>
            </form>
          )}

          {/* Filter Bar */}
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center" data-memory-filters="1">
            <div className="relative sm:col-span-5">
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-white/40 pointer-events-none" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search key, text, tags…"
                style={{ paddingLeft: 30 }}
              />
            </div>
            <div className="sm:col-span-2">
              <Select
                value={scopeFilter ? "__filtered_scope__" : layer}
                onValueChange={(v) => { setScopeFilter(null); setLayer(v === "__filtered_scope__" ? "all" : v); }}
                options={[
                  ...(scopeFilter ? [{ value: "__filtered_scope__", label: visibleScopes[0] && scopeFilter.scopeId ? visibleScopes[0].name : (LAYER_LABELS[scopeFilter.layer] || scopeFilter.layer) }] : []),
                  { value: "all", label: "Layer: All" },
                  { value: "global", label: "Global" },
                  { value: "project", label: "Project" },
                  { value: "domain", label: "Domain" },
                  { value: "handbook", label: "Handbook" },
                ]}
              />
            </div>
            <div className="sm:col-span-2">
              <Select
                value={entryType}
                onValueChange={setEntryType}
                options={[
                  { value: "all", label: "Type: All" },
                  ...ENTRY_TYPES.map((t) => ({ value: t, label: t === "check" ? "check (self-check)" : t })),
                ]}
              />
            </div>
            <div className="sm:col-span-3">
              <Select
                value={statusFilter}
                onValueChange={setStatusFilter}
                options={[
                  { value: "active", label: "Status: Active" },
                  { value: "stale", label: "Stale" },
                  { value: "superseded", label: "Superseded" },
                  { value: "all", label: "All statuses" },
                ]}
              />
            </div>
          </div>

          {/* Entries List */}
          <div className="space-y-2" data-memory-entries="list">
            {filteredEntries.length === 0 ? (
              visibleScopes.reduce((n, sc) => n + (sc.items || []).length, 0) === 0 ? (
                <div className="sw-empty mem-entry-card rounded" data-memory-empty="1">
                  <div className="text-[14px] font-semibold">No memory yet</div>
                  <p>Memory keeps facts and decisions that agents reuse across missions and runs.</p>
                  <Button variant="primary" size="sm" onClick={() => setAddOpen(true)} data-action="add-memory-empty"><Plus size={12} /> Add entry</Button>
                </div>
              ) : (
                <div className="p-6 text-center text-xs text-white/45 mem-entry-card rounded">
                  No memory entries match the current filters.
                </div>
              )
            ) : (
              filteredEntries.map(({ scope, item }) => (
                <div
                  key={scope.id + ":" + item.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => openEntry(scope, item)}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openEntry(scope, item); } }}
                  className={"mem-entry-card p-3 rounded space-y-1.5 text-left" + (item.status === "superseded" ? " opacity-60" : "")}
                  data-memory-entry={item.id}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                      <span className={"mem-layer-pill mem-layer-" + scope.scopeType + " mono"}>
                        {LAYER_LABELS[scope.scopeType] || scope.scopeType}
                      </span>
                      <span className="mem-type-pill mono">{item.type || "fact"}</span>
                      <span className="mono text-xs font-semibold text-accent truncate">{item.key || "note"}</span>
                      {item.seeded && <span className="mem-seed-pill mono">seeded</span>}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Badge variant={statusVariant(item.status || "active")}>{item.status || "active"}</Badge>
                      <span className="mono text-[10px] text-white/40">{ago(item.updatedAt)}</span>
                    </div>
                  </div>
                  <p className="text-xs text-[var(--text)] leading-relaxed">{item.text}</p>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 mono text-[10px] text-white/45">
                    <div className="flex flex-wrap items-center gap-2">
                      <span>{scope.name}</span>
                      <span>· by {item.author?.name || item.author?.kind || "user"}</span>
                      <span>· used {item.useCount || 0}×</span>
                      {item.source?.missionId && <span>· {item.source.missionId}</span>}
                    </div>
                    <div className="flex items-center gap-1">
                      {(item.tags || []).slice(0, 3).map((t) => (
                        <span key={t} className="mem-tag-pill">#{t}</span>
                      ))}
                      <Info size={11} className="opacity-60 ml-1" />
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Right column: Role Handbooks + Active Scopes */}
        <div className="lg:col-span-4 space-y-4">
          <section className="glass p-4 space-y-3" data-memory-handbooks="1">
            <div className="flex items-center justify-between gap-2">
              <div className="mono text-[10px] uppercase tracking-[0.22em] text-accent flex items-center gap-1.5">
                <BookOpen size={12} /> Role Handbooks ({handbooks.length})
              </div>
              <span className="mono text-[10px] text-white/40">Auto-injected by role</span>
            </div>
            <p className="text-[11px] text-white/50 leading-relaxed">
              Dynamic workers receive project memory plus their role handbook automatically under Strategy B/A.
            </p>
            <div className="space-y-2">
              {handbooks.map((hb) => {
                const steps = (hb.items || []).filter((it) => (it.status || "active") === "active" && it.type !== "check");
                return (
                  <div key={hb.id} className="mem-entry-card p-3 rounded space-y-1.5" data-handbook={hb.id}>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-xs font-semibold text-[var(--text)] truncate">{hb.name}</span>
                        {hb.seeded && <span className="mem-seed-pill mono">seeded</span>}
                      </div>
                      <span className="mono text-[10px] text-accent shrink-0">role:{hb.role}</span>
                    </div>
                    <ul className="space-y-1 text-[11px] text-white/70 pl-3 list-disc">
                      {steps.slice(0, 4).map((st) => (
                        <li key={st.id} className="leading-snug cursor-pointer hover:text-accent" onClick={() => openEntry(hb, st)}>
                          {st.text}
                        </li>
                      ))}
                    </ul>
                    <div className="flex items-center justify-between pt-1 mono text-[10px] text-white/40">
                      <span>{steps.length} active step{steps.length === 1 ? "" : "s"}</span>
                      <button
                        type="button"
                        className="text-accent hover:underline"
                        onClick={() => { setAddScopeId(hb.id); setAddType("handbook-step"); setAddOpen(true); }}
                      >
                        + Add step
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Active Scopes overview */}
          <section className="glass p-4 space-y-2.5">
            <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45">Active Scopes ({visibleScopes.length})</div>
            <div className="space-y-2">
              {visibleScopes.filter((s) => s.scopeType !== "handbook").map((s) => (
                <div key={s.id} className="mem-entry-card p-2.5 rounded flex items-start justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      <span className={"mem-layer-pill mem-layer-" + s.scopeType + " mono"}>{LAYER_LABELS[s.scopeType]}</span>
                      <span className="text-xs font-medium text-[var(--text)] truncate">{s.name}</span>
                    </div>
                    <div className="mono text-[10px] text-white/45">
                      {s.activeCount ?? (s.items || []).length} active / {s.softLimit || 200} soft limit
                      {s.fileGlobs?.length ? " · globs: " + s.fileGlobs.slice(0, 2).join(", ") : ""}
                    </div>
                  </div>
                  {showScopeCrud && !s.builtin && s.id !== "global" && (
                    <ConfirmDeleteButton
                      iconOnly
                      tooltip={"Delete " + s.name}
                      ariaLabel={"Delete " + s.name}
                      onConfirm={async () => {
                        await deleteMemoryScope(s.id);
                        pushToast({ ok: true, text: "Deleted scope " + s.name });
                        await onRefresh?.();
                      }}
                    />
                  )}
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>

      {/* Entry Metadata & Lifecycle Drawer */}
      <DrawerShell
        open={Boolean(selected)}
        onClose={() => setSelected(null)}
        container={container}
        size="md"
        icon={<Database size={15} />}
        title={selected?.item?.key || "Memory Entry"}
        subtitle={selected ? (selected.scope.name + " · " + selected.item.id) : ""}
        badge={selected?.item?.type || "fact"}
      >
        {selected && (
          <div className="space-y-4">
            {/* Status + Lifecycle actions */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Badge variant={statusVariant(selected.item.status || "active")}>{selected.item.status || "active"}</Badge>
                <span className={"mem-layer-pill mem-layer-" + selected.scope.scopeType + " mono"}>{LAYER_LABELS[selected.scope.scopeType]}</span>
                {selected.item.seeded && <span className="mem-seed-pill mono">seeded</span>}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button variant="ghost" size="sm" onClick={() => { setEditMode((v) => !v); setSupersedeOpen(false); }}>
                  {editMode ? "Cancel" : "Edit"}
                </Button>
                {selected.item.status !== "superseded" && (
                  <Button variant="ghost" size="sm" onClick={() => { setSupersedeOpen((v) => !v); setEditMode(false); }}>
                    <ArrowRightCircle size={12} /> Supersede
                  </Button>
                )}
                {selected.item.status !== "superseded" && (
                  <Button variant="ghost" size="sm" disabled={drawerBusy} onClick={handleToggleStale}>
                    {selected.item.status === "stale" ? "Reactivate" : "Mark stale"}
                  </Button>
                )}
                <ConfirmDeleteButton
                  iconOnly
                  tooltip="Delete entry"
                  ariaLabel="Delete entry"
                  onConfirm={handleDeleteEntry}
                />
              </div>
            </div>

            {/* Body or Edit Form */}
            {editMode ? (
              <div className="space-y-2 mem-form-box p-3 rounded">
                <div className="grid grid-cols-2 gap-2">
                  <Input value={editKey} onChange={(e) => setEditKey(e.target.value)} placeholder="key" className="mono" />
                  <Select
                    value={editType}
                    onValueChange={setEditType}
                    options={ENTRY_TYPES.map((t) => ({ value: t, label: t }))}
                  />
                </div>
                <Textarea value={editText} onChange={(e) => setEditText(e.target.value)} rows={4} />
                <Input value={editTags} onChange={(e) => setEditTags(e.target.value)} placeholder="tags (comma-separated)" className="mono" />
                <Button variant="primary" size="sm" disabled={drawerBusy || !editText.trim()} onClick={handleSaveEdit}>
                  Save changes
                </Button>
              </div>
            ) : supersedeOpen ? (
              <div className="space-y-2 mem-form-box p-3 rounded">
                <div className="mono text-[10px] uppercase tracking-wider text-accent">Supersede with replacement entry</div>
                <Textarea value={supersedeText} onChange={(e) => setSupersedeText(e.target.value)} rows={4} placeholder="Updated fact, rule, or decision…" />
                <Button variant="primary" size="sm" disabled={drawerBusy || !supersedeText.trim()} onClick={handleSupersede}>
                  Create superseding entry
                </Button>
              </div>
            ) : (
              <div className="mem-entry-card p-3 rounded text-xs text-[var(--text)] leading-relaxed whitespace-pre-wrap">
                {selected.item.text}
              </div>
            )}

            {/* Hidden Metadata (not sent to agents) */}
            <div className="space-y-2">
              <div className="mono text-[10px] uppercase tracking-[0.2em] text-white/45">
                Hidden Metadata (not injected into agent prompts)
              </div>
              <div className="grid grid-cols-2 gap-2 mono text-[11px] mem-entry-card p-3 rounded">
                <div><span className="text-white/40">Author:</span> {selected.item.author?.name || "—"} ({selected.item.author?.kind || "user"})</div>
                <div><span className="text-white/40">Uses:</span> {selected.item.useCount || 0}×</div>
                <div><span className="text-white/40">Created:</span> {ago(selected.item.createdAt)}</div>
                <div><span className="text-white/40">Updated:</span> {ago(selected.item.updatedAt)}</div>
                <div><span className="text-white/40">Last used:</span> {ago(selected.item.lastUsedAt)}</div>
                <div><span className="text-white/40">Project:</span> {selected.item.projectId || "—"}</div>
                <div className="col-span-2"><span className="text-white/40">Source mission:</span> {selected.item.source?.missionId || "—"}</div>
                {selected.item.source?.prUrl && (
                  <div className="col-span-2">
                    <span className="text-white/40">PR:</span>{" "}
                    <a href={selected.item.source.prUrl} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">
                      {selected.item.source.prUrl}
                    </a>
                  </div>
                )}
                {selected.item.supersededBy && (
                  <div className="col-span-2"><span className="text-white/40">Superseded by:</span> {selected.item.supersededBy}</div>
                )}
                {selected.item.staleReason && (
                  <div className="col-span-2"><span className="text-white/40">Stale reason:</span> {selected.item.staleReason}</div>
                )}
                {(selected.item.tags || []).length > 0 && (
                  <div className="col-span-2 flex flex-wrap gap-1 pt-1">
                    {selected.item.tags.map((t) => <span key={t} className="mem-tag-pill">#{t}</span>)}
                  </div>
                )}
              </div>
            </div>

            {/* Append-only Event Log */}
            <div className="space-y-2">
              <div className="mono text-[10px] uppercase tracking-[0.2em] text-white/45 flex items-center gap-1.5">
                <History size={11} /> Event Log ({entryEvents.length})
              </div>
              {entryEvents.length === 0 ? (
                <div className="text-xs text-white/40">No lifecycle events recorded for this entry yet.</div>
              ) : (
                <div className="space-y-1.5">
                  {entryEvents.map((ev) => (
                    <div key={ev.id} className="mem-entry-card px-2.5 py-1.5 rounded flex items-center justify-between gap-2 mono text-[10px]">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-accent uppercase">{ev.event}</span>
                        <span className="text-white/60 truncate">{ev.actor || "system"}{ev.detail ? " · " + ev.detail : ""}</span>
                      </div>
                      <span className="text-white/40 shrink-0">{ago(ev.ts)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </DrawerShell>
    </div>
  );
}

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { BookOpen, Check, ClipboardCheck, FolderGit2, Layers, Pencil, Plus, Power, Trash2, X } from "lucide-react";
import { Button, ConfirmDeleteButton, Input, Select, Textarea } from "../ui/index.js";
import { pushToast } from "../toast.js";

const api = async (url, opts = {}) => {
  const res = await fetch(url, { credentials: "same-origin", headers: { "Content-Type": "application/json" }, ...opts });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error || ("HTTP " + res.status));
  return body;
};

const SCOPE_ICON = { handbook: BookOpen, project: FolderGit2, domain: Layers, global: Layers };
const SCOPE_LABEL = { handbook: "Handbook", project: "Project", domain: "Domain", global: "Global" };

function ScopeChip({ type, name, globs }) {
  const Icon = SCOPE_ICON[type] || Layers;
  return (
    <span className={"mchk-scope mchk-scope-" + type + " mono"} title={globs?.length ? "Files: " + globs.join(", ") : undefined}>
      <Icon size={11} /> {SCOPE_LABEL[type] || type} · {name}
    </span>
  );
}

// Self-check items live in memory scopes. Add, edit, disable here; suggestions from reviews are accepted or rejected.
export default function MemoryChecksPanel({ scopes = [], project = null, onRefresh = null }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addScope, setAddScope] = useState("");
  const [addText, setAddText] = useState("");
  const [editId, setEditId] = useState(null);
  const [editText, setEditText] = useState("");
  const [showOff, setShowOff] = useState(false);

  const load = useCallback(async () => {
    try {
      const qs = project?.id ? "?projectId=" + encodeURIComponent(project.id) : "";
      setData(await api("/api/memory-checks" + qs));
    } catch {
      setData(null);
    }
  }, [project?.id]);

  useEffect(() => { load(); }, [load, scopes]);

  const targets = useMemo(
    () => scopes.filter((s) => ["handbook", "project", "domain", "global"].includes(s.scopeType))
      .filter((s) => !project || s.scopeType !== "project" || s.id === project.memoryScopeId || s.projectId === project.id),
    [scopes, project]
  );

  useEffect(() => {
    if (addScope && targets.some((s) => s.id === addScope)) return;
    const preferred = targets.find((s) => s.scopeType === "project") || targets.find((s) => s.id === "handbook-coder") || targets[0];
    if (preferred) setAddScope(preferred.id);
  }, [targets, addScope]);

  const refreshAll = async () => { await Promise.all([load(), onRefresh?.()]); };

  const checks = data?.checks || [];
  const visible = checks.filter((c) => showOff || (c.enabled !== false && (c.status || "active") === "active"));
  const order = { handbook: 0, global: 1, project: 2, domain: 3 };
  visible.sort((a, b) => (order[a.scopeType] ?? 9) - (order[b.scopeType] ?? 9) || String(a.scopeId).localeCompare(String(b.scopeId)));
  const offCount = checks.length - checks.filter((c) => c.enabled !== false && (c.status || "active") === "active").length;
  const resolved = data?.resolved;
  const cap = data?.cap || 12;
  const appliedN = resolved?.applied?.length || 0;
  const overN = resolved?.overCap?.length || 0;
  const suggestions = data?.suggestions || [];

  const toggle = async (c) => {
    setBusy(c.id);
    try {
      const off = c.enabled === false || (c.status || "active") !== "active";
      await api("/api/memory-scopes/" + encodeURIComponent(c.scopeId) + "/items/" + encodeURIComponent(c.id), {
        method: "PATCH",
        body: JSON.stringify({ enabled: off, ...(off ? { status: "active" } : {}) }),
      });
      await refreshAll();
    } catch (ex) { pushToast({ ok: false, text: ex.message }); } finally { setBusy(null); }
  };

  const saveEdit = async (c) => {
    if (!editText.trim()) return;
    setBusy(c.id);
    try {
      await api("/api/memory-scopes/" + encodeURIComponent(c.scopeId) + "/items/" + encodeURIComponent(c.id), {
        method: "PATCH", body: JSON.stringify({ text: editText.trim() }),
      });
      setEditId(null);
      await refreshAll();
    } catch (ex) { pushToast({ ok: false, text: ex.message }); } finally { setBusy(null); }
  };

  const remove = async (c) => {
    await api("/api/memory-scopes/" + encodeURIComponent(c.scopeId) + "/items/" + encodeURIComponent(c.id), { method: "DELETE" });
    pushToast({ ok: true, text: "Check deleted" });
    await refreshAll();
  };

  const add = async (e) => {
    e.preventDefault();
    if (!addScope || !addText.trim()) return;
    setBusy("add");
    try {
      await api("/api/memory-scopes/" + encodeURIComponent(addScope) + "/items", {
        method: "POST", body: JSON.stringify({ type: "check", key: "note", text: addText.trim(), tags: ["self-check"] }),
      });
      setAddText("");
      setAddOpen(false);
      pushToast({ ok: true, text: "Check added" });
      await refreshAll();
    } catch (ex) { pushToast({ ok: false, text: ex.message }); } finally { setBusy(null); }
  };

  const decide = async (s, action) => {
    setBusy(s.id);
    try {
      await api("/api/memory-checks/suggestions/" + encodeURIComponent(s.id) + "/" + action, { method: "POST", body: "{}" });
      pushToast({ ok: true, text: action === "accept" ? "Check added to " + s.targetScopeName : "Suggestion rejected" });
      await refreshAll();
    } catch (ex) { pushToast({ ok: false, text: ex.message }); } finally { setBusy(null); }
  };

  if (!data) return null;

  return (
    <section className="glass p-4 space-y-3 mchk-panel" data-memory-checks="1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="mono text-[10px] uppercase tracking-[0.22em] text-accent flex items-center gap-1.5">
          <ClipboardCheck size={12} /> Self-checks · {checks.filter((c) => c.enabled !== false).length}
        </div>
        <div className="flex items-center gap-2">
          <span
            className={"mchk-cap mono" + (overN ? " is-over" : "")}
            title={"Applied per task: handbook + project + matching domain checks, first " + cap + " in fixed order. Domain checks that depend on files not yet known are conditional and not counted."}
            data-memory-checks-cap={appliedN + "/" + cap}
          >
            {appliedN}/{cap} per task{overN ? " · " + overN + " over cap" : ""}
          </span>
          {offCount > 0 && (
            <button type="button" className="mono text-[10px] text-white/50 hover:text-accent" onClick={() => setShowOff((v) => !v)} data-action="toggle-off-checks">
              {showOff ? "hide off" : offCount + " off"}
            </button>
          )}
          <Button variant="primary" size="sm" onClick={() => setAddOpen((v) => !v)} data-action="add-check">
            <Plus size={12} /> Check
          </Button>
        </div>
      </div>

      {suggestions.length > 0 && (
        <div className="space-y-1.5" data-check-suggestions="memory">
          {suggestions.map((s) => (
            <div key={s.id} className="mchk-suggestion p-2.5 rounded flex flex-wrap items-center gap-2" data-check-suggestion={s.id}>
              <span className="mchk-sug-count mono" title="Reviews that requested changes for this reason">×{s.count}</span>
              <span className="text-xs text-[var(--text)] flex-1 min-w-[160px]">{s.text}</span>
              <ScopeChip type={s.targetScopeType} name={s.targetScopeName} />
              <Button variant="primary" size="sm" disabled={busy === s.id} onClick={() => decide(s, "accept")} data-action="accept-check-suggestion"><Check size={12} /> Add</Button>
              <Button variant="ghost" size="sm" disabled={busy === s.id} onClick={() => decide(s, "reject")} data-action="reject-check-suggestion"><X size={12} /></Button>
            </div>
          ))}
        </div>
      )}

      {addOpen && (
        <form onSubmit={add} className="mem-form-box p-3 rounded space-y-2" data-memory-check-add="1">
          <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-2">
            <Select
              value={addScope}
              onValueChange={setAddScope}
              options={targets.map((s) => ({ value: s.id, label: (SCOPE_LABEL[s.scopeType] || s.scopeType) + ": " + s.name }))}
            />
          </div>
          <Textarea value={addText} onChange={(e) => setAddText(e.target.value)} placeholder="What to check before review…" rows={2} required />
          <div className="flex justify-end gap-1.5">
            <Button variant="ghost" size="sm" type="button" onClick={() => setAddOpen(false)}>Cancel</Button>
            <Button variant="primary" size="sm" type="submit" disabled={busy === "add" || !addText.trim()}>Save</Button>
          </div>
        </form>
      )}

      <ul className="mchk-list">
        {visible.map((c) => {
          const off = c.enabled === false || (c.status || "active") !== "active";
          const over = resolved?.overCap?.some((x) => x.entryId === c.id);
          return (
            <li key={c.scopeId + ":" + c.id} className={"mchk-item" + (off ? " is-off" : "")} data-memory-check={c.checkId} data-check-scope={c.scopeId} data-check-enabled={off ? "0" : "1"}>
              <span className="mchk-id mono" title={c.defaultCheck ? "Default" : "Custom"}>{c.checkId}</span>
              <div className="mchk-body min-w-0">
                {editId === c.id ? (
                  <div className="flex flex-col gap-1.5 items-stretch">
                    <Textarea value={editText} onChange={(e) => setEditText(e.target.value)} rows={2} className="mchk-edit" />
                    <div className="flex gap-1.5 justify-end">
                      <Button variant="ghost" size="sm" onClick={() => setEditId(null)}><X size={12} /></Button>
                      <Button variant="primary" size="sm" disabled={busy === c.id} onClick={() => saveEdit(c)} data-action="save-check"><Check size={12} /> Save</Button>
                    </div>
                  </div>
                ) : (
                  <div className="text-xs text-[var(--text)] leading-snug">{c.text}</div>
                )}
                <div className="flex flex-wrap items-center gap-1.5 mt-1">
                  <ScopeChip type={c.scopeType} name={c.scopeName} globs={c.fileGlobs} />
                  {c.scopeType === "domain" && (c.fileGlobs || []).length > 0 && (
                    <span className="mono text-[10px] text-white/40 truncate max-w-[220px]" title={c.fileGlobs.join(", ")}>{c.fileGlobs.slice(0, 2).join(" ")}</span>
                  )}
                  {over && <span className="mchk-over mono" title="Beyond the per-task cap; listed in prompts as over cap">over cap</span>}
                  {off && <span className="mono text-[10px] text-white/40">off</span>}
                </div>
              </div>
              <div className="mchk-actions">
                <button type="button" className="mchk-icon" title="Edit" aria-label={"Edit " + c.checkId} onClick={() => { setEditId(c.id); setEditText(c.text); }} data-action="edit-check"><Pencil size={13} /></button>
                <button type="button" className={"mchk-icon" + (off ? "" : " is-on")} title={off ? "Enable" : "Disable"} aria-label={(off ? "Enable " : "Disable ") + c.checkId} disabled={busy === c.id} onClick={() => toggle(c)} data-action="toggle-check"><Power size={13} /></button>
                <ConfirmDeleteButton iconOnly tooltip="Delete check" ariaLabel={"Delete " + c.checkId} onConfirm={() => remove(c)} />
              </div>
            </li>
          );
        })}
        {visible.length === 0 && <li className="text-xs text-white/45 p-3">No checks.</li>}
      </ul>
    </section>
  );
}

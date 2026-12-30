import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  BookOpen, Check, ListChecks, Plus, RefreshCw, Shield, Trash2,
} from "lucide-react";
import {
  addMemoryItem, createRole, deleteMemoryItem, deleteRole,
  ensureRoleHandbook, getRole, listRoles, updateRole,
} from "../api.js";
import {
  Button, ConfirmDeleteButton, DrawerShell, Input,
} from "../ui/index.js";
import { LoadError } from "../ui/LoadError.jsx";
import { pushToast } from "../toast.js";
import { BASE_TYPE_META, ROLE_ICON_MAP, RoleIcon, TIER_META } from "./roleIcons.jsx";

const BASE_TYPE_LIST = ["code", "review", "research", "test"];
const TIER_LIST = ["fast", "balanced", "reasoning"];
const DEFAULT_COLORS = [
  "#38bdf8", "#a78bfa", "#34d399", "#f59e0b", "#f472b6",
  "#fb923c", "#c084fc", "#60a5fa", "#22d3ee", "#fb7185",
  "#818cf8", "#facc15",
];

function emptyDraft() {
  return {
    id: "",
    name: "",
    icon: "wrench",
    color: "#38bdf8",
    baseType: "code",
    modelTier: "balanced",
    description: "",
  };
}

export default function RolesManager({ container = null, initialRoleId = null, onChanged = null }) {
  const [roles, setRoles] = useState([]);
  const [icons, setIcons] = useState(Object.keys(ROLE_ICON_MAP));
  const [colors, setColors] = useState(DEFAULT_COLORS);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [filterBase, setFilterBase] = useState("all");

  // Editor drawer state
  const [editorMode, setEditorMode] = useState(null); // null | "create" | "edit"
  const [draft, setDraft] = useState(emptyDraft);
  const [editingRole, setEditingRole] = useState(null);
  const [handbook, setHandbook] = useState(null);
  const [hbLoading, setHbLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [newStepText, setNewStepText] = useState("");
  const [newCheckText, setNewCheckText] = useState("");
  const [itemBusy, setItemBusy] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const res = await listRoles();
      setRoles(res?.roles || []);
      if (Array.isArray(res?.icons) && res.icons.length) setIcons(res.icons);
      if (Array.isArray(res?.colors) && res.colors.length) setColors(res.colors);
      setLoadError(null);
    } catch (ex) {
      setLoadError(ex?.message || "Failed to load roles");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { loadAll(); }, [loadAll]);

  const openEdit = useCallback(async (role) => {
    setEditorMode("edit");
    setEditingRole(role);
    setDraft({
      id: role.id,
      name: role.name || "",
      icon: role.icon || "wrench",
      color: role.color || "#38bdf8",
      baseType: role.baseType || "code",
      modelTier: role.modelTier || "balanced",
      description: role.description || "",
    });
    setNewStepText("");
    setNewCheckText("");
    setHbLoading(true);
    try {
      const detail = await getRole(role.id);
      setHandbook(detail?.handbook || null);
      if (detail?.role) setEditingRole(detail.role);
    } catch {
      setHandbook(null);
    } finally {
      setHbLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!initialRoleId || !roles.length || editorMode) return;
    const hit = roles.find((r) => r.id === initialRoleId);
    if (hit) openEdit(hit);
  }, [initialRoleId, roles, editorMode, openEdit]);

  const openCreate = () => {
    setEditorMode("create");
    setEditingRole(null);
    setHandbook(null);
    setDraft(emptyDraft());
    setNewStepText("");
    setNewCheckText("");
  };

  const closeEditor = () => {
    setEditorMode(null);
    setEditingRole(null);
    setHandbook(null);
  };

  const handleSave = async (e) => {
    e?.preventDefault?.();
    if (!draft.name.trim()) {
      pushToast({ ok: false, text: "Role name is required" });
      return;
    }
    setSaving(true);
    try {
      if (editorMode === "create") {
        const res = await createRole({
          name: draft.name.trim(),
          icon: draft.icon,
          color: draft.color,
          baseType: draft.baseType,
          modelTier: draft.modelTier,
          description: draft.description.trim(),
          createHandbook: true,
        });
        pushToast({ ok: true, text: "Role created: " + res.role.name });
        await loadAll();
        onChanged?.();
        await openEdit(res.role);
      } else if (editingRole) {
        const res = await updateRole(editingRole.id, {
          name: draft.name.trim(),
          icon: draft.icon,
          color: draft.color,
          baseType: draft.baseType,
          modelTier: draft.modelTier,
          description: draft.description.trim(),
        });
        pushToast({ ok: true, text: "Saved role: " + res.role.name });
        setEditingRole(res.role);
        await loadAll();
        onChanged?.();
      }
    } catch (ex) {
      pushToast({ ok: false, text: ex.message || "Failed to save role" });
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!editingRole) return;
    setSaving(true);
    try {
      await deleteRole(editingRole.id);
      pushToast({ ok: true, text: "Deleted role: " + editingRole.name });
      closeEditor();
      await loadAll();
      onChanged?.();
    } catch (ex) {
      pushToast({ ok: false, text: ex.message || "Failed to delete role" });
    } finally {
      setSaving(false);
    }
  };

  const refreshHandbook = async (roleId) => {
    const detail = await getRole(roleId);
    setHandbook(detail?.handbook || null);
    if (detail?.role) setEditingRole(detail.role);
    await loadAll();
    onChanged?.();
  };

  const handleAddHandbookItem = async (type) => {
    if (!editingRole) return;
    const text = (type === "check" ? newCheckText : newStepText).trim();
    if (!text) return;
    setItemBusy(true);
    try {
      let scopeId = handbook?.id;
      if (!scopeId) {
        const ensured = await ensureRoleHandbook(editingRole.id);
        scopeId = ensured?.handbook?.id;
      }
      if (!scopeId) throw new Error("Could not create handbook scope");
      await addMemoryItem(scopeId, { type, text });
      if (type === "check") setNewCheckText("");
      else setNewStepText("");
      await refreshHandbook(editingRole.id);
      pushToast({ ok: true, text: type === "check" ? "Check added" : "Handbook step added" });
    } catch (ex) {
      pushToast({ ok: false, text: ex.message || "Failed to add item" });
    } finally {
      setItemBusy(false);
    }
  };

  const handleDeleteHandbookItem = async (itemId) => {
    if (!editingRole || !handbook?.id) return;
    setItemBusy(true);
    try {
      await deleteMemoryItem(handbook.id, itemId);
      await refreshHandbook(editingRole.id);
      pushToast({ ok: true, text: "Removed from handbook" });
    } catch (ex) {
      pushToast({ ok: false, text: ex.message || "Failed to remove item" });
    } finally {
      setItemBusy(false);
    }
  };

  const visibleRoles = useMemo(() => {
    if (filterBase === "all") return roles;
    return roles.filter((r) => r.baseType === filterBase);
  }, [roles, filterBase]);

  const hbItems = useMemo(
    () => (handbook?.items || []).filter((it) => (it.status || "active") === "active"),
    [handbook],
  );
  const hbSteps = useMemo(() => hbItems.filter((it) => it.type !== "check"), [hbItems]);
  const hbChecks = useMemo(() => hbItems.filter((it) => it.type === "check"), [hbItems]);

  if (loadError) {
    return <LoadError title="roles" message={loadError} onRetry={loadAll} />;
  }

  return (
    <div className="roles-wrap space-y-4" data-roles-manager="1">
      <div className="roles-toolbar">
        <div className="roles-filters" role="tablist" aria-label="Filter by base type">
          <button
            type="button"
            role="tab"
            aria-selected={filterBase === "all"}
            className={"roles-filter-btn mono" + (filterBase === "all" ? " on" : "")}
            onClick={() => setFilterBase("all")}
            data-role-filter="all"
          >
            All <span className="roles-count">{roles.length}</span>
          </button>
          {BASE_TYPE_LIST.map((bt) => {
            const meta = BASE_TYPE_META[bt];
            const Icon = meta.icon;
            const count = roles.filter((r) => r.baseType === bt).length;
            return (
              <button
                key={bt}
                type="button"
                role="tab"
                aria-selected={filterBase === bt}
                className={"roles-filter-btn mono" + (filterBase === bt ? " on" : "")}
                onClick={() => setFilterBase(bt)}
                data-role-filter={bt}
              >
                <Icon size={12} strokeWidth={1.85} aria-hidden="true" />
                <span>{meta.label}</span>
                <span className="roles-count">{count}</span>
              </button>
            );
          })}
        </div>
        <div className="roles-actions">
          <Button variant="ghost" size="sm" onClick={loadAll} disabled={loading} aria-label="Refresh roles">
            <RefreshCw size={13} className={loading ? "animate-spin" : ""} />
          </Button>
          <Button variant="primary" size="sm" onClick={openCreate} data-action="new-role">
            <Plus size={13} strokeWidth={2} /> New role
          </Button>
        </div>
      </div>

      <div className="roles-grid" data-roles-grid="1">
        {visibleRoles.map((role) => {
          const bt = BASE_TYPE_META[role.baseType] || BASE_TYPE_META.code;
          const BtIcon = bt.icon;
          const tier = TIER_META[role.modelTier] || TIER_META.balanced;
          const isSelected = editingRole?.id === role.id;
          return (
            <button
              key={role.id}
              type="button"
              className={"roles-card" + (isSelected ? " sel" : "")}
              style={{ "--role-color": role.color || "#38bdf8" }}
              onClick={() => openEdit(role)}
              data-role-card={role.id}
            >
              <div className="roles-card-head">
                <span className="roles-icon-box">
                  <RoleIcon name={role.icon} size={16} color={role.color} />
                </span>
                <div className="min-w-0 flex-1 text-left">
                  <div className="roles-card-name truncate">{role.name}</div>
                  <div className="roles-card-id mono truncate">{role.id}</div>
                </div>
                <span className={"roles-tier mono is-" + tier.id} title={"Model tier: " + tier.label}>
                  {tier.short}
                </span>
              </div>

              <div className="roles-card-meta">
                <span className={"roles-base-pill mono is-" + bt.tone} title={"Behaviour: " + bt.label}>
                  <BtIcon size={11} strokeWidth={1.9} aria-hidden="true" />
                  {bt.label}
                </span>
                <span className="roles-stat mono" title="Handbook steps">
                  <BookOpen size={11} strokeWidth={1.8} aria-hidden="true" />
                  {role.handbookStepCount || 0}
                </span>
                <span
                  className={"roles-stat mono" + (role.inheritedCheckCount > 0 ? " is-inherited" : "")}
                  title={role.inheritedCheckCount > 0
                    ? (role.ownCheckCount > 0
                      ? role.ownCheckCount + " own + " + role.inheritedCheckCount + " base checks (inherited from Coder)"
                      : role.inheritedCheckCount + " base checks (inherited from Coder)")
                    : "Self-checks"}
                >
                  <ListChecks size={11} strokeWidth={1.8} aria-hidden="true" />
                  {role.inheritedCheckCount > 0
                    ? (role.ownCheckCount > 0 ? (role.ownCheckCount + "+" + role.inheritedCheckCount) : (role.inheritedCheckCount + " base"))
                    : (role.checkCount || 0)}
                </span>
              </div>
            </button>
          );
        })}
      </div>

      {editorMode && (
        <DrawerShell
          open
          onOpenChange={(o) => { if (!o) closeEditor(); }}
          title={editorMode === "create" ? "New role" : (editingRole?.name || "Edit role")}
          label={editorMode === "create" ? "Role registry" : ("Role · " + (editingRole?.id || ""))}
          container={container}
          width="min(460px, 100vw)"
        >
          <form className="roles-editor space-y-4" onSubmit={handleSave} data-role-editor="1">
            <label className="pb-field">
              <span>Name</span>
              <Input
                value={draft.name}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                placeholder="e.g. Security Auditor"
                aria-label="Role name"
                autoFocus={editorMode === "create"}
              />
            </label>

            <div className="pb-field">
              <span>Base type</span>
              <div className="roles-seg-grid" role="group" aria-label="Base type">
                {BASE_TYPE_LIST.map((bt) => {
                  const meta = BASE_TYPE_META[bt];
                  const Icon = meta.icon;
                  return (
                    <button
                      key={bt}
                      type="button"
                      className={"roles-seg-btn mono" + (draft.baseType === bt ? " on" : "")}
                      onClick={() => setDraft((d) => ({ ...d, baseType: bt }))}
                      data-base-type={bt}
                    >
                      <Icon size={12} strokeWidth={1.9} aria-hidden="true" />
                      <span>{meta.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="pb-field">
              <span>Model tier</span>
              <div className="topo-seg" role="group" aria-label="Model tier">
                {TIER_LIST.map((t) => (
                  <button
                    key={t}
                    type="button"
                    className={draft.modelTier === t ? "on" : ""}
                    onClick={() => setDraft((d) => ({ ...d, modelTier: t }))}
                    data-model-tier={t}
                  >
                    {TIER_META[t].label}
                  </button>
                ))}
              </div>
            </div>

            <div className="pb-field">
              <span>Icon</span>
              <div className="roles-icon-picker" role="group" aria-label="Role icon">
                {icons.map((ic) => (
                  <button
                    key={ic}
                    type="button"
                    className={"roles-icon-opt" + (draft.icon === ic ? " on" : "")}
                    style={{ "--role-color": draft.color }}
                    onClick={() => setDraft((d) => ({ ...d, icon: ic }))}
                    title={ic}
                    aria-label={"Icon " + ic}
                    data-icon-opt={ic}
                  >
                    <RoleIcon name={ic} size={15} color={draft.icon === ic ? draft.color : undefined} />
                  </button>
                ))}
              </div>
            </div>

            <div className="pb-field">
              <span>Color</span>
              <div className="roles-color-picker" role="group" aria-label="Role color">
                {colors.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={"roles-color-opt" + (draft.color === c ? " on" : "")}
                    style={{ background: c }}
                    onClick={() => setDraft((d) => ({ ...d, color: c }))}
                    aria-label={"Color " + c}
                  >
                    {draft.color === c && <Check size={11} strokeWidth={2.5} color="#090b10" />}
                  </button>
                ))}
              </div>
            </div>

            <label className="pb-field">
              <span>Note (optional)</span>
              <Input
                value={draft.description}
                onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
                placeholder="Short purpose"
                aria-label="Role note"
              />
            </label>

            <div className="roles-editor-foot">
              <Button type="submit" variant="primary" size="sm" disabled={saving || !draft.name.trim()} data-action="save-role">
                {saving ? "Saving…" : (editorMode === "create" ? "Create role" : "Save role")}
              </Button>
              {editorMode === "edit" && editingRole && !editingRole.builtin && (
                <ConfirmDeleteButton
                  label="Delete"
                  confirmLabel="Confirm delete"
                  onConfirm={handleDelete}
                  disabled={saving}
                />
              )}
            </div>

            {editorMode === "edit" && editingRole && (
              <div className="roles-handbook-section" data-role-handbook="1">
                <div className="roles-hb-head">
                  <span className="mono text-[10px] uppercase tracking-[0.14em]">
                    <BookOpen size={11} className="inline mr-1" /> Handbook steps ({hbSteps.length})
                  </span>
                </div>
                {hbLoading ? (
                  <div className="mono text-[11px] opacity-60">Loading handbook…</div>
                ) : (
                  <>
                    <div className="roles-hb-list">
                      {hbSteps.length === 0 && <div className="roles-hb-empty mono">No steps yet</div>}
                      {hbSteps.map((it) => (
                        <div key={it.id} className="roles-hb-row">
                          <span className="roles-hb-text">{it.text}</span>
                          <button
                            type="button"
                            className="tm-del"
                            onClick={() => handleDeleteHandbookItem(it.id)}
                            disabled={itemBusy}
                            aria-label="Delete step"
                            title="Delete step"
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      ))}
                    </div>
                    <div className="roles-hb-add">
                      <Input
                        value={newStepText}
                        onChange={(e) => setNewStepText(e.target.value)}
                        placeholder="Add handbook step…"
                        aria-label="New handbook step"
                        onKeyDown={(e) => {
                          if (e.key === "Enter") { e.preventDefault(); handleAddHandbookItem("handbook-step"); }
                        }}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={itemBusy || !newStepText.trim()}
                        onClick={() => handleAddHandbookItem("handbook-step")}
                        data-action="add-handbook-step"
                      >
                        <Plus size={13} />
                      </Button>
                    </div>

                    <div className="roles-hb-head mt-3">
                      <span className="mono text-[10px] uppercase tracking-[0.14em]">
                        <ListChecks size={11} className="inline mr-1" /> Self-checks ({editingRole.checkCount ?? hbChecks.length})
                      </span>
                      {editingRole.inheritedCheckCount > 0 && (
                        <span className="roles-inherited-tag mono">+{editingRole.inheritedCheckCount} base (Coder)</span>
                      )}
                    </div>
                    <div className="roles-hb-list">
                      {hbChecks.length === 0 && (
                        <div className="roles-hb-empty mono">
                          {editingRole.inheritedCheckCount > 0
                            ? "Inherits " + editingRole.inheritedCheckCount + " base code checks from Coder. Add role-specific checks below."
                            : "No checks yet"}
                        </div>
                      )}
                      {hbChecks.map((it) => (
                        <div key={it.id} className="roles-hb-row">
                          <span className="roles-hb-text">{it.text}</span>
                          <button
                            type="button"
                            className="tm-del"
                            onClick={() => handleDeleteHandbookItem(it.id)}
                            disabled={itemBusy}
                            aria-label="Delete check"
                            title="Delete check"
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      ))}
                    </div>
                    <div className="roles-hb-add">
                      <Input
                        value={newCheckText}
                        onChange={(e) => setNewCheckText(e.target.value)}
                        placeholder="Add self-check…"
                        aria-label="New self-check"
                        onKeyDown={(e) => {
                          if (e.key === "Enter") { e.preventDefault(); handleAddHandbookItem("check"); }
                        }}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={itemBusy || !newCheckText.trim()}
                        onClick={() => handleAddHandbookItem("check")}
                        data-action="add-role-check"
                      >
                        <Plus size={13} />
                      </Button>
                    </div>
                  </>
                )}
              </div>
            )}
          </form>
        </DrawerShell>
      )}
    </div>
  );
}

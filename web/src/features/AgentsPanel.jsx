import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Bot, Pause, Play, Plus, Settings , Radio } from "lucide-react";
import {
  api, createLocalAgent, deleteLocalAgent, listRoles, localAgents as fetchLocalAgents, localStatus,
  setLocalAdapter, updateLocalAgent,
} from "../api.js";
import { ago, fmtCost, fmtDur, fmtNum, statusColor } from "../App.jsx";
import { pushToast } from "../toast.js";
import {
  Badge, Button, ConfirmDeleteButton, DrawerShell, Input, PageHeader, EmptyState, Select, Textarea, Toggle,
} from "../ui/index.js";

let pendingAddAgent = false;
export function requestAddAgent() {
  pendingAddAgent = true;
}

function clearAddAgentRequest() {
  pendingAddAgent = false;
  try { sessionStorage.removeItem("swarm.addAgent"); } catch { /* ignore */ }
}

const ADAPTER_OPTIONS = [
  { value: "auto", label: "Auto (Paperclip → Local → Demo)" },
  { value: "local", label: "Local CLI" },
  { value: "paperclip", label: "Paperclip" },
  { value: "demo", label: "Demo sandbox" },
];

const CLI_OPTIONS = [
  { value: "grok", label: "grok" },
  { value: "claude", label: "claude" },
  { value: "codex", label: "codex" },
  { value: "custom", label: "custom command" },
];

const EMPTY_FORM = {
  name: "",
  role: "coder",
  cli: "grok",
  customCommand: "",
  repoPath: "",
  baseBranch: "HEAD",
  model: "",
  systemPrompt: "",
  enabled: true,
};

function initials(name) {
  const parts = String(name || "A").trim().split(/[\s_-]+/).filter(Boolean);
  if (!parts.length) return "A";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function badgeVariant(st) {
  if (st === "running" || st === "in_progress") return "running";
  if (st === "idle" || st === "active" || st === "succeeded" || st === "done") return "idle";
  if (st === "stuck" || st === "waiting" || st === "queued") return "stuck";
  if (st === "error" || st === "failed") return "error";
  return "paused";
}

function UsageBar({ label, rightText, pct, warn = false, bad = false }) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
  return (
    <div className="agent-meter">
      <div className="agent-meter-head">
        <span>{label}</span>
        <span className="mono">{rightText}</span>
      </div>
      <div className="agent-meter-track">
        <div
          className={"agent-meter-fill" + (bad ? " is-bad" : warn ? " is-warn" : "")}
          style={{ width: clamped + "%" }}
        />
      </div>
    </div>
  );
}

function AgentDrawer({ mode, agent, localConfig, runs, container, onClose, onSaved, onSelectRun }) {
  const isNew = mode === "create";
  const [tab, setTab] = useState(isNew ? "runtime" : "limits");
  const [daily, setDaily] = useState(agent?.budget?.dailyUsd ?? "");
  const [monthly, setMonthly] = useState(agent?.budget?.monthlyUsd ?? "");
  const [capBusy, setCapBusy] = useState(false);

  const [form, setForm] = useState(() => (localConfig ? {
    name: localConfig.name || "",
    role: localConfig.role || "engineer",
    cli: localConfig.cli || "grok",
    customCommand: localConfig.customCommand || "",
    repoPath: localConfig.repoPath || "",
    baseBranch: localConfig.baseBranch || "HEAD",
    model: localConfig.model || "",
    systemPrompt: localConfig.systemPrompt || "",
    enabled: localConfig.enabled !== false,
  } : { ...EMPTY_FORM }));
  const [rtBusy, setRtBusy] = useState(false);
  const [roles, setRoles] = useState([]);
  useEffect(() => { listRoles().then((r) => setRoles(r?.roles || [])).catch(() => {}); }, []);
  const [err, setErr] = useState("");

  useEffect(() => {
    setDaily(agent?.budget?.dailyUsd ?? "");
    setMonthly(agent?.budget?.monthlyUsd ?? "");
    if (localConfig) {
      setForm({
        name: localConfig.name || "",
        role: localConfig.role || "engineer",
        cli: localConfig.cli || "grok",
        customCommand: localConfig.customCommand || "",
        repoPath: localConfig.repoPath || "",
        baseBranch: localConfig.baseBranch || "HEAD",
        model: localConfig.model || "",
        systemPrompt: localConfig.systemPrompt || "",
        enabled: localConfig.enabled !== false,
      });
    } else if (isNew) {
      setForm({ ...EMPTY_FORM });
    }
    setErr("");
  }, [agent?.id, localConfig?.id, isNew]);

  const setField = (k) => (e) => setForm((prev) => ({ ...prev, [k]: e.target.value }));

  const saveCaps = async () => {
    if (!agent?.id) return;
    const dVal = daily === "" ? null : Number(daily);
    const mVal = monthly === "" ? null : Number(monthly);
    if ((dVal != null && (!Number.isFinite(dVal) || dVal < 0)) || (mVal != null && (!Number.isFinite(mVal) || mVal < 0))) {
      pushToast({ ok: false, text: "Enter a positive USD amount or leave empty" });
      return;
    }
    setCapBusy(true);
    try {
      await api("/api/budgets/" + encodeURIComponent(agent.id), {
        method: "PUT",
        body: JSON.stringify({ dailyUsd: dVal, monthlyUsd: mVal }),
      });
      pushToast({ ok: true, text: "Saved caps for " + agent.name });
      onSaved?.();
    } catch (e) {
      pushToast({ ok: false, text: e.message || "Could not save caps" });
    } finally {
      setCapBusy(false);
    }
  };

  const saveRuntime = async () => {
    setRtBusy(true);
    setErr("");
    try {
      const payload = {
        name: form.name,
        role: form.role,
        cli: form.cli,
        customCommand: form.cli === "custom" ? form.customCommand : "",
        repoPath: form.repoPath,
        baseBranch: form.baseBranch,
        model: form.model,
        systemPrompt: form.systemPrompt,
        enabled: form.enabled,
      };
      if (isNew) {
        await createLocalAgent(payload);
        pushToast({ ok: true, text: "Agent created" });
        onSaved?.();
        onClose();
      } else if (localConfig?.id) {
        await updateLocalAgent(localConfig.id, payload);
        pushToast({ ok: true, text: "Agent runtime saved" });
        onSaved?.();
      }
    } catch (e) {
      setErr(e.message || "Could not save agent");
      pushToast({ ok: false, text: e.message });
    } finally {
      setRtBusy(false);
    }
  };

  const removeAgent = async () => {
    if (!localConfig?.id) return;
    try {
      await deleteLocalAgent(localConfig.id);
      pushToast({ ok: true, text: "Agent deleted" });
      onSaved?.();
      onClose();
    } catch (e) {
      pushToast({ ok: false, text: e.message || "Could not delete agent" });
    }
  };

  const budget = agent?.budget || {};
  const spentToday = budget.spentTodayCents ?? budget.dailySpentCents ?? 0;
  const spentMonth = budget.spentMonthCents ?? budget.monthlySpentCents ?? 0;
  const dailyPct = budget.dailyUsd > 0 ? (spentToday / (budget.dailyUsd * 100)) * 100 : 0;
  const monthlyPct = budget.monthlyUsd > 0 ? (spentMonth / (budget.monthlyUsd * 100)) * 100 : 0;

  return (
    <DrawerShell
      size="lg"
      open
      onClose={onClose}
      icon={<Bot size={16} strokeWidth={1.75} />}
      title={isNew ? "Add Local Agent" : (agent?.name || localConfig?.name || "Agent")}
      subtitle={isNew ? "Configure CLI runner and worktree defaults" : ([agent?.role || localConfig?.role, localConfig?.cli].filter(Boolean).join(" · ") || "Agent settings")}
      label="Agent configuration"
      size="md"
      container={container}
    >
      <div className="space-y-4">
        {!isNew && (
          <div className="flex items-center gap-1 border-b border-white/[0.08] pb-2">
            {[
              { id: "limits", label: "Limits" },
              { id: "runtime", label: "Runtime" },
              { id: "runs", label: "Runs (" + runs.length + ")" },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={"agent-drawer-tab mono" + (tab === t.id ? " is-on" : "")}
                data-agent-drawer-tab={t.id}
              >
                {t.label}
              </button>
            ))}
          </div>
        )}

        {!isNew && tab === "limits" && (
          <section className="glass p-3.5 space-y-3">
            <div className="mono text-[10px] uppercase tracking-[0.22em] text-accent">Spend Caps &amp; Usage</div>
            <div className="grid grid-cols-2 gap-2.5">
              <label className="block text-xs text-white/60">Daily cap (USD)
                <Input type="number" min="0" step="0.5" value={daily} onChange={(e) => setDaily(e.target.value)} placeholder="no cap" className="mt-1 mono" />
              </label>
              <label className="block text-xs text-white/60">Monthly cap (USD)
                <Input type="number" min="0" step="1" value={monthly} onChange={(e) => setMonthly(e.target.value)} placeholder="no cap" className="mt-1 mono" />
              </label>
            </div>
            {budget.dailyUsd > 0 && (
              <UsageBar
                label="Daily spend"
                rightText={fmtCost(spentToday) + " / $" + budget.dailyUsd}
                pct={dailyPct}
                warn={dailyPct >= 80}
                bad={dailyPct >= 100}
              />
            )}
            {budget.monthlyUsd > 0 && (
              <UsageBar
                label="Monthly spend"
                rightText={fmtCost(spentMonth) + " / $" + budget.monthlyUsd}
                pct={monthlyPct}
                warn={monthlyPct >= 80}
                bad={monthlyPct >= 100}
              />
            )}
            <div className="mono text-[10px] text-white/40">
              Empty clears a cap · warns at 80% / 100%.
            </div>
            <Button variant="primary" size="sm" onClick={saveCaps} disabled={capBusy}>
              {capBusy ? "Saving…" : "Save caps"}
            </Button>
          </section>
        )}

        {(isNew || tab === "runtime") && (
          <section className="glass p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="mono text-[10px] uppercase tracking-[0.22em] text-accent">CLI &amp; Runtime</div>
              {!isNew && localConfig && (
                <Toggle
                  id={"drawer-local-on-" + localConfig.id}
                  checked={form.enabled}
                  onCheckedChange={(on) => setForm((prev) => ({ ...prev, enabled: on }))}
                  label="Enabled"
                  ariaLabel={form.enabled ? "Agent enabled" : "Agent disabled"}
                />
              )}
            </div>
            {!isNew && !localConfig ? (
              <p className="text-xs text-white/50">This agent is managed by the active external adapter and has no local CLI profile to edit.</p>
            ) : (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <label className="block text-xs text-white/60">Name
                    <Input value={form.name} onChange={setField("name")} placeholder="Frontend" className="mt-1" />
                  </label>
                  <label className="block text-xs text-white/60">Role
                    <div className="mt-1">
                      <Select
                        ariaLabel="Agent role"
                        value={form.role || "coder"}
                        onValueChange={(role) => setForm((prev) => ({ ...prev, role }))}
                        options={(() => {
                          const cur = form.role || "coder";
                          const opts = roles.map((r) => ({ value: r.id, label: r.name + " · " + r.baseType }));
                          if (cur && !opts.some((o) => o.value === cur)) opts.unshift({ value: cur, label: cur });
                          return opts.length ? opts : [{ value: cur, label: cur }];
                        })()}
                      />
                    </div>
                  </label>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <label className="block text-xs text-white/60">CLI
                    <div className="mt-1">
                      <Select ariaLabel="CLI binary" value={form.cli} onValueChange={(cli) => setForm((prev) => ({ ...prev, cli }))} options={CLI_OPTIONS} />
                    </div>
                  </label>
                  <label className="block text-xs text-white/60">Model
                    <Input value={form.model} onChange={setField("model")} placeholder="default / optional" className="mt-1 mono" />
                  </label>
                </div>
                {form.cli === "custom" && (
                  <label className="block text-xs text-white/60">Custom command
                    <Input value={form.customCommand} onChange={setField("customCommand")} placeholder='/bin/echo {{prompt}}' className="mt-1 mono" />
                    <span className="block text-[10px] text-white/35 mt-1">Placeholders: {"{{prompt}}"} {"{{cwd}}"} {"{{model}}"}</span>
                  </label>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] gap-2.5">
                  <label className="block text-xs text-white/60">Repo path
                    <Input value={form.repoPath} onChange={setField("repoPath")} placeholder="/data/repos/project" className="mt-1 mono" />
                  </label>
                  <label className="block text-xs text-white/60">Base branch
                    <Input value={form.baseBranch} onChange={setField("baseBranch")} placeholder="origin/main" className="mt-1 mono" />
                  </label>
                </div>
                <label className="block text-xs text-white/60">System prompt
                  <Textarea value={form.systemPrompt} onChange={setField("systemPrompt")} rows={3} placeholder="Optional instructions prepended to every run" className="mt-1" />
                </label>
                {err && <div className="mono text-[11px] text-red-400">{err}</div>}
                <div className="flex items-center justify-between gap-2 pt-1">
                  <Button variant="primary" size="sm" onClick={saveRuntime} disabled={rtBusy}>
                    {rtBusy ? "Saving…" : (isNew ? "Create agent" : "Save runtime")}
                  </Button>
                  {!isNew && localConfig && (
                    <ConfirmDeleteButton onConfirm={removeAgent} label="Delete" confirmLabel="Confirm?" tooltip="Delete local agent" />
                  )}
                </div>
              </>
            )}
          </section>
        )}

        {!isNew && tab === "runs" && (
          <section className="glass p-3.5 space-y-2">
            <div className="mono text-[10px] uppercase tracking-[0.22em] text-accent">Recent Runs</div>
            {runs.length === 0 ? (
              <div className="text-xs text-white/40 py-2">No runs recorded for this agent yet.</div>
            ) : (
              <div className="divide-y divide-white/[0.06]">
                {runs.slice(0, 12).map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => onSelectRun?.(r.id)}
                    className="w-full py-2 flex items-center justify-between gap-2 text-left hover:bg-white/[0.03] px-1.5 -mx-1.5 rounded transition"
                  >
                    <div className="min-w-0">
                      <div className="text-xs text-white/85 truncate"><span title={r.id}>{r.issueTitle || r.summary || r.title || r.invocationSource || r.id}</span>{(r.issueTitle || r.summary) && <span className="text-white/35"> · {r.id}</span>}</div>
                      <div className="mono text-[10px] text-white/40 mt-0.5">
                        {ago(r.startedAt || r.createdAt)} · {fmtDur(r.startedAt || r.createdAt, r.finishedAt)}
                      </div>
                    </div>
                    <Badge variant={badgeVariant(r.status)}>{r.status}</Badge>
                  </button>
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </DrawerShell>
  );
}

// Agents and Roles share this header. Keep its last known state across remounts.
let cachedHeaderStatus = null;
const headerListeners = new Set();

function updateHeaderStatus(next) {
  cachedHeaderStatus = next;
  headerListeners.forEach((listener) => listener());
}
function subscribeHeaderStatus(listener) {
  headerListeners.add(listener);
  return () => headerListeners.delete(listener);
}
const getHeaderStatus = () => cachedHeaderStatus;
let headerChanges = 0;
let statusSeq = 0;
let statusAbort = null;

export function AgentsPageHeader({ onAddAgent }) {
  const status = useSyncExternalStore(subscribeHeaderStatus, getHeaderStatus, getHeaderStatus);

  const loadStatus = useCallback(async () => {
    statusAbort?.abort();
    const controller = new AbortController();
    statusAbort = controller;
    const requestId = ++statusSeq;
    const changes = headerChanges;
    try {
      const next = await localStatus({ signal: controller.signal });
      if (requestId !== statusSeq || controller.signal.aborted) return;
      if (changes !== headerChanges) {
        // Keep detection data without undoing an adapter change made during this request.
        if (next?.detected) updateHeaderStatus({ ...(cachedHeaderStatus || {}), detected: next.detected });
        return;
      }
      if (next || !cachedHeaderStatus) updateHeaderStatus(next);
    } catch (err) {
      if (requestId !== statusSeq || controller.signal.aborted || err?.name === "AbortError") return;
    }
  }, []);
  useEffect(() => { loadStatus(); }, [loadStatus]);

  const onAdapterMode = async (mode) => {
    try {
      const next = await setLocalAdapter(mode);
      headerChanges++;
      updateHeaderStatus({ ...(cachedHeaderStatus || {}), configured: next.configured, adapter: next.adapter });
      if (!cachedHeaderStatus?.detected) loadStatus();
      pushToast({ ok: true, text: "Adapter: " + (next.adapter?.label || mode) });
    } catch (e) {
      pushToast({ ok: false, text: e.message });
    }
  };

  const detected = status?.detected || {};
  return (
    <PageHeader
      icon={Bot}
      title="Agents"
      subtitle="Command-line agents, their defaults, and spend caps"
      actions={<>
        <div className="cli-pills" aria-label="Detected CLIs">
          {["grok", "claude", "codex"].map((id) => {
            const row = detected[id];
            const on = Boolean(row?.available);
            return <span key={id} className="cli-pill" data-on={on ? "1" : "0"} title={on ? [row.path, row.version].filter(Boolean).join(" · ") : id + " not found"}>{id}</span>;
          })}
        </div>
        <div className="w-[210px]">
          <Select ariaLabel="Active adapter" value={status?.configured || "auto"} onValueChange={onAdapterMode} options={ADAPTER_OPTIONS} />
        </div>
        <Button variant="primary" size="md" onClick={onAddAgent} data-action="add-agent">
          <Plus size={14} /> Add agent
        </Button>
      </>}
    />
  );
}

export default function AgentsPanel({ subnav = null, state, setSelected, container }) {
  const [localAgentsList, setLocalAgentsList] = useState([]);
  const [drawer, setDrawer] = useState(null);
  const [actionBusy, setActionBusy] = useState({});

  const loadLocal = useCallback(async () => {
    try {
      const list = await fetchLocalAgents().catch(() => ({ agents: [] }));
      setLocalAgentsList(list.agents || []);
    } catch {}
  }, []);

  useEffect(() => { loadLocal(); }, [loadLocal]);
  useEffect(() => {
    let requested = pendingAddAgent;
    if (!requested) {
      try { requested = sessionStorage.getItem("swarm.addAgent") === "1"; } catch { requested = false; }
    }
    clearAddAgentRequest();
    if (requested) setDrawer({ mode: "create" });
    return () => clearAddAgentRequest();
  }, []);

  const controlAgent = async (agent, action) => {
    setActionBusy((prev) => ({ ...prev, [agent.id]: action }));
    try {
      await api("/api/control/agents/" + encodeURIComponent(agent.id) + "/" + action, { method: "POST", body: "{}" });
      pushToast({ ok: true, text: agent.name + " · " + action });
    } catch (e) {
      pushToast({ ok: false, text: e.message || ("Could not " + action + " agent") });
    } finally {
      setActionBusy((prev) => ({ ...prev, [agent.id]: null }));
    }
  };

  const merged = useMemo(() => {
    const stateAgents = state?.agents || [];
    const localById = new Map(localAgentsList.map((a) => [a.id, a]));
    const seen = new Set();
    const rows = [];
    for (const a of stateAgents) {
      seen.add(a.id);
      rows.push({ agent: a, local: localById.get(a.id) || null });
    }
    for (const la of localAgentsList) {
      if (seen.has(la.id)) continue;
      rows.push({
        agent: {
          id: la.id,
          name: la.name,
          role: la.role || "engineer",
          status: la.enabled === false ? "paused" : "idle",
          tokens: { input: 0, output: 0, cached: 0 },
          costCents: 0,
          budget: null,
        },
        local: la,
      });
    }
    return rows;
  }, [state?.agents, localAgentsList]);

  const runsByAgent = useMemo(() => {
    const map = new Map();
    for (const r of state?.runs || []) {
      if (!r.agentId) continue;
      if (!map.has(r.agentId)) map.set(r.agentId, []);
      map.get(r.agentId).push(r);
    }
    return map;
  }, [state?.runs]);

  const dayAgo = Date.now() - 86400000;
  const maxTokens = Math.max(1, ...merged.map(({ agent }) => (agent.tokens?.input || 0) + (agent.tokens?.output || 0) + (agent.tokens?.cached || 0)));
  const activeDrawerRow = drawer?.mode === "edit" ? merged.find((r) => r.agent.id === drawer.id) : null;

  return (
    <div className="pb-view scroll-thin page-shell" data-agents-panel="1">
    <div className="pb-view-inner page-shell-inner">
      <AgentsPageHeader onAddAgent={() => setDrawer({ mode: "create" })} />
      {subnav}

      {merged.length === 0 ? (
        <EmptyState icon={Bot} title="No agents configured" action={<Button variant="primary" size="md" onClick={() => setDrawer({ mode: "create" })}><Plus size={14} /> Add agent</Button>}>
          Add a command-line agent to start running tasks and missions.
        </EmptyState>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
          {merged.map(({ agent, local }) => {
            const totalTok = (agent.tokens?.input || 0) + (agent.tokens?.output || 0) + (agent.tokens?.cached || 0);
            const agentRuns = runsByAgent.get(agent.id) || [];
            const runs24h = agentRuns.filter((r) => new Date(r.createdAt || r.startedAt || 0).getTime() > dayAgo).length;
            const budget = agent.budget || {};
            const spentToday = budget.spentTodayCents ?? budget.dailySpentCents ?? 0;
            const spentMonth = budget.spentMonthCents ?? budget.monthlySpentCents ?? 0;
            const hasDailyCap = budget.dailyUsd != null && budget.dailyUsd > 0;
            const hasMonthlyCap = budget.monthlyUsd != null && budget.monthlyUsd > 0;
            const dailyPct = hasDailyCap ? (spentToday / (budget.dailyUsd * 100)) * 100 : 0;
            const monthlyPct = hasMonthlyCap ? (spentMonth / (budget.monthlyUsd * 100)) * 100 : 0;
            const isSelected = drawer?.mode === "edit" && drawer.id === agent.id;
            const busyAct = actionBusy[agent.id];
            const activeRunId = agent.activeRunId || agentRuns.find((r) => ["running", "queued", "starting", "stuck"].includes(r.status))?.id || null;

            return (
              <div
                key={agent.id}
                className={"glass agent-card-v2 p-4 flex flex-col gap-3" + (isSelected ? " is-selected" : "")}
                data-agent-card={agent.id}
              >
                <div className="flex items-start justify-between gap-2 min-w-0">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="work-grid-avatar mono shrink-0">{initials(agent.name)}</span>
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-[var(--text)] truncate">{agent.name}</div>
                      <div className="mono text-[10px] text-white/45 truncate">{agent.role || "agent"}</div>
                    </div>
                  </div>
                  <Badge variant={badgeVariant(agent.status)} dot>{agent.status || "idle"}</Badge>
                </div>

                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="min-w-0">
                    <div className="mono text-[9px] uppercase tracking-wider text-white/40">CLI / Model</div>
                    <div className="mono text-[11px] text-white/85 truncate mt-0.5">
                      {(local?.cli || agent.adapterType || "cli") + (local?.model ? " · " + local.model : " · default")}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="mono text-[9px] uppercase tracking-wider text-white/40">Repo / Branch</div>
                    <div className="mono text-[11px] text-white/85 truncate mt-0.5" title={local?.repoPath || ""}>
                      {local?.repoPath ? local.repoPath.split("/").filter(Boolean).pop() : "—"}
                      {local?.baseBranch ? " · " + local.baseBranch : ""}
                    </div>
                  </div>
                </div>

                <div className="space-y-2 pt-1">
                  {hasDailyCap ? (
                    <UsageBar
                      label="Daily spend"
                      rightText={fmtCost(spentToday) + " / $" + budget.dailyUsd}
                      pct={dailyPct}
                      warn={dailyPct >= 80}
                      bad={dailyPct >= 100}
                    />
                  ) : (
                    <UsageBar
                      label="Tokens (relative)"
                      rightText={fmtNum(totalTok) + " tok · " + fmtCost(agent.costCents || 0)}
                      pct={totalTok > 0 ? Math.max(4, (totalTok / maxTokens) * 100) : 0}
                    />
                  )}
                  {hasMonthlyCap ? (
                    <UsageBar
                      label="Monthly spend"
                      rightText={fmtCost(spentMonth) + " / $" + budget.monthlyUsd}
                      pct={monthlyPct}
                      warn={monthlyPct >= 80}
                      bad={monthlyPct >= 100}
                    />
                  ) : (
                    <div className="flex items-center justify-between mono text-[10px] text-white/45">
                      <span>Runs (24h / total)</span>
                      <span className="text-white/75">{runs24h} / {agentRuns.length}</span>
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between gap-2 pt-2 border-t border-white/[0.06] mt-auto">
                  <div className="flex items-center gap-1.5">
                    {activeRunId && (
                      <Button
                        variant="primary"
                        size="sm"
                        data-action="open-live-log"
                        onClick={() => setSelected?.({ kind: "run", id: activeRunId, tab: "console" })}
                      >
                        <Radio size={12} /> Live
                      </Button>
                    )}
                    {state?.controlEnabled && (
                      <>
                        <Button variant="ghost" size="sm" disabled={Boolean(busyAct)} onClick={() => controlAgent(agent, "wake")}>
                          <Play size={12} /> Wake
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={Boolean(busyAct)}
                          onClick={() => controlAgent(agent, agent.status === "paused" ? "resume" : "pause")}
                        >
                          <Pause size={12} /> {agent.status === "paused" ? "Resume" : "Pause"}
                        </Button>
                      </>
                    )}
                  </div>
                  <Button
                    variant={isSelected ? "primary" : "secondary"}
                    size="sm"
                    onClick={() => setDrawer({ mode: "edit", id: agent.id })}
                    data-action={"configure-agent-" + agent.id}
                  >
                    <Settings size={12} /> Configure
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {drawer && (
        <AgentDrawer
          mode={drawer.mode}
          agent={activeDrawerRow?.agent || null}
          localConfig={activeDrawerRow?.local || null}
          runs={activeDrawerRow ? (runsByAgent.get(activeDrawerRow.agent.id) || []) : []}
          container={container}
          onClose={() => { clearAddAgentRequest(); setDrawer(null); }}
          onSaved={loadLocal}
          onSelectRun={(runId) => { setDrawer(null); setSelected?.({ kind: "run", id: runId }); }}
        />
      )}
    </div>
    </div>
  );
}

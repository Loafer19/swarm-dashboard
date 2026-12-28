import React, { useEffect, useRef, useState } from "react";
import { api, createLocalAgent, deleteLocalAgent, localAgents, localStatus, setLocalAdapter, updateLocalAgent } from "../api.js";
import { pushToast } from "../toast.js";
import { Settings } from "lucide-react";
import { Button, DrawerShell, Input, Select, Textarea, Toggle } from "../ui/index.js";
import { PLUGINS } from "../plugins.js";

const DEFAULT_ALERTS = {
  stuck: true,
  failed: true,
  budget: true,
  attention: true,
  completions: true,
  progress: true,
  gates: true,
  eveningDigest: false,
};

const ALERTS = [
  { id: "stuck", label: "Stuck tasks" },
  { id: "failed", label: "Failed runs" },
  { id: "budget", label: "Budget caps" },
  { id: "attention", label: "Approvals & errors" },
  { id: "completions", label: "Completions" },
  { id: "progress", label: "Live progress cards" },
  { id: "gates", label: "Playbook gates" },
  { id: "eveningDigest", label: "Evening digest (21:00)" },
];

const CLI_OPTIONS = [
  { value: "grok", label: "grok" },
  { value: "claude", label: "claude" },
  { value: "codex", label: "codex" },
  { value: "custom", label: "custom" },
];

const ADAPTER_OPTIONS = [
  { value: "auto", label: "Auto" },
  { value: "paperclip", label: "Paperclip" },
  { value: "local", label: "Local CLI" },
  { value: "demo", label: "Demo" },
];

const EMPTY_AGENT = { name: "", role: "", cli: "grok", customCommand: "", repoPath: "", baseBranch: "", model: "", systemPrompt: "", enabled: true };

function LocalRunner() {
  const [status, setStatus] = useState(null);
  const [agents, setAgents] = useState([]);
  const [form, setForm] = useState(EMPTY_AGENT);
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const load = () => Promise.all([localStatus(), localAgents()]).then(([next, list]) => {
    setStatus(next);
    setAgents(list.agents || []);
  }).catch((e) => setErr(e.message || "could not load local agents"));

  useEffect(() => { load(); }, []);

  const setField = (key) => (event) => setForm((prev) => ({ ...prev, [key]: event.target.value }));

  const onMode = async (mode) => {
    setBusy(true);
    setErr("");
    try {
      await setLocalAdapter(mode);
      await load();
      pushToast({ ok: true, text: "adapter set to " + mode });
    } catch (e) {
      setErr(e.message || "could not switch adapter");
      pushToast({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const edit = (agent) => {
    setEditing(agent.id);
    setForm({
      name: agent.name || "",
      role: agent.role || "",
      cli: agent.cli || "grok",
      customCommand: agent.customCommand || "",
      repoPath: agent.repoPath || "",
      baseBranch: agent.baseBranch || "",
      model: agent.model || "",
      systemPrompt: agent.systemPrompt || "",
      enabled: agent.enabled !== false,
    });
    setErr("");
  };

  const reset = () => { setEditing(null); setForm(EMPTY_AGENT); };

  const save = async () => {
    setBusy(true);
    setErr("");
    const body = {
      name: form.name.trim(),
      role: form.role.trim(),
      cli: form.cli,
      customCommand: form.cli === "custom" ? form.customCommand : form.customCommand,
      repoPath: form.repoPath.trim(),
      baseBranch: form.baseBranch.trim(),
      model: form.model.trim(),
      systemPrompt: form.systemPrompt,
      enabled: form.enabled !== false,
    };
    try {
      if (editing) await updateLocalAgent(editing, body);
      else await createLocalAgent(body);
      reset();
      await load();
      pushToast({ ok: true, text: editing ? "agent updated" : "agent added" });
    } catch (e) {
      setErr(e.message || "could not save agent");
      pushToast({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (agent, enabled) => {
    setErr("");
    try {
      await updateLocalAgent(agent.id, { enabled });
      await load();
    } catch (e) {
      setErr(e.message || "could not update agent");
      pushToast({ ok: false, text: e.message });
    }
  };

  const remove = async (agent) => {
    if (!window.confirm("Delete local agent " + agent.name + "?")) return;
    setErr("");
    try {
      await deleteLocalAgent(agent.id);
      if (editing === agent.id) reset();
      await load();
      pushToast({ ok: true, text: "agent deleted" });
    } catch (e) {
      setErr(e.message || "could not delete agent");
      pushToast({ ok: false, text: e.message });
    }
  };

  const active = status?.adapter;
  const detected = status?.detected || {};

  return (
    <section className="glass p-3 space-y-3" aria-labelledby="settings-local-title">
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <div id="settings-local-title" className="mono text-[10px] uppercase tracking-[0.25em] text-accent">Local Runner / Agents</div>
        <span className="adapter-badge">{active?.label || active?.id || "…"}</span>
      </div>
      <p className="text-[11px] text-white/45">Host CLIs and the agents that run them in an isolated git worktree. You can edit agents in any mode. Auto uses Paperclip when its database is set, then these agents, then the demo sandbox.</p>
      <div className="cli-pills" aria-label="Detected CLIs">
        {["grok", "claude", "codex"].map((id) => {
          const row = detected[id];
          const on = Boolean(row?.available);
          const title = on ? [row.path, row.version].filter(Boolean).join(" · ") : id + " was not found on PATH";
          return <span key={id} className="cli-pill" data-on={on ? "1" : "0"} title={title}>{id}</span>;
        })}
      </div>
      <label className="block text-xs text-white/50">Active adapter
        <div className="mt-1">
          <Select ariaLabel="Active adapter" value={status?.configured || "auto"} onValueChange={onMode} options={ADAPTER_OPTIONS} />
        </div>
      </label>
      <div className="min-w-0">
        {agents.map((agent) => (
          <div key={agent.id} className="local-agent">
            <div className="min-w-0">
              <div className="text-sm text-white/90 truncate">{agent.name}</div>
              <div className="mono text-[10px] text-white/45 truncate" title={agent.repoPath}>{agent.cli}{agent.role ? " · " + agent.role : ""} · {agent.repoPath}</div>
            </div>
            <div className="local-agent-actions">
              <Toggle id={"local-on-" + agent.id} checked={agent.enabled !== false} onCheckedChange={(on) => toggle(agent, on)} label={agent.enabled !== false ? "On" : "Off"} />
              <Button variant="ghost" size="sm" onClick={() => edit(agent)}>Edit</Button>
              <Button variant="danger" size="sm" onClick={() => remove(agent)}>Delete</Button>
            </div>
          </div>
        ))}
        {agents.length === 0 && <div className="text-xs text-white/35 pt-2">No local agents yet.</div>}
      </div>
      <div className="mono text-[10px] uppercase tracking-widest text-white/40">{editing ? "Edit agent" : "Add agent"}</div>
      <label className="block text-xs text-white/50">Name
        <Input value={form.name} onChange={setField("name")} placeholder="Nova" className="mt-1" />
      </label>
      <label className="block text-xs text-white/50">Role
        <Input value={form.role} onChange={setField("role")} placeholder="engineer" className="mt-1" />
      </label>
      <label className="block text-xs text-white/50">CLI
        <div className="mt-1">
          <Select ariaLabel="CLI binary" value={form.cli} onValueChange={(cli) => setForm((prev) => ({ ...prev, cli }))} options={CLI_OPTIONS} />
        </div>
      </label>
      {form.cli === "custom" && (
        <label className="block text-xs text-white/50">Custom command
          <Input value={form.customCommand} onChange={setField("customCommand")} placeholder='/bin/echo {{prompt}}' className="mt-1 mono" />
          <span className="block text-[10px] text-white/35 mt-1">Tokens, not a shell. Placeholders: {"{{prompt}}"} {"{{cwd}}"} {"{{model}}"}</span>
        </label>
      )}
      <label className="block text-xs text-white/50">Repo path
        <Input value={form.repoPath} onChange={setField("repoPath")} placeholder="/home/you/project" className="mt-1 mono" />
      </label>
      <label className="block text-xs text-white/50">Base branch
        <Input value={form.baseBranch} onChange={setField("baseBranch")} placeholder="HEAD" className="mt-1 mono" />
      </label>
      <label className="block text-xs text-white/50">Model
        <Input value={form.model} onChange={setField("model")} placeholder="optional" className="mt-1 mono" />
      </label>
      <label className="block text-xs text-white/50">System prompt
        <Textarea value={form.systemPrompt} onChange={setField("systemPrompt")} rows={3} placeholder="Optional instructions prepended to every run" className="mt-1" />
      </label>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" size="sm" disabled={busy} onClick={save}>{editing ? "Save agent" : "Add agent"}</Button>
        {editing && <Button variant="ghost" size="sm" disabled={busy} onClick={reset}>Cancel</Button>}
      </div>
      {err && <div className="mono text-[10px] text-red-300 break-words">{err}</div>}
    </section>
  );
}


function AgentCapRow({ agent }) {
  const budget = agent?.budget || {};
  const [daily, setDaily] = useState(budget.dailyUsd ?? "");
  const [monthly, setMonthly] = useState(budget.monthlyUsd ?? "");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setDaily(budget.dailyUsd ?? "");
    setMonthly(budget.monthlyUsd ?? "");
  }, [agent?.id, budget.dailyUsd, budget.monthlyUsd]);

  const save = async () => {
    setBusy(true);
    try {
      await api("/api/budgets/" + encodeURIComponent(agent.id), {
        method: "PUT",
        body: JSON.stringify({
          dailyUsd: daily === "" ? null : Number(daily),
          monthlyUsd: monthly === "" ? null : Number(monthly),
        }),
      });
      pushToast({ ok: true, text: "Saved budget for " + agent.name });
    } catch (e) {
      pushToast({ ok: false, text: e.message || "Could not save agent budget" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)_80px_80px_auto] items-center gap-1.5 py-1.5 border-t border-white/[0.06]" data-budget-agent-row={agent.id}>
      <div className="text-xs font-medium truncate" title={agent.name}>{agent.name}</div>
      <Input type="number" min="0" step="0.5" value={daily} onChange={(e) => setDaily(e.target.value)} placeholder="none" aria-label={agent.name + " daily USD cap"} className="h-7 text-xs mono" />
      <Input type="number" min="0" step="1" value={monthly} onChange={(e) => setMonthly(e.target.value)} placeholder="none" aria-label={agent.name + " monthly USD cap"} className="h-7 text-xs mono" />
      <Button variant="secondary" size="sm" disabled={busy} onClick={save}>{busy ? "…" : "Save"}</Button>
    </div>
  );
}

function BudgetsSection({ agents = [], dailyBudgetUsd = null }) {
  const [globalDaily, setGlobalDaily] = useState(dailyBudgetUsd != null ? String(dailyBudgetUsd) : "");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api("/api/budgets").then((d) => {
      if (cancelled) return;
      const c = d?.company || {};
      const v = c.stored ? c.dailyUsd : c.effectiveUsd;
      setGlobalDaily(v != null ? String(v) : "");
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const saveGlobal = async () => {
    if (globalDaily !== "" && (!Number.isFinite(Number(globalDaily)) || Number(globalDaily) < 0)) {
      pushToast({ ok: false, text: "Enter a positive USD amount" });
      return;
    }
    setBusy(true);
    try {
      await api("/api/budgets/company", {
        method: "PUT",
        body: JSON.stringify({ dailyUsd: globalDaily === "" ? null : Number(globalDaily) }),
      });
      pushToast({ ok: true, text: "Global daily budget saved" });
    } catch (e) {
      pushToast({ ok: false, text: e.message || "Could not save daily budget" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3" data-settings-section="budgets">
      <div className="drawer-section-title">Budgets &amp; Spend Caps</div>
      <div className="flex items-end gap-2">
        <label className="flex-1 min-w-0">
          <div className="mono text-[10px] text-white/50 mb-1">Global Daily Budget (USD)</div>
          <Input type="number" min="0" step="1" value={globalDaily} onChange={(e) => setGlobalDaily(e.target.value)} placeholder="unset" aria-label="Global Daily Budget USD" />
        </label>
        <Button variant="primary" size="md" disabled={busy} onClick={saveGlobal} data-action="save-global-budget">{busy ? "…" : "Save"}</Button>
      </div>
      {agents.length > 0 && (
        <div className="pt-1">
          <div className="grid grid-cols-[minmax(0,1fr)_80px_80px_auto] items-center gap-1.5 pb-1 mono text-[10px] uppercase tracking-wider text-white/45">
            <span>Agent</span>
            <span>Daily $</span>
            <span>Month $</span>
            <span className="w-[46px]" />
          </div>
          <div>
            {agents.map((a) => <AgentCapRow key={a.id} agent={a} />)}
          </div>
        </div>
      )}
      <div className="mono text-[10px] text-white/40">Empty clears a cap · warns at 80% / 100%.</div>
    </div>
  );
}

export default function SettingsDrawer({ onClose, container, plugins = {}, onTogglePlugin, focus, notifyOn = false, notifyErr = "", onToggleNotify, agents = [], dailyBudgetUsd = null }) {
  const pluginsRef = useRef(null);
  const budgetsRef = useRef(null);
  const [pluginErr, setPluginErr] = useState("");
  useEffect(() => {
    if (focus === "plugins") setTimeout(() => pluginsRef.current?.scrollIntoView({ block: "start", behavior: "smooth" }), 60);
    if (focus === "budgets") setTimeout(() => budgetsRef.current?.scrollIntoView({ block: "start", behavior: "smooth" }), 60);
  }, [focus]);
  const onPlugin = async (id, on) => {
    setPluginErr("");
    try { await onTogglePlugin?.(id, on); } catch (e) { setPluginErr(e.message || "could not save plugin"); }
  };
  const [status, setStatus] = useState(null);
  const [token, setToken] = useState("");
  const [chatId, setChatId] = useState("");
  const [secret, setSecret] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [alerts, setAlerts] = useState(DEFAULT_ALERTS);
  const [minCompletionMinutes, setMinCompletionMinutes] = useState("2");
  const [minCompletionCost, setMinCompletionCost] = useState("0.25");
  const [busy, setBusy] = useState(false);

  const load = () => api("/api/telegram/config").then((s) => {
    setStatus(s);
    setChatId(s.chatId || "");
    setEnabled(s.enabled !== false);
    setAlerts({ ...DEFAULT_ALERTS, ...(s.alerts || {}) });
    if (s.minCompletionMinutes != null) setMinCompletionMinutes(String(s.minCompletionMinutes));
    if (s.minCompletionCost != null) setMinCompletionCost(String(s.minCompletionCost));
  }).catch((e) => setStatus({ configured: false, lastError: e.message }));

  useEffect(() => { load(); }, []);

  const save = async () => {
    setBusy(true);
    try {
      const body = {
        chatId,
        enabled,
        alerts,
        minCompletionMinutes: Number(minCompletionMinutes),
        minCompletionCost: Number(minCompletionCost),
      };
      if (token) body.token = token;
      if (secret) body.secret = secret;
      const next = await api("/api/telegram/config", { method: "PUT", body: JSON.stringify(body) });
      setStatus(next);
      setToken("");
      setSecret("");
      pushToast({ ok: true, text: "telegram settings saved" });
    } catch (e) {
      pushToast({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };
  const unmute = async () => {
    setBusy(true);
    try {
      const next = await api("/api/telegram/config", { method: "PUT", body: JSON.stringify({ mutedUntil: null }) });
      setStatus(next);
      pushToast({ ok: true, text: "telegram unmuted" });
    } catch (e) {
      pushToast({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };
  const clearToken = async () => {
    setBusy(true);
    try {
      const next = await api("/api/telegram/config", { method: "PUT", body: JSON.stringify({ token: "" }) });
      setStatus(next);
      setToken("");
      pushToast({ ok: true, text: "token cleared" });
    } catch (e) {
      pushToast({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };
  const test = async () => {
    setBusy(true);
    try {
      const next = await api("/api/telegram/test", { method: "POST", body: "{}" });
      setStatus(next);
      pushToast({ ok: true, text: "test message sent" });
    } catch (e) {
      pushToast({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const isMuted = Boolean(status?.mutedUntil && Number(status.mutedUntil) > Date.now());
  const mutedLabel = isMuted
    ? new Date(status.mutedUntil).toLocaleTimeString("en-GB", { timeZone: "Europe/Kyiv", hour: "2-digit", minute: "2-digit", hour12: false }) + " Kyiv"
    : "";

  return (
    <DrawerShell open onClose={onClose} icon={<Settings size={16} strokeWidth={1.75} />} title="Settings" subtitle="Dashboard, alerts & integrations" label="Settings" size="md" container={container} onOpenAutoFocus={(e) => { e.preventDefault(); e.currentTarget?.focus?.({ preventScroll: true }); }}>
      <div className="space-y-4">
        <section ref={pluginsRef} id="settings-plugins" aria-labelledby="settings-plugins-title" className="glass p-3">
          <div id="settings-plugins-title" className="mono text-[10px] uppercase tracking-[0.25em] text-accent">Plugins</div>
          <p className="text-[11px] text-white/45 mt-1">Optional views and tools. Saved on the server, so the choice follows you across devices. Changes apply instantly.</p>
          <div className="mt-1">
            {PLUGINS.map((pl) => {
              const on = plugins[pl.id] ?? pl.defaultEnabled;
              return (
                <div key={pl.id} className="plugin-row" data-plugin={pl.id}>
                  <div className="min-w-0">
                    <div className="text-sm text-white/90 flex items-center gap-2 flex-wrap">{pl.title}<span className="mono text-[9px] uppercase tracking-wider text-white/35 border border-white/10 rounded px-1">{pl.defaultEnabled ? "on" : "off"} by default</span></div>
                    <div className="text-[11px] text-white/45 mt-0.5">{pl.description}</div>
                  </div>
                  <Toggle id={"plugin-" + pl.id} checked={!!on} onCheckedChange={(next) => onPlugin(pl.id, next)} label={<span className="sr-only">{pl.title}</span>} />
                </div>
              );
            })}
          </div>
          {pluginErr && <div className="mono text-[10px] text-red-300 mt-1">{pluginErr}</div>}
        </section>
        <LocalRunner />
        {onToggleNotify && (
          <section className="glass p-3 space-y-2" aria-labelledby="settings-alerts-title">
            <div id="settings-alerts-title" className="mono text-[10px] uppercase tracking-[0.25em] text-accent">Browser alerts</div>
            <p className="text-[11px] text-white/45">Desktop notifications when approvals, playbook gates, or failed/stuck runs need attention.</p>
            <Toggle id="browser-alerts" checked={!!notifyOn} onCheckedChange={() => onToggleNotify()} label={notifyOn ? "Browser alerts enabled" : "Enable browser alerts"} />
            {notifyErr && <div className="mono text-[10px] text-yellow-300">{notifyErr}</div>}
          </section>
        )}
        <section ref={budgetsRef} id="settings-budgets" className="glass p-3" aria-label="Budgets">
          <BudgetsSection agents={agents} dailyBudgetUsd={dailyBudgetUsd} />
        </section>
        <div className="mono text-[10px] uppercase tracking-[0.25em] text-white/45 pt-1">Telegram bridge</div>
        <div className="glass p-3 space-y-1 mono text-[11px]">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full" style={{ background: status?.configured ? "#3ddc97" : "#8b90a0" }} />
            {status?.configured ? "configured" : "not configured"}
            {status?.polling ? " · polling" : ""}
            {isMuted ? " · muted until " + mutedLabel : ""}
          </div>
          <div className="text-white/50">chat {status?.chatId || "—"}</div>
          <div className="text-white/50">token {status?.tokenSet ? status.tokenMasked : "—"}</div>
          <div className="text-white/50">last sent {status?.lastSentAt || "—"}</div>
          {status?.lastError && <div className="text-red-300 break-words">last error {status.lastError}</div>}
          {isMuted && (
            <div className="pt-1">
              <Button variant="secondary" size="sm" disabled={busy} onClick={unmute}>Unmute now</Button>
            </div>
          )}
        </div>
        <p className="text-xs text-white/45">Optional. The control room works with Telegram unset. Values are stored on the server and never shown in full.</p>
        <label className="block text-xs text-white/50">Bot token
          <Input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder={status?.tokenSet ? "saved · enter to replace" : "123456:ABC…"} className="mt-1 mono" />
        </label>
        <label className="block text-xs text-white/50">Chat id
          <Input value={chatId} onChange={(e) => setChatId(e.target.value)} placeholder="-100…" className="mt-1 mono" />
        </label>
        <label className="block text-xs text-white/50">Webhook secret
          <Input type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={status?.secretSet ? "saved · enter to replace" : "shared header secret"} className="mt-1 mono" />
        </label>
        <Toggle id="tg-enabled" checked={enabled} onCheckedChange={setEnabled} label="Bridge enabled" />
        <div>
          <div className="mono text-[10px] uppercase tracking-widest text-white/40 mb-1">Alerts &amp; Notifications</div>
          <div className="alert-toggles">
            {ALERTS.map((a) => (
              <Toggle key={a.id} id={"tg-alert-" + a.id} checked={Boolean(alerts[a.id])} onCheckedChange={(on) => setAlerts((prev) => ({ ...prev, [a.id]: on }))} label={a.label} />
            ))}
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs text-white/50">Min completion (min)
            <Input type="number" min="0" step="0.5" value={minCompletionMinutes} onChange={(e) => setMinCompletionMinutes(e.target.value)} className="mt-1 mono" />
          </label>
          <label className="block text-xs text-white/50">Min completion ($)
            <Input type="number" min="0" step="0.05" value={minCompletionCost} onChange={(e) => setMinCompletionCost(e.target.value)} className="mt-1 mono" />
          </label>
        </div>
        <div className="glass p-3 text-[11px] text-white/55 space-y-1">
          <div className="mono text-[10px] uppercase tracking-widest text-white/40">Webhook</div>
          <div>Point BotFather’s webhook at</div>
          <div className="mono text-orange-200 break-all">{status?.webhookHint || "/api/telegram/webhook"}</div>
          <div>Telegram sends header <span className="mono">X-Telegram-Bot-Api-Secret-Token</span>. That route stays open when the dashboard password is set. For a laptop with no public URL, run with <span className="mono">TELEGRAM_POLLING=1</span>.</div>
        </div>
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-white/10">
          <Button variant="primary" size="md" disabled={busy} onClick={save}>Save</Button>
          <Button variant="secondary" size="md" disabled={busy} onClick={test}>Send test</Button>
          <Button variant="ghost" size="md" disabled={busy || !status?.tokenSet} onClick={clearToken}>Clear token</Button>
        </div>
      </div>
    </DrawerShell>
  );
}

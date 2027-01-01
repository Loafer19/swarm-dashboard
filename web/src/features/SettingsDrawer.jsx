import React, { useEffect, useRef, useState } from "react";
import { api, downloadBackup } from "../api.js";
import { pushToast } from "../toast.js";
import { ArrowRight, Bot, ChartColumn, Download, Settings } from "lucide-react";
import { Button, DrawerShell, Field, Input, Toggle } from "../ui/index.js";
import { PLUGINS } from "../plugins.js";
import { THEMES, applyTheme, useTheme } from "../theme.js";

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
  { id: "environments", label: "Environment down/up" },
  { id: "missionFailed", label: "Mission & run failures" },
  { id: "workerHealth", label: "Worker crashed / stuck" },
  { id: "machines", label: "Machine offline / online" },
  { id: "triggerFailures", label: "Trigger failures" },
  { id: "storage", label: "Database & disk" },
];


function fmtBytes(n) {
  if (n == null || !Number.isFinite(Number(n))) return "—";
  const v = Number(n);
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(2) + " GB";
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1) + " MB";
  if (v >= 1024) return (v / 1024).toFixed(1) + " KB";
  return v + " B";
}

function fmtWhen(iso) {
  if (!iso) return "never";
  try { return new Date(iso).toLocaleString("en-GB", { timeZone: "Europe/Kyiv", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }); } catch { return iso; }
}

function days(n) {
  return Number(n) > 0 ? n + " d" : "off";
}

// Small read-only storage overview plus a manual retention run.
function StorageSection() {
  const [stats, setStats] = useState(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => api("/api/storage").then((d) => { setStats(d); setErr(""); }).catch((e) => setErr(e.message || "Failed to load storage"));
  useEffect(() => { load(); }, []);
  const prune = async () => {
    setBusy(true);
    try {
      const res = await api("/api/storage/prune", { method: "POST", body: "{}" });
      if (res?.stats) setStats(res.stats);
      setErr("");
    } catch (e) { setErr(e.message || "Prune failed"); }
    setBusy(false);
  };
  const r = stats?.retention || {};
  const rows = stats?.rows || {};
  return (
    <section className="glass p-3 space-y-2" aria-labelledby="settings-storage-title" data-settings-storage="1">
      <div className="flex items-center justify-between gap-2">
        <div id="settings-storage-title" className="mono text-[10px] uppercase tracking-[0.25em] text-accent">Storage &amp; retention</div>
        <Button variant="ghost" size="sm" disabled={busy} onClick={prune} data-action="prune-now">{busy ? "Pruning…" : "Prune now"}</Button>
      </div>
      {stats ? (
        <div className="grid grid-cols-2 gap-x-3 gap-y-1 mono text-[11px] text-white/60" data-storage-stats="1">
          <div>Database <span className="text-white/85">{fmtBytes((stats.database?.bytes || 0) + (stats.database?.walBytes || 0))}</span></div>
          <div>Run logs <span className="text-white/85">{fmtBytes(stats.logs?.bytes)} · {stats.logs?.files || 0} files</span></div>
          <div>Disk free <span className={stats.disk?.freePct != null && stats.disk.freePct < 10 ? "text-yellow-300" : "text-white/85"}>{fmtBytes(stats.disk?.freeBytes)}{stats.disk?.freePct != null ? " · " + stats.disk.freePct + "%" : ""}</span></div>
          <div>Sync events <span className="text-white/85">{rows.syncEvents ?? "—"}</span></div>
          <div>Trigger runs <span className="text-white/85">{rows.triggerRuns ?? "—"}</span></div>
          <div>Missions <span className="text-white/85">{rows.missions ?? "—"}</span></div>
        </div>
      ) : !err ? <div className="mono text-[11px] text-white/40">Loading…</div> : null}
      {stats && (
        <p className="text-[11px] text-white/45 leading-relaxed">
          Auto-prune every {r.intervalMin} min: sync events {days(r.syncDays)}, logs {days(r.logDays)}, old outputs {days(r.outputDays)}, trigger runs {days(r.triggerRunDays)}. Missions, projects and playbooks are never deleted.
          <br />Last prune {fmtWhen(stats.lastPruneAt)} · last VACUUM {fmtWhen(stats.lastVacuumAt)}
        </p>
      )}
      {err && <div className="ui-field-error" role="alert">{err}</div>}
    </section>
  );
}

// Theme picker for narrow screens, where the header switcher is hidden.
function ThemeSection() {
  const theme = useTheme();
  return (
    <section className="glass p-3 space-y-2 sm:hidden" aria-labelledby="settings-theme-title" data-settings-theme="1">
      <div id="settings-theme-title" className="mono text-[10px] uppercase tracking-[0.25em] text-accent">Theme</div>
      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Theme">
        {THEMES.map((t) => (
          <button
            key={t.id}
            type="button"
            role="radio"
            aria-checked={t.id === theme}
            data-theme-option={t.id}
            onClick={() => applyTheme(t.id)}
            className={"settings-theme-btn mono text-[11px] px-3 rounded-[4px] border " + (t.id === theme ? "is-on" : "")}
          >
            {t.name}
          </button>
        ))}
      </div>
    </section>
  );
}

function readLocalBudget() {
  try {
    const saved = localStorage.getItem("swarm.budgetUsd");
    if (saved != null && saved !== "") return saved;
  } catch {}
  return null;
}


function TriggersKillSwitchSection() {
  const [paused, setPaused] = useState(false);
  const [envPaused, setEnvPaused] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api("/api/triggers").then((d) => {
      if (cancelled) return;
      setPaused(Boolean(d.paused));
      setEnvPaused(Boolean(d.envPaused));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);
  const onToggle = async (active) => {
    setBusy(true);
    try {
      const res = await api("/api/triggers/settings", { method: "PUT", body: JSON.stringify({ paused: !active }) });
      setPaused(Boolean(res.paused));
      pushToast({ ok: true, text: res.paused ? "All triggers paused" : "Triggers resumed" });
    } catch (e) {
      pushToast({ ok: false, text: e.message || "Could not update triggers setting" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="glass p-3 space-y-2" aria-labelledby="settings-triggers-title" data-settings-triggers="1">
      <div id="settings-triggers-title" className="mono text-[10px] uppercase tracking-[0.25em] text-accent">Triggers</div>
      <p className="text-[11px] text-white/45">
        {envPaused
          ? "Paused by the server configuration."
          : "Pause or resume every scheduled, webhook, and event trigger."}
      </p>
      <Toggle
        id="settings-triggers-active"
        checked={!paused}
        disabled={envPaused || busy}
        onCheckedChange={onToggle}
        label="Triggers"
        ariaLabel={paused ? "All triggers paused" : "Triggers active"}
      />
    </section>
  );
}

// Company-wide daily budget (moved here from the lonely Analytics > Budgets sub-tab).
function BudgetsSection({ sectionRef, onOpenAgents, onClose, todayCents = null }) {
  const [budgetText, setBudgetText] = useState("");
  const [err, setErr] = useState("");
  const [saved, setSaved] = useState(false);
  const timer = useRef(null);
  useEffect(() => {
    let cancelled = false;
    api("/api/budgets").then(async (d) => {
      if (cancelled) return;
      const company = d.company || {};
      const local = readLocalBudget();
      if (!company.stored && local != null && Number.isFinite(Number(local))) {
        try {
          await api("/api/budgets/company", { method: "PUT", body: JSON.stringify({ dailyUsd: Number(local) }) });
          if (!cancelled) setBudgetText(String(Number(local)));
        } catch {}
      } else {
        const v = company.stored ? company.dailyUsd : company.effectiveUsd;
        setBudgetText(v != null ? String(v) : "");
      }
      try { localStorage.removeItem("swarm.budgetUsd"); } catch {}
    }).catch((e) => setErr(e.message || "Could not load budgets"));
    return () => { cancelled = true; clearTimeout(timer.current); };
  }, []);
  const budgetUsd = budgetText === "" ? null : Number(budgetText);
  const valid = budgetUsd != null && Number.isFinite(budgetUsd) && budgetUsd > 0;
  const pct = valid && todayCents != null ? (todayCents / (budgetUsd * 100)) * 100 : 0;
  const onBudget = (v) => {
    setBudgetText(v);
    setErr("");
    setSaved(false);
    clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      if (v !== "" && (!Number.isFinite(Number(v)) || Number(v) < 0)) { setErr("Enter a positive amount"); return; }
      try {
        await api("/api/budgets/company", { method: "PUT", body: JSON.stringify({ dailyUsd: v === "" ? null : Number(v) }) });
        setSaved(true);
      } catch (e) { setErr(e.message); }
    }, 600);
  };
  return (
    <section ref={sectionRef} id="settings-budgets" aria-labelledby="settings-budgets-title" className="glass p-3 space-y-2" data-settings-budgets="1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div id="settings-budgets-title" className="mono text-[10px] uppercase tracking-[0.25em] text-accent">Budgets</div>
        {onOpenAgents && (
          <Button variant="secondary" size="sm" onClick={() => { onClose?.(); onOpenAgents(); }}>
            <Bot size={12} /> Per-agent caps in Agents <ArrowRight size={11} />
          </Button>
        )}
      </div>
      <p className="text-[11px] text-white/45">Company-wide daily spend cap. Per-agent caps live on each agent card in Agents.</p>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Daily budget (USD)" error={err} className="w-[200px]">
          <Input type="number" min="0" step="1" value={budgetText} onChange={(e) => onBudget(e.target.value)} placeholder="unset" aria-label="Global daily budget USD" className="mono" />
        </Field>
        <div className="mono text-xs text-white/70 pb-1.5">
          {todayCents != null && <>Today: <strong>${(todayCents / 100).toFixed(2)}</strong></>}
          {valid ? (" / $" + Number(budgetUsd).toFixed(2) + " (" + pct.toFixed(0) + "%)") : " · no global cap"}
          {saved && <span className="text-emerald-300 ml-2">saved</span>}
        </div>
      </div>
    </section>
  );
}

function VersionLine() {
  const [version, setVersion] = useState("");
  useEffect(() => {
    let cancelled = false;
    // Health returns 503 with the version when not ready, so read the body either way.
    fetch("/api/health", { credentials: "same-origin" })
      .then((r) => r.json())
      .then((d) => { if (!cancelled && typeof d?.version === "string") setVersion(d.version); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);
  if (!version) return null;
  return <p className="text-xs text-[color:var(--text-muted)]" data-settings-version="1">Swarm v{version}</p>;
}

export default function SettingsDrawer({
  onClose,
  container,
  plugins = {},
  onTogglePlugin,
  focus,
  notifyOn = false,
  notifyErr = "",
  onToggleNotify,
  onOpenAgents,
  todayCents = null,
}) {
  const pluginsRef = useRef(null);
  const budgetsRef = useRef(null);
  const telegramRef = useRef(null);
  const backupRef = useRef(null);
  const [pluginErr, setPluginErr] = useState("");
  useEffect(() => {
    if (focus === "plugins") setTimeout(() => pluginsRef.current?.scrollIntoView({ block: "start", behavior: "smooth" }), 60);
    if (focus === "budgets") setTimeout(() => budgetsRef.current?.scrollIntoView({ block: "start", behavior: "smooth" }), 60);
    if (focus === "telegram") setTimeout(() => telegramRef.current?.scrollIntoView({ block: "start", behavior: "smooth" }), 60);
    if (focus === "backup") setTimeout(() => backupRef.current?.scrollIntoView({ block: "start", behavior: "smooth" }), 60);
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
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupErr, setBackupErr] = useState("");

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

  const download = async () => {
    setBackupBusy(true);
    setBackupErr("");
    try {
      await downloadBackup();
      pushToast({ ok: true, text: "Backup downloaded" });
    } catch (e) {
      const message = e.message || "Backup failed";
      setBackupErr(message);
      pushToast({ ok: false, text: message });
    } finally {
      setBackupBusy(false);
    }
  };

  const isMuted = Boolean(status?.mutedUntil && Number(status.mutedUntil) > Date.now());
  const mutedLabel = isMuted
    ? new Date(status.mutedUntil).toLocaleTimeString("en-GB", { timeZone: "Europe/Kyiv", hour: "2-digit", minute: "2-digit", hour12: false }) + " Kyiv"
    : "";

  return (
    <DrawerShell open onClose={onClose} icon={<Settings size={16} strokeWidth={1.75} />} title="Settings" subtitle="Dashboard, alerts & integrations" label="Settings" size="md" container={container} onOpenAutoFocus={(e) => { e.preventDefault(); e.currentTarget?.focus?.({ preventScroll: true }); }}>
      <div className="space-y-4">
        <BudgetsSection sectionRef={budgetsRef} onOpenAgents={onOpenAgents} onClose={onClose} todayCents={todayCents} />
        <TriggersKillSwitchSection />

        <section ref={backupRef} className="glass p-3 space-y-2" aria-labelledby="settings-backup-title" data-settings-backup="1">
          <div id="settings-backup-title" className="mono text-[10px] uppercase tracking-[0.25em] text-accent">Backup</div>
          <p className="text-[11px] text-white/45">Download a JSON snapshot of Swarm data. Artifact files stay on disk; the snapshot stores their metadata and paths.</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" disabled={backupBusy} onClick={download} data-action="download-backup" aria-busy={backupBusy}>
              <Download size={12} /> {backupBusy ? "Preparing…" : "Download backup"}
            </Button>
          </div>
          {backupErr && <div className="ui-field-error" role="alert">{backupErr}</div>}
        </section>

        <ThemeSection />
        <StorageSection />

        <section className="glass p-3 space-y-2" aria-label="Moved settings">
          <div className="mono text-[10px] uppercase tracking-[0.25em] text-white/45">Agent profiles</div>
          <p className="text-[11px] text-white/50 leading-relaxed">
            Local CLI agent profiles and per-agent spend caps live in <strong>Agents</strong>.
          </p>
          <div className="flex flex-wrap gap-2 pt-0.5">
            {onOpenAgents && (
              <Button variant="secondary" size="sm" onClick={() => { onClose?.(); onOpenAgents(); }}>
                <Bot size={12} /> Agents <ArrowRight size={11} />
              </Button>
            )}
          </div>
        </section>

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
                  <Toggle id={"plugin-" + pl.id} checked={!!on} onCheckedChange={(next) => onPlugin(pl.id, next)} ariaLabel={pl.title} label="" />
                </div>
              );
            })}
          </div>
          {pluginErr && <div className="ui-field-error" role="alert">{pluginErr}</div>}
        </section>

        {onToggleNotify && (
          <section className="glass p-3 space-y-2" aria-labelledby="settings-alerts-title">
            <div id="settings-alerts-title" className="mono text-[10px] uppercase tracking-[0.25em] text-accent">Browser alerts</div>
            <p className="text-[11px] text-white/45">Desktop notifications when approvals, playbook gates, or failed/stuck runs need attention.</p>
            <Toggle id="browser-alerts" checked={!!notifyOn} onCheckedChange={() => onToggleNotify()} label="Browser alerts" ariaLabel={notifyOn ? "Browser alerts enabled" : "Enable browser alerts"} />
            {notifyErr && <div className="ui-field-error" role="alert">{notifyErr}</div>}
          </section>
        )}

        <div ref={telegramRef} id="settings-telegram" className="mono text-[10px] uppercase tracking-[0.25em] text-white/45 pt-1">Telegram bridge</div>
        <div className="glass p-3 space-y-1 mono text-[11px]">
          <div className="flex items-center gap-2">
            <span className={"status-dot " + (status?.configured ? "status-done" : "status-stopped")} />
            {status?.configured ? "configured" : "not configured"}
            {status?.polling ? " · polling" : ""}
            {isMuted ? " · muted until " + mutedLabel : ""}
          </div>
          <div className="text-white/50">chat {status?.chatId || "—"}</div>
          <div className="text-white/50">token {status?.tokenSet ? status.tokenMasked : "—"}</div>
          <div className="text-white/50">last sent {status?.lastSentAt || "—"}</div>
          {status?.lastError && <div className="status-failed break-words" role="alert">last error {status.lastError}</div>}
          {isMuted && (
            <div className="pt-1">
              <Button variant="secondary" size="sm" disabled={busy} onClick={unmute}>Unmute now</Button>
            </div>
          )}
        </div>
        <p className="text-xs text-white/45">Optional. The control room works with Telegram unset. Values are stored on the server and never shown in full.</p>
        <Field label="Bot token">
          <Input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder={status?.tokenSet ? "saved · enter to replace" : "123456:ABC…"} className="mono" aria-label="Bot token" />
        </Field>
        <Field label="Chat id">
          <Input value={chatId} onChange={(e) => setChatId(e.target.value)} placeholder="-100…" className="mono" aria-label="Chat id" />
        </Field>
        <Field label="Webhook secret">
          <Input type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={status?.secretSet ? "saved · enter to replace" : "shared header secret"} className="mono" aria-label="Webhook secret" />
        </Field>
        <Toggle id="tg-enabled" checked={enabled} onCheckedChange={setEnabled} label="Bridge enabled" />
        <div>
          <div className="mono text-[10px] uppercase tracking-widest text-white/40 mb-1">Alerts &amp; Notifications</div>
          <div className="alert-toggles">
            {ALERTS.map((a) => (
              <Toggle key={a.id} id={"tg-alert-" + a.id} checked={Boolean(alerts[a.id])} onCheckedChange={(on) => setAlerts((prev) => ({ ...prev, [a.id]: on }))} label={a.label} />
            ))}
          </div>
        </div>
        <div className="overlay-fields">
          <Field label="Min completion (min)">
            <Input type="number" min="0" step="0.5" value={minCompletionMinutes} onChange={(e) => setMinCompletionMinutes(e.target.value)} className="mono" aria-label="Min completion minutes" />
          </Field>
          <Field label="Min completion ($)">
            <Input type="number" min="0" step="0.05" value={minCompletionCost} onChange={(e) => setMinCompletionCost(e.target.value)} className="mono" aria-label="Min completion cost" />
          </Field>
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
        <VersionLine />
      </div>
    </DrawerShell>
  );
}

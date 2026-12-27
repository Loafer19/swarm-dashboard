import React, { useEffect, useState } from "react";
import { api } from "../api.js";
import { pushToast } from "../toast.js";

const ALERTS = [
  { id: "stuck", label: "Stuck tasks" },
  { id: "failed", label: "Failed runs" },
  { id: "budget", label: "Budget caps" },
  { id: "attention", label: "Approvals, blocks, errors" },
];

export default function SettingsDrawer({ onClose }) {
  const [status, setStatus] = useState(null);
  const [token, setToken] = useState("");
  const [chatId, setChatId] = useState("");
  const [secret, setSecret] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [alerts, setAlerts] = useState({ stuck: true, failed: true, budget: true, attention: true });
  const [busy, setBusy] = useState(false);

  const load = () => api("/api/telegram/config").then((s) => {
    setStatus(s);
    setChatId(s.chatId || "");
    setEnabled(s.enabled !== false);
    setAlerts(s.alerts || { stuck: true, failed: true, budget: true, attention: true });
  }).catch((e) => setStatus({ configured: false, lastError: e.message }));

  useEffect(() => { load(); }, []);

  const save = async () => {
    setBusy(true);
    try {
      const body = { chatId, enabled, alerts };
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

  return (
    <aside className="layer-drawer" aria-label="Settings">
      <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-white/[0.06] select-none">
        <div className="mono text-[10px] uppercase tracking-[0.25em] text-accent truncate">Settings · Telegram</div>
        <button type="button" onClick={onClose} className="close-x" aria-label="Close settings">×</button>
      </div>
      <div className="flex-1 overflow-y-auto scroll-thin p-4 space-y-4">
        <div className="glass p-3 space-y-1 mono text-[11px]">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full" style={{ background: status?.configured ? "#3ddc97" : "#8b90a0" }} />
            {status?.configured ? "configured" : "not configured"}
            {status?.polling ? " · polling" : ""}
          </div>
          <div className="text-white/50">chat {status?.chatId || "—"}</div>
          <div className="text-white/50">token {status?.tokenSet ? status.tokenMasked : "—"}</div>
          <div className="text-white/50">last sent {status?.lastSentAt || "—"}</div>
          {status?.lastError && <div className="text-red-300 break-words">last error {status.lastError}</div>}
        </div>
        <p className="text-xs text-white/45">Optional. The control room works with Telegram unset. Values are stored on the server and never shown in full.</p>
        <label className="block text-xs text-white/50">Bot token
          <input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder={status?.tokenSet ? "saved · enter to replace" : "123456:ABC…"} className="mt-1 w-full bg-black/40 border border-white/10 rounded-md px-3 py-2 text-sm text-white mono outline-none focus:border-accent" />
        </label>
        <label className="block text-xs text-white/50">Chat id
          <input value={chatId} onChange={(e) => setChatId(e.target.value)} placeholder="-100…" className="mt-1 w-full bg-black/40 border border-white/10 rounded-md px-3 py-2 text-sm text-white mono outline-none focus:border-accent" />
        </label>
        <label className="block text-xs text-white/50">Webhook secret
          <input type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={status?.secretSet ? "saved · enter to replace" : "shared header secret"} className="mt-1 w-full bg-black/40 border border-white/10 rounded-md px-3 py-2 text-sm text-white mono outline-none focus:border-accent" />
        </label>
        <label className="flex items-center gap-2 text-sm text-white/75">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="accent-[#ff5500]" />
          Bridge enabled
        </label>
        <div>
          <div className="mono text-[10px] uppercase tracking-widest text-white/40 mb-1">Alerts</div>
          <div className="grid grid-cols-2 gap-1.5">
            {ALERTS.map((a) => (
              <label key={a.id} className="flex items-center gap-2 text-xs text-white/70">
                <input type="checkbox" checked={Boolean(alerts[a.id])} onChange={(e) => setAlerts((prev) => ({ ...prev, [a.id]: e.target.checked }))} className="accent-[#ff5500]" />
                {a.label}
              </label>
            ))}
          </div>
        </div>
        <div className="glass p-3 text-[11px] text-white/55 space-y-1">
          <div className="mono text-[10px] uppercase tracking-widest text-white/40">Webhook</div>
          <div>Point BotFather’s webhook at</div>
          <div className="mono text-orange-200 break-all">{status?.webhookHint || "/api/telegram/webhook"}</div>
          <div>Telegram sends header <span className="mono">X-Telegram-Bot-Api-Secret-Token</span>. That route stays open when the dashboard password is set. For a laptop with no public URL, run with <span className="mono">TELEGRAM_POLLING=1</span>.</div>
        </div>
      </div>
      <div className="p-3 border-t border-white/5 flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={save} className="mono text-[11px] px-3 py-1.5 rounded-md bg-accent text-black font-bold disabled:opacity-40">Save</button>
        <button type="button" disabled={busy} onClick={test} className="mono text-[11px] px-3 py-1.5 rounded-md border border-white/10 text-white/80 disabled:opacity-40">Send test</button>
        <button type="button" disabled={busy || !status?.tokenSet} onClick={clearToken} className="mono text-[11px] px-3 py-1.5 rounded-md border border-white/10 text-white/50 disabled:opacity-40">Clear token</button>
      </div>
    </aside>
  );
}

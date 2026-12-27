import React, { useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { pushToast } from "../toast.js";

export default function SandboxMenu() {
  const [open, setOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const [busy, setBusy] = useState(false);
  const root = useRef(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e) => { if (!root.current?.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } };
    document.addEventListener("pointerdown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const act = async (path, ok) => {
    if (busy) return;
    setBusy(true);
    try {
      await api(path, { method: "POST", body: "{}" });
      pushToast({ ok: true, text: ok });
      setOpen(false);
    } catch (e) {
      pushToast({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="relative" ref={root}>
      <button type="button" aria-expanded={open} onClick={() => { setOpen((v) => !v); setHelp(false); }} className="inline-flex h-control glass mono text-[11px]" title="Demo sandbox">
        <span className="w-1.5 h-1.5 rounded-full pulse bg-accent" />
        <span className="hidden sm:inline">SANDBOX</span>
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-1 z-50 w-64 panel-solid p-1.5 space-y-0.5" role="menu">
          <button type="button" disabled={busy} onClick={() => act("/api/demo/handoff", "handoff triggered")} className="w-full text-left mono text-[11px] px-2 py-1.5 rounded-md hover:bg-white/5 text-white/80 disabled:opacity-40">Trigger live handoff</button>
          <button type="button" disabled={busy} onClick={() => act("/api/demo/stuck", "stuck task simulated")} className="w-full text-left mono text-[11px] px-2 py-1.5 rounded-md hover:bg-white/5 text-white/80 disabled:opacity-40">Simulate stuck task</button>
          <button type="button" onClick={() => setHelp((v) => !v)} className="w-full text-left mono text-[11px] px-2 py-1.5 rounded-md hover:bg-white/5 text-white/80">Connect your Paperclip</button>
          {help && (
            <div className="px-2 py-1.5 text-[11px] text-white/60 space-y-1 border-t border-white/10">
              <div>Set these and restart. With none of them, the sandbox stays on.</div>
              <div className="mono text-[10px] text-orange-200/90 leading-relaxed">DATABASE_URL<br />PAPERCLIP_API_URL<br />PAPERCLIP_API_KEY<br />PAPERCLIP_COMPANY_ID</div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

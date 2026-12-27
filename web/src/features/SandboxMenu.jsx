import React, { useState } from "react";
import { Boxes, Cable, CircleAlert, Waypoints } from "lucide-react";
import { api } from "../api.js";
import { pushToast } from "../toast.js";
import { MenuPopover } from "../ui/index.js";

export default function SandboxMenu() {
  const [open, setOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const [busy, setBusy] = useState(false);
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
    <MenuPopover
      open={open}
      onOpenChange={(next) => { setOpen(next); if (!next) setHelp(false); }}
      trigger={
        <button type="button" className="inline-flex h-control glass mono text-[11px]" title="Demo sandbox">
          <span className="w-1.5 h-1.5 rounded-full pulse bg-accent" />
          <Boxes size={14} strokeWidth={1.75} />
          <span className="hidden sm:inline">SANDBOX</span>
        </button>
      }
    >
      <div className="space-y-0.5" role="menu">
        <button type="button" disabled={busy} onClick={() => act("/api/demo/handoff", "handoff triggered")} className="w-full text-left mono text-[11px] px-2 py-1.5 rounded-md hover:bg-white/5 text-white/80 disabled:opacity-40 inline-flex items-center gap-1.5"><Waypoints size={14} strokeWidth={1.75} /> Trigger live handoff</button>
        <button type="button" disabled={busy} onClick={() => act("/api/demo/stuck", "stuck task simulated")} className="w-full text-left mono text-[11px] px-2 py-1.5 rounded-md hover:bg-white/5 text-white/80 disabled:opacity-40 inline-flex items-center gap-1.5"><CircleAlert size={14} strokeWidth={1.75} /> Simulate stuck task</button>
        <button type="button" onClick={() => setHelp((v) => !v)} className="w-full text-left mono text-[11px] px-2 py-1.5 rounded-md hover:bg-white/5 text-white/80 inline-flex items-center gap-1.5"><Cable size={14} strokeWidth={1.75} /> Connect your Paperclip</button>
        {help && (
          <div className="px-2 py-1.5 text-[11px] text-white/60 space-y-1 border-t border-white/10">
            <div>Set these and restart. With none of them, the sandbox stays on.</div>
            <div className="mono text-[10px] text-orange-200/90 leading-relaxed">DATABASE_URL<br />PAPERCLIP_API_URL<br />PAPERCLIP_API_KEY<br />PAPERCLIP_COMPANY_ID</div>
          </div>
        )}
      </div>
    </MenuPopover>
  );
}

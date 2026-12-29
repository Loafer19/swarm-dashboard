import React from "react";
import { Keyboard, X } from "lucide-react";
import { Modal } from "../ui/index.js";

const BASE_SHORTCUTS = [
  { keys: ["⌘K", "/", "Ctrl+K"], desc: "Open Command Palette" },
  { keys: ["n"], desc: "Create a New Task" },
  { keys: ["r"], desc: "Refresh dashboard state" },
  { keys: ["?"], desc: "Toggle this shortcuts overlay" },
  { keys: ["Esc"], desc: "Close active modal, drawer, or confirm state" },
];

export default function ShortcutsModal({ onClose, modes = [] }) {
  const labels = modes.map((m) => m.label).filter(Boolean);
  const order = labels.length ? labels.join(", ") : "Projects, Missions, Memory, Playbooks, Machines, Analytics";
  const shortcuts = [
    { keys: ["1", "–", String(Math.max(labels.length, 1))], desc: "Switch top-level views (" + order + ")" },
    ...BASE_SHORTCUTS,
  ];
  return (
    <Modal open onOpenChange={(o) => { if (!o) onClose(); }} label="Keyboard shortcuts" className="max-w-md p-0">
      <div className="p-4 space-y-3">
        <div className="flex items-center justify-between gap-2 pb-2 border-b border-white/10">
          <div className="flex items-center gap-2">
            <Keyboard size={16} strokeWidth={1.75} className="text-accent shrink-0" />
            <h2 className="text-[14px] font-semibold">Keyboard shortcuts</h2>
          </div>
          <button type="button" onClick={onClose} className="close-x" aria-label="Close keyboard shortcuts">
            <X size={16} strokeWidth={1.75} />
          </button>
        </div>
        <div className="shortcuts-grid">
          {shortcuts.map((s) => (
            <div key={s.desc} className="shortcuts-row">
              <span className="text-[12px] text-white/80">{s.desc}</span>
              <span className="flex items-center gap-1 shrink-0">
                {s.keys.map((k, i) => (
                  k === "–" || k === "/" ? <span key={i} className="mono text-[10px] text-white/35">{k}</span> : <kbd key={i} className="kbd-key mono">{k}</kbd>
                ))}
              </span>
            </div>
          ))}
        </div>
        <div className="mono text-[10px] text-white/40 pt-1">
          Single-key shortcuts pause automatically while typing in inputs or textareas.
        </div>
      </div>
    </Modal>
  );
}

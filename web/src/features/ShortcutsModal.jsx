import React from "react";
import { Keyboard } from "lucide-react";
import { Modal, ModalFrame } from "../ui/index.js";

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
    <Modal open onOpenChange={(o) => { if (!o) onClose(); }} label="Keyboard shortcuts" className="overlay-modal-narrow">
      <ModalFrame icon={Keyboard} title="Keyboard shortcuts" onClose={onClose} closeLabel="Close keyboard shortcuts">
        <div className="shortcuts-grid">
          {shortcuts.map((s) => (
            <div key={s.desc} className="shortcuts-row">
              <span className="shortcuts-desc">{s.desc}</span>
              <span className="shortcuts-keys">
                {s.keys.map((k, i) => (
                  k === "–" || k === "/" ? <span key={i} className="mono shortcuts-sep">{k}</span> : <kbd key={i} className="kbd-key mono">{k}</kbd>
                ))}
              </span>
            </div>
          ))}
        </div>
        <p className="ui-field-hint">Single-key shortcuts pause while typing in a field.</p>
      </ModalFrame>
    </Modal>
  );
}

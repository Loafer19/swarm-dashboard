import React, { useEffect, useMemo, useRef, useState } from "react";
import { Command, Search } from "lucide-react";
import { api } from "../App.jsx";
import { Modal } from "../ui/index.js";

export default function CommandPalette({ state, modes, mode, sceneMode, showLabels, heatmap, selected, onClose, onNewTask, onMode, onProject, onSelect, onScene, onLabels, onInbox, onSettings, onHeatmap }) {
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const [error, setError] = useState("");
  const inputRef = useRef(null);
  const listRef = useRef(null);

  const items = useMemo(() => {
    const out = [];
    const act = (id, label, hint, run) => out.push({ id, group: "Actions", label, hint, run });
    act("new-task", "New Task", "Create an issue", () => onNewTask());
    act("scene", sceneMode === "3d" ? "Switch to 2D" : "Switch to 3D", "Toggle 2D/3D", () => onScene(sceneMode === "3d" ? "2d" : "3d"));
    act("labels", showLabels ? "Hide labels" : "Show labels", "Toggle labels", () => onLabels(!showLabels));
    act("inbox", "Open Attention Inbox", "Approvals, failures, blocks", () => onInbox());
    act("settings", "Open settings", "Telegram bridge", () => onSettings?.());
    act("heatmap", heatmap ? "Heatmap off" : "Heatmap on", "Load coloring on the swarm", () => onHeatmap?.(!heatmap));
    const order = modes.map((m) => m.id);
    const next = modes[(order.indexOf(mode) + 1) % modes.length];
    act("cycle-view", "Switch View", "Next: " + (next?.label || ""), () => onMode(next.id));
    for (const m of modes) act("view-" + m.id, "View: " + m.label, "Switch view", () => onMode(m.id));

    const selectedAgent = selected?.kind === "agent" ? state?.agents?.find((a) => a.id === selected.id) : null;
    const agentCommand = (a, prefix) => {
      if (!a) return;
      if (a.status === "running") {
        out.push({ id: prefix + "pause-" + a.id, group: "Actions", label: prefix + "Pause " + a.name, hint: a.status, run: () => api("/api/control/agents/" + a.id + "/pause", { method: "POST", body: "{}" }) });
      } else if (a.rawStatus === "paused") {
        out.push({ id: prefix + "resume-" + a.id, group: "Actions", label: prefix + "Resume " + a.name, hint: "paused", run: () => api("/api/control/agents/" + a.id + "/resume", { method: "POST", body: "{}" }) });
        out.push({ id: prefix + "wake-" + a.id, group: "Actions", label: prefix + "Wake " + a.name, hint: "paused", run: () => api("/api/control/agents/" + a.id + "/wake", { method: "POST", body: "{}" }) });
      } else {
        out.push({ id: prefix + "wake-" + a.id, group: "Actions", label: prefix + "Wake " + a.name, hint: a.status, run: () => api("/api/control/agents/" + a.id + "/wake", { method: "POST", body: "{}" }) });
        out.push({ id: prefix + "pause-" + a.id, group: "Actions", label: prefix + "Pause " + a.name, hint: a.status, run: () => api("/api/control/agents/" + a.id + "/pause", { method: "POST", body: "{}" }) });
      }
    };
    if (selectedAgent) agentCommand(selectedAgent, "Selected: ");
    for (const a of state?.agents || []) agentCommand(a, "");

    out.push({ id: "proj-all", group: "Projects", label: "All projects", hint: "Clear filter", run: () => onProject("all") });
    for (const p of state?.projects || []) out.push({ id: "proj-" + p.id, group: "Projects", label: p.name, hint: "Set project filter", run: () => onProject(p.id) });
    for (const a of state?.agents || []) out.push({ id: "agent-" + a.id, group: "Agents", label: a.name, hint: (a.status || "") + (a.title ? " · " + a.title : ""), run: () => onSelect({ kind: "agent", id: a.id }) });
    for (const i of state?.issues || []) out.push({ id: "issue-" + i.id, group: "Issues", label: (i.identifier || "") + " " + i.title, hint: (i.status || "") + " · " + (i.priority || ""), run: () => onSelect({ kind: "issue", id: i.id }) });
    return out;
  }, [state, modes, mode, sceneMode, showLabels, heatmap, selected, onNewTask, onMode, onProject, onSelect, onScene, onLabels, onInbox, onSettings, onHeatmap]);

  const filtered = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matched = !words.length ? items.filter((it) => it.group !== "Issues" && !it.id.startsWith("pause-") && !it.id.startsWith("wake-") && !it.id.startsWith("resume-")) : items.filter((it) => {
      const hay = (it.group + " " + it.label + " " + (it.hint || "")).toLowerCase();
      return words.every((w) => hay.includes(w));
    });
    return matched.slice(0, 40);
  }, [items, q]);

  useEffect(() => { setIdx(0); }, [q]);
  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => {
    const el = listRef.current?.querySelector("[data-active='1']");
    el?.scrollIntoView({ block: "nearest" });
  }, [idx]);

  const choose = async (item) => {
    if (!item) return;
    setError("");
    try {
      await item.run();
      onClose();
    } catch (e) { setError(e.message); }
  };

  const onKey = (e) => {
    if (e.key === "Escape") { e.preventDefault(); onClose(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); setIdx((i) => Math.min(filtered.length - 1, i + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setIdx((i) => Math.max(0, i - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); choose(filtered[idx]); }
  };

  let lastGroup = "";
  return (
    <Modal open onOpenChange={(next) => { if (!next) onClose(); }} label="Command palette" className="max-w-xl overflow-hidden p-0" onOpenAutoFocus={(e) => { e.preventDefault(); inputRef.current?.focus(); }}>
      <div>
        <div className="flex items-center gap-2 px-3 border-b border-white/10">
          <span className="mono text-[10px] text-accent inline-flex items-center gap-1"><Command size={14} strokeWidth={1.75} />K</span>
          <Search size={14} strokeWidth={1.75} className="text-white/35" />
          <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} placeholder="Agents, issues, views, actions…" className="flex-1 bg-transparent py-3 text-sm outline-none" />
          <button type="button" onClick={onClose} className="mono text-[10px] text-white/40 hover:text-white px-1.5 py-1 rounded" aria-label="Close command palette">esc</button>
        </div>
        <div ref={listRef} className="max-h-[50vh] overflow-y-auto scroll-thin py-1">
          {filtered.length === 0 && <div className="px-3 py-6 text-sm text-white/35 text-center">No matches</div>}
          {filtered.map((it, i) => {
            const head = it.group !== lastGroup;
            lastGroup = it.group;
            return (
              <React.Fragment key={it.id}>
                {head && <div className="px-3 pt-2 pb-1 mono text-[9px] uppercase tracking-[0.22em] text-white/35">{it.group}</div>}
                <button type="button" data-active={i === idx ? "1" : "0"} onMouseEnter={() => setIdx(i)} onClick={() => choose(it)} className={"w-full text-left px-3 py-1.5 flex items-baseline gap-2 " + (i === idx ? "bg-accent/15" : "hover:bg-white/5")}>
                  <span className="text-sm truncate">{it.label}</span>
                  {it.hint && <span className="mono text-[10px] text-white/35 truncate ml-auto">{it.hint}</span>}
                </button>
              </React.Fragment>
            );
          })}
        </div>
        {error && <div className="px-3 py-2 text-xs text-red-300 border-t border-white/10">{error}</div>}
      </div>
    </Modal>
  );
}

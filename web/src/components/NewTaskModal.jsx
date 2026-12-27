import React, { useState } from "react";
import { api } from "../App.jsx";

const PRIOS = ["low", "medium", "high", "critical", "urgent"];

export default function NewTaskModal({ state, onClose }) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [projectId, setProjectId] = useState(state.projects[0]?.id || "");
  const [assigneeAgentId, setAssigneeAgentId] = useState("");
  const [priority, setPriority] = useState("medium");
  const [wake, setWake] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");

  const submit = async (e) => {
    e.preventDefault();
    if (!title.trim()) { setError("Title is required"); return; }
    setBusy(true); setError(""); setOk("");
    try {
      const data = await api("/api/control/issues", {
        method: "POST",
        body: JSON.stringify({
          title: title.trim(),
          description: description.trim(),
          projectId: projectId || undefined,
          assigneeAgentId: assigneeAgentId || undefined,
          priority,
          status: "todo",
          wake,
        }),
      });
      const ident = data.result?.identifier || data.result?.id || "created";
      setOk("Created " + ident);
      setTimeout(onClose, 600);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[50] bg-black/70 flex items-start sm:items-center justify-center p-3 overflow-y-auto" onMouseDown={onClose}>
      <form onMouseDown={(e) => e.stopPropagation()} onSubmit={submit} className="panel-solid w-full max-w-lg p-4 sm:p-5 space-y-3 my-2" role="dialog" aria-label="New task">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="mono text-[10px] tracking-[0.28em] text-accent">DISPATCH</div>
            <h2 className="text-lg font-semibold">New task</h2>
          </div>
          <button type="button" onClick={onClose} className="close-x" aria-label="Close">×</button>
        </div>
        <label className="block text-xs text-white/50">Title
          <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} className="mt-1 w-full bg-black/40 border border-white/10 rounded-md px-3 py-2 text-sm text-white outline-none focus:border-accent" />
        </label>
        <label className="block text-xs text-white/50">Description
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} className="mt-1 w-full bg-black/40 border border-white/10 rounded-md px-3 py-2 text-sm text-white outline-none focus:border-accent resize-y" />
        </label>
        <div className="grid sm:grid-cols-2 gap-2">
          <label className="block text-xs text-white/50">Project
            <select value={projectId} onChange={(e) => setProjectId(e.target.value)} className="mt-1 w-full bg-black/40 border border-white/10 rounded-md px-2 py-2 text-sm outline-none">
              <option value="" className="bg-[#0d0f14]">No project</option>
              {state.projects.map((p) => <option key={p.id} value={p.id} className="bg-[#0d0f14]">{p.name}</option>)}
            </select>
          </label>
          <label className="block text-xs text-white/50">Assignee
            <select value={assigneeAgentId} onChange={(e) => setAssigneeAgentId(e.target.value)} className="mt-1 w-full bg-black/40 border border-white/10 rounded-md px-2 py-2 text-sm outline-none">
              <option value="" className="bg-[#0d0f14]">Unassigned</option>
              {state.agents.map((a) => <option key={a.id} value={a.id} className="bg-[#0d0f14]">{a.name}</option>)}
            </select>
          </label>
        </div>
        <label className="block text-xs text-white/50">Priority
          <select value={priority} onChange={(e) => setPriority(e.target.value)} className="mt-1 w-full bg-black/40 border border-white/10 rounded-md px-2 py-2 text-sm mono outline-none">
            {PRIOS.map((p) => <option key={p} value={p} className="bg-[#0d0f14]">{p}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm text-white/75">
          <input type="checkbox" checked={wake} onChange={(e) => setWake(e.target.checked)} className="accent-[#ff5500]" />
          Wake immediately
        </label>
        {error && <div className="text-sm text-red-300">{error}</div>}
        {ok && <div className="text-sm text-green-300">{ok}</div>}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className="mono text-[11px] px-3 py-1.5 rounded-md border border-white/10 text-white/70">Cancel</button>
          <button disabled={busy} className="mono text-[11px] px-3 py-1.5 rounded-md bg-accent text-black font-bold disabled:opacity-40">{busy ? "Sending…" : "Create task"}</button>
        </div>
      </form>
    </div>
  );
}

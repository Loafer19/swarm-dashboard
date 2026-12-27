import React, { useState } from "react";
import { X } from "lucide-react";
import { api } from "../App.jsx";
import { Button, Input, Modal, Select, Textarea, Toggle } from "../ui/index.js";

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
    <Modal open onOpenChange={(next) => { if (!next) onClose(); }} label="New task" className="w-full max-w-lg" onOpenAutoFocus={(e) => e.preventDefault()}>
      <form onSubmit={submit} className="p-4 sm:p-5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="mono text-[10px] tracking-[0.28em] text-accent">DISPATCH</div>
            <h2 className="text-lg font-semibold">New task</h2>
          </div>
          <button type="button" onClick={onClose} className="close-x" aria-label="Close"><X size={16} strokeWidth={1.75} /></button>
        </div>
        <label className="block text-xs text-white/50">Title
          <Input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} className="mt-1" />
        </label>
        <label className="block text-xs text-white/50">Description
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} className="mt-1" />
        </label>
        <div className="grid sm:grid-cols-2 gap-2">
          <label className="block text-xs text-white/50">Project
            <Select ariaLabel="Project" value={projectId} onValueChange={setProjectId} className="mt-1 w-full" options={[{ value: "", label: "No project" }, ...state.projects.map((p) => ({ value: p.id, label: p.name }))]} />
          </label>
          <label className="block text-xs text-white/50">Assignee
            <Select ariaLabel="Assignee" value={assigneeAgentId} onValueChange={setAssigneeAgentId} className="mt-1 w-full" options={[{ value: "", label: "Unassigned" }, ...state.agents.map((a) => ({ value: a.id, label: a.name }))]} />
          </label>
        </div>
        <label className="block text-xs text-white/50">Priority
          <Select ariaLabel="Priority" value={priority} onValueChange={setPriority} className="mt-1 w-full" options={PRIOS.map((p) => ({ value: p, label: p }))} />
        </label>
        <Toggle id="wake-now" checked={wake} onCheckedChange={setWake} label="Wake immediately" />
        {error && <div className="text-sm text-red-300">{error}</div>}
        {ok && <div className="text-sm text-green-300">{ok}</div>}
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="secondary" size="md" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" size="md" disabled={busy}>{busy ? "Sending…" : "Create task"}</Button>
        </div>
      </form>
    </Modal>
  );
}

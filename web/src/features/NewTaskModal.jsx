import React, { useState } from "react";
import { ListPlus } from "lucide-react";
import { api } from "../App.jsx";
import { Button, Field, Input, Modal, ModalFrame, Segmented, Select, Textarea, Toggle } from "../ui/index.js";
import { ArrowDown, ArrowUp, ChevronsUp, Equal, Flame } from "lucide-react";

const PRIOS = ["low", "medium", "high", "critical", "urgent"];
const PRIO_META = {
  low: { icon: ArrowDown, tooltip: "Low priority" },
  medium: { icon: Equal, tooltip: "Medium priority" },
  high: { icon: ArrowUp, tooltip: "High priority" },
  critical: { icon: ChevronsUp, tooltip: "Critical priority" },
  urgent: { icon: Flame, tooltip: "Urgent priority" },
};

export default function NewTaskModal({ state, onClose }) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [projectId, setProjectId] = useState(state.projects[0]?.id || "");
  const [assigneeAgentId, setAssigneeAgentId] = useState("");
  const [priority, setPriority] = useState("medium");
  const [wake, setWake] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");

  const submit = async (e) => {
    e.preventDefault();
    if (!title.trim()) { setFormError("Title is required"); return; }
    setBusy(true); setFormError(""); setError(""); setOk("");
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
      setOk(data.result?.identifier ? "Created " + data.result.identifier : "Task created");
      setTimeout(onClose, 600);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <Modal open onOpenChange={(next) => { if (!next) onClose(); }} label="New task" onOpenAutoFocus={(e) => e.preventDefault()}>
      <ModalFrame
        as="form"
        onSubmit={submit}
        icon={ListPlus}
        title="New task"
        subtitle="Assign one task to an agent"
        onClose={onClose}
        closeLabel="Close new task"
        footer={<>
          <Button variant="secondary" size="md" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" size="md" disabled={busy}>{busy ? "Sending…" : "Create task"}</Button>
        </>}
      >
        <Field label="Title" required error={formError}>
          <Input autoFocus required aria-required="true" value={title} onChange={(e) => { setTitle(e.target.value); setFormError(""); }} aria-label="Title" />
        </Field>
        <Field label="Description" hint="What the agent should do">
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} aria-label="Description" />
        </Field>
        <div className="overlay-fields">
          <Field label="Project">
            <Select ariaLabel="Project" value={projectId} onValueChange={setProjectId} options={[{ value: "", label: "No project" }, ...state.projects.map((p) => ({ value: p.id, label: p.name }))]} />
          </Field>
          <Field label="Assignee">
            <Select ariaLabel="Assignee" value={assigneeAgentId} onValueChange={setAssigneeAgentId} options={[{ value: "", label: "Unassigned" }, ...state.agents.map((a) => ({ value: a.id, label: a.name }))]} />
          </Field>
        </div>
        <div className="ui-field priority-field">
          <span className="ui-field-label" id="new-task-priority">Priority</span>
          <div className="priority-seg">
            <Segmented
              chips
              ariaLabel="Priority"
              options={PRIOS.map((p) => ({ value: p, label: p, icon: PRIO_META[p].icon, tooltip: PRIO_META[p].tooltip, selected: priority === p, onSelect: () => setPriority(p) }))}
            />
          </div>
        </div>
        <Toggle id="wake-now" checked={wake} onCheckedChange={setWake} label="Wake immediately" ariaLabel="Wake immediately" />
        {error ? <div className="ui-field-error" role="alert">{error}</div> : null}
        {ok ? <div className="status-done" role="status">{ok}</div> : null}
      </ModalFrame>
    </Modal>
  );
}

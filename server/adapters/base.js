// SwarmAdapter contract. Every adapter exposes the same methods so the
// dashboard can swap Paperclip, the demo sandbox, and the local CLI runner
// without each route growing its own special case.
//
//   id, label
//   isAvailable()
//   getSnapshot()
//   getRunLog(runId, opts)
//   wakeAgent(agentId, opts)
//   pauseAgent(agentId)
//   resumeAgent(agentId)
//   stopRun(runId)
//   retryRun(runId)
//   steerAgent(agentId, message, opts)
//   createTask(payload)
//   approve(id)
//   reject(id)
//   getCapabilities()
//
// Extra methods are allowed. Missing required methods throw at registration.

export const ADAPTER_METHODS = [
  "isAvailable",
  "getSnapshot",
  "getRunLog",
  "wakeAgent",
  "pauseAgent",
  "resumeAgent",
  "stopRun",
  "retryRun",
  "steerAgent",
  "createTask",
  "approve",
  "reject",
  "getCapabilities",
];

export function createAdapter(spec) {
  const missing = [];
  if (!spec || typeof spec !== "object") missing.push("spec");
  else {
    if (!spec.id || typeof spec.id !== "string") missing.push("id");
    if (!spec.label || typeof spec.label !== "string") missing.push("label");
    for (const name of ADAPTER_METHODS) {
      if (typeof spec[name] !== "function") missing.push(name + "()");
    }
  }
  if (missing.length) {
    throw new Error("adapter " + (spec && spec.id || "?") + " is missing " + missing.join(", "));
  }
  const adapter = { id: spec.id, label: spec.label };
  for (const [key, value] of Object.entries(spec)) {
    if (key === "id" || key === "label") continue;
    adapter[key] = value;
  }
  return Object.freeze(adapter);
}

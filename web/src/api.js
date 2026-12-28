export async function api(path, opts = {}) {
  const r = await fetch(path, { credentials: "same-origin", headers: { "content-type": "application/json" }, ...opts });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ("HTTP " + r.status));
  return data;
}

export const localStatus = () => api("/api/local/status");
export const localAgents = () => api("/api/local/agents");
export const createLocalAgent = (body) => api("/api/local/agents", { method: "POST", body: JSON.stringify(body) });
export const updateLocalAgent = (id, body) => api("/api/local/agents/" + encodeURIComponent(id), { method: "PATCH", body: JSON.stringify(body) });
export const deleteLocalAgent = (id) => api("/api/local/agents/" + encodeURIComponent(id), { method: "DELETE" });
export const setLocalAdapter = (mode) => api("/api/local/adapter", { method: "PUT", body: JSON.stringify({ mode }) });
export const localRunDiff = (runId) => api("/api/local/runs/" + encodeURIComponent(runId) + "/diff");

export const listTopologies = () => api("/api/topologies");
export const createTopology = (body) => api("/api/topologies", { method: "POST", body: JSON.stringify(body) });
export const updateTopology = (id, body) => api("/api/topologies/" + encodeURIComponent(id), { method: "PATCH", body: JSON.stringify(body) });
export const deleteTopology = (id) => api("/api/topologies/" + encodeURIComponent(id), { method: "DELETE" });
export const cloneTopology = (id) => api("/api/topologies/" + encodeURIComponent(id) + "/clone", { method: "POST", body: "{}" });

export const listMemoryScopes = () => api("/api/memory-scopes");
export const createMemoryScope = (body) => api("/api/memory-scopes", { method: "POST", body: JSON.stringify(body) });
export const updateMemoryScope = (id, body) => api("/api/memory-scopes/" + encodeURIComponent(id), { method: "PATCH", body: JSON.stringify(body) });
export const deleteMemoryScope = (id) => api("/api/memory-scopes/" + encodeURIComponent(id), { method: "DELETE" });
export const promoteMemory = (body) => api("/api/memory-scopes/promote", { method: "POST", body: JSON.stringify(body) });

export const runMissionGate = (id, body = {}) => api("/api/missions/" + encodeURIComponent(id) + "/integration-gate", { method: "POST", body: JSON.stringify(body) });
export const postMissionMailbox = (id, body = {}) => api("/api/missions/" + encodeURIComponent(id) + "/mailbox", { method: "POST", body: JSON.stringify(body) });

export const listRepos = () => api("/api/repos");
export const listWorkers = () => api("/api/workers");
export const resumeMission = (id, body = {}) => api("/api/missions/" + encodeURIComponent(id) + "/resume", { method: "POST", body: JSON.stringify(body) });

export const deletePlaybookRun = (id) => api("/api/playbook-runs/" + encodeURIComponent(id), { method: "DELETE" });
export const clearFinishedPlaybookRuns = () => api("/api/playbook-runs", { method: "DELETE" });
export const deleteMission = (id) => api("/api/missions/" + encodeURIComponent(id), { method: "DELETE" });
export const clearFinishedMissions = () => api("/api/missions", { method: "DELETE" });
export const deleteWorkerNode = (id) => api("/api/workers/" + encodeURIComponent(id), { method: "DELETE" });
export const deleteIssue = (id) => api("/api/issues/" + encodeURIComponent(id), { method: "DELETE" });

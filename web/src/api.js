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

export const refreshWorkerRepos = (id) => api("/api/workers/" + encodeURIComponent(id) + "/refresh-repos", { method: "POST", body: "{}" });
export const setWorkerDraining = (id, draining) => api("/api/workers/" + encodeURIComponent(id) + "/drain", {
  method: "POST",
  body: JSON.stringify({ draining: Boolean(draining) }),
});

function looksLikeRunPreview(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  return "stdoutTail" in row || "stderrTail" in row || "diffSummary" in row || "diffStat" in row || "prUrl" in row || "branch" in row || "runId" in row || "id" in row;
}

// Prefer the task detail route, then the local run detail route, then the
// existing diff route. The first two land with the backend contract.
export async function fetchRunPreview(id) {
  const key = encodeURIComponent(id);
  const paths = ["/api/tasks/" + key, "/api/local/runs/" + key, "/api/local/runs/" + key + "/diff"];
  for (const path of paths) {
    try {
      const row = await api(path);
      if (looksLikeRunPreview(row)) return row;
    } catch {
      /* try the next detail route */
    }
  }
  return null;
}

export const listProjects = () => api("/api/projects");
export const getProject = (id) => api("/api/projects/" + encodeURIComponent(id));
export const createProject = (body) => api("/api/projects", { method: "POST", body: JSON.stringify(body) });
export const updateProject = (id, body) => api("/api/projects/" + encodeURIComponent(id), { method: "PUT", body: JSON.stringify(body) });
export const deleteProject = (id) => api("/api/projects/" + encodeURIComponent(id), { method: "DELETE" });
export const mergeProject = (sourceId, targetId) => api("/api/projects/" + encodeURIComponent(sourceId) + "/merge", { method: "POST", body: JSON.stringify({ targetId }) });
export const getProjectHealth = (id, force = false) => api("/api/projects/" + encodeURIComponent(id) + "/health" + (force ? "?force=1" : ""));

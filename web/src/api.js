let snapshotObserver = null;
export const pollEtag = new WeakMap();

// sync.js registers here to avoid a circular import.
export function setSnapshotObserver(observer) {
  snapshotObserver = observer;
}

const SNAPSHOT_PATH = /^\/api\/(?:state|issues|missions|playbooks|playbook-runs|projects|workers|topologies|memory-scopes|memory|budgets|artifacts|tasks|history|pipelines?)(?:\/|$)/;

function isSnapshotRequest(path, opts) {
  if (typeof path !== "string" || String(opts.method || "GET").toUpperCase() !== "GET") return false;
  const p = path.split("?")[0];
  // Health, overview and analytics are live probes, not snapshot documents.
  return SNAPSHOT_PATH.test(p) && !/^\/api\/projects\/[^/]+\/(?:health|overview|analytics)$/.test(p) && !p.endsWith("/download");
}

export async function api(path, opts = {}) {
  const observer = isSnapshotRequest(path, opts) ? snapshotObserver : null;
  const token = observer ? observer.begin() : null;
  try {
    const r = await fetch(path, { credentials: "same-origin", headers: { "content-type": "application/json" }, ...opts });
    const data = r.status === 304 ? { notModified: true } : await r.json().catch(() => ({}));
    if (!r.ok && r.status !== 304) throw new Error(data.error || ("HTTP " + r.status));
    if (path === "/api/state?slim=1" && r.ok && data && typeof data === "object") {
      const etag = r.headers?.get("ETag");
      if (etag) pollEtag.set(data, etag);
    }
    if (observer) {
      const header = r.headers?.get("X-Sync-Seq");
      observer.loaded(header != null ? header : data?.syncSeq);
    }
    return data;
  } finally {
    if (observer) observer.end(token);
  }
}

export const localStatus = (opts) => api("/api/local/status", { ...(opts || {}), method: "GET" });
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
export const addMemoryItem = (scopeId, body) => api("/api/memory-scopes/" + encodeURIComponent(scopeId) + "/items", { method: "POST", body: JSON.stringify(body) });
export const updateMemoryItem = (scopeId, itemId, body) => api("/api/memory-scopes/" + encodeURIComponent(scopeId) + "/items/" + encodeURIComponent(itemId), { method: "PATCH", body: JSON.stringify(body) });
export const supersedeMemoryItem = (scopeId, itemId, body) => api("/api/memory-scopes/" + encodeURIComponent(scopeId) + "/items/" + encodeURIComponent(itemId) + "/supersede", { method: "POST", body: JSON.stringify(body) });
export const deleteMemoryItem = (scopeId, itemId) => api("/api/memory-scopes/" + encodeURIComponent(scopeId) + "/items/" + encodeURIComponent(itemId), { method: "DELETE" });
export const searchMemory = (params = {}) => {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== "") qs.set(k, String(v));
  return api("/api/memory-scopes/search?" + qs.toString());
};
export const getMemoryEvents = (params = {}) => {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== "") qs.set(k, String(v));
  return api("/api/memory-scopes/events?" + qs.toString());
};
export const listMemoryRetro = (params = {}) => {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== "") qs.set(k, String(v));
  return api("/api/memory-scopes/retro?" + qs.toString());
};
export const approveMemoryRetro = (id) => api("/api/memory-scopes/retro/" + encodeURIComponent(id) + "/approve", { method: "POST", body: "{}" });
export const rejectMemoryRetro = (id, reason = "") => api("/api/memory-scopes/retro/" + encodeURIComponent(id) + "/reject", { method: "POST", body: JSON.stringify({ reason }) });
export const generateMemoryRetro = (missionId) => api("/api/memory-scopes/retro/generate", { method: "POST", body: JSON.stringify({ missionId }) });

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
export const getProjectAnalytics = (id, force = false) => api("/api/projects/" + encodeURIComponent(id) + "/analytics" + (force ? "?force=1" : ""));
export const getProjectOverview = (id, force = false) => api("/api/projects/" + encodeURIComponent(id) + "/overview" + (force ? "?force=1" : ""));

// List includes archived missions. The UI may filter them; it does not cap the list.
export const MISSIONS_LIST_PATH = "/api/missions?includeArchived=1";

export function missionIsArchived(mission) {
  return mission?.archived === true;
}

export function backupFilename(contentDisposition, now = new Date()) {
  const cd = String(contentDisposition || "");
  const match = /filename\*=UTF-8''([^;]+)|filename="([^"]+)"|filename=([^;\s]+)/i.exec(cd);
  const raw = match ? (match[1] || match[2] || match[3] || "") : "";
  if (raw) {
    try { return decodeURIComponent(raw.trim()); } catch { return raw.trim(); }
  }
  return "swarm-backup-" + now.toISOString().replace(/[:.]/g, "-") + ".json";
}

// GET /api/backup with the same session cookie as api(). Saves the JSON body as a file.
export async function downloadBackup() {
  const r = await fetch("/api/backup", { credentials: "same-origin" });
  const text = await r.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  if (!r.ok) {
    const message = data && typeof data === "object" && typeof data.error === "string" && data.error
      ? data.error
      : ("HTTP " + r.status);
    throw new Error(message);
  }
  const blob = new Blob([text || "{}\n"], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = backupFilename(r.headers.get("content-disposition"));
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

// Unified roles registry
export const listRoles = () => api("/api/roles");
export const getRole = (id) => api("/api/roles/" + encodeURIComponent(id));
export const createRole = (body) => api("/api/roles", { method: "POST", body: JSON.stringify(body) });
export const updateRole = (id, body) => api("/api/roles/" + encodeURIComponent(id), { method: "PATCH", body: JSON.stringify(body) });
export const deleteRole = (id) => api("/api/roles/" + encodeURIComponent(id), { method: "DELETE" });
export const ensureRoleHandbook = (id) => api("/api/roles/" + encodeURIComponent(id) + "/handbook", { method: "POST" });

// Explicit worker -> topology node assignment
export const assignMissionWorkerNode = (missionId, workerId, topologyNodeId) =>
  api("/api/missions/" + encodeURIComponent(missionId) + "/workers/" + encodeURIComponent(workerId), {
    method: "PATCH",
    body: JSON.stringify({ topologyNodeId: topologyNodeId || null }),
  });

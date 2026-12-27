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

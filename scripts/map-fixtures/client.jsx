// Fixture client: each call is checked by scripts/map-fixtures/run.mjs.
const id = "x";
export const a = () => api("/api/tasks/" + encodeURIComponent(id) + "/stop", { method: "POST" });
export const b = () => api("/api/tasks/" + id + "/retry", { method: "POST" });
export const c = () => api("/api/missions/" + encodeURIComponent(id) + "/approve", { method: "POST" });
export const d = () => api("/api/triggers/settings", { method: "PUT", body: "{}" });
export const e = () => api("/api/triggers/" + encodeURIComponent(id), { method: "PUT" });
export const f = () => api("/api/memory-scopes/search");
export const g = () => api(`/api/missions/${id}/nudge`, { method: "POST" });
export const h = () => api(`/api/topologies/${encodeURIComponent(id)}/clone`, { method: "POST" });
export const i = () => api("/api/roles/" + id, { method: "DELETE" });
export const j = () => api("/api/missions/" + id + "/" + action, { method: "POST" });
export const k = () => api("/api/login", { method: verb });

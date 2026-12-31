// Fixture client: each call is checked by scripts/map-fixtures/run.mjs.
function idOf(x) { return x; } // id is a parameter below, not a constant
export function a(id, action, verb) { return api("/api/tasks/" + encodeURIComponent(id) + "/stop", { method: "POST" }); }
export function b(id, action, verb) { return api("/api/tasks/" + id + "/retry", { method: "POST" }); }
export function c(id, action, verb) { return api("/api/missions/" + encodeURIComponent(id) + "/approve", { method: "POST" }); }
export function d(id, action, verb) { return api("/api/triggers/settings", { method: "PUT", body: "{}" }); }
export function e(id, action, verb) { return api("/api/triggers/" + encodeURIComponent(id), { method: "PUT" }); }
export function f(id, action, verb) { return api("/api/memory-scopes/search"); }
export function g(id, action, verb) { return api(`/api/missions/${id}/nudge`, { method: "POST" }); }
export function h(id, action, verb) { return api(`/api/topologies/${encodeURIComponent(id)}/clone`, { method: "POST" }); }
export function i(id, action, verb) { return api("/api/roles/" + id, { method: "DELETE" }); }
export function j(id, action, verb) { return api("/api/missions/" + id + "/" + action, { method: "POST" }); }
export function k(id, action, verb) { return api("/api/login", { method: verb }); }

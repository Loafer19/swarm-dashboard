import { getProjectAnalytics, getProjectOverview, listProjects } from "./api.js";

// Starts project Overview requests as soon as the session is known, before the
// WebSocket state arrives and ProjectsView mounts. Each prefetched response is
// handed to the view once.
const prefetched = new Map();
const PROJECT_LIST_TTL_MS = 10_000;
let projectsEntry = null;

export function projectIdFromLocation(search = typeof location !== "undefined" ? location.search : "") {
  const sp = new URLSearchParams(search);
  if (sp.get("view") !== "projects") return null;
  if ((sp.get("sub") || "all") === "all") return null;
  return sp.get("project") || null;
}

export function prefetchProjectOverview(id) {
  if (!id || prefetched.has(id)) return;
  const entry = {
    at: Date.now(),
    analytics: getProjectAnalytics(id, false).catch((e) => ({ error: e })),
    overview: getProjectOverview(id, false).catch((e) => ({ error: e })),
  };
  prefetched.set(id, entry);
}

export function takePrefetched(id, kind) {
  const entry = prefetched.get(id);
  if (!entry || !entry[kind] || Date.now() - entry.at > 15_000) return null;
  const promise = entry[kind];
  entry[kind] = null;
  return promise.then((value) => {
    if (value && value.error instanceof Error) throw value.error;
    return value;
  });
}

// App and ProjectsView both need the project list on load. Share one request.
export function listProjectsShared() {
  const now = Date.now();
  if (projectsEntry && (projectsEntry.pending || now - projectsEntry.at < PROJECT_LIST_TTL_MS)) return projectsEntry.promise;
  const entry = { at: now, pending: true, promise: null };
  entry.promise = listProjects().then((value) => {
    entry.pending = false;
    entry.at = Date.now();
    return value;
  }, (err) => {
    if (projectsEntry === entry) projectsEntry = null;
    throw err;
  });
  projectsEntry = entry;
  return entry.promise;
}

export function invalidateProjectsShared() {
  projectsEntry = null;
}

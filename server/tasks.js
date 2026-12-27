// Resolve a dashboard task id to a heartbeat run.
// Accepts a run id, an issue id, an issue identifier (ATL-12), or a unique prefix.
import { ACTIVE } from "./stuck.js";

function newest(runs) {
  return [...runs].sort((a, b) => new Date(b.createdAt || b.startedAt || 0) - new Date(a.createdAt || a.startedAt || 0))[0];
}

function pickForIssue(runs, issue) {
  const related = runs.filter((r) => r.issueId === issue.id || (issue.identifier && r.issueIdentifier === issue.identifier));
  if (!related.length) return { error: "no run for " + (issue.identifier || issue.id), status: 404, issue };
  const active = related.find((r) => ACTIVE.has(r.status));
  return { run: active || newest(related), issue };
}

export function resolveTask(state, raw) {
  const id = String(raw || "").trim();
  if (!id) return { error: "id required", status: 400 };
  const runs = state?.runs || [];
  const issues = state?.issues || [];
  const direct = runs.find((r) => r.id === id);
  if (direct) return { run: direct };
  const exactIssue = issues.find((i) => i.id === id || (i.identifier && i.identifier.toLowerCase() === id.toLowerCase()));
  if (exactIssue) return pickForIssue(runs, exactIssue);

  const low = id.toLowerCase();
  const runPref = runs.filter((r) => String(r.id).toLowerCase().startsWith(low));
  const issuePref = issues.filter((i) => String(i.id).toLowerCase().startsWith(low) || (i.identifier && i.identifier.toLowerCase().startsWith(low)));
  if (issuePref.length === 1 && runPref.every((r) => r.issueId === issuePref[0].id)) return pickForIssue(runs, issuePref[0]);
  if (runPref.length === 1 && issuePref.length === 0) return { run: runPref[0] };
  if (issuePref.length === 1 && runPref.length === 0) return pickForIssue(runs, issuePref[0]);
  if (runPref.length + issuePref.length > 1) return { error: "ambiguous id", status: 400 };
  return { error: "task not found", status: 404 };
}

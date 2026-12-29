// Client-side mirror of the server list projection. WebSocket "mission" events
// carry the full mission; the list keeps only this summary so it stays light.
const SUMMARY_FIELDS = [
  "id", "title", "goal", "status", "adapterMode", "supervisorAgentId", "supervisorAgentName",
  "budgetCapUsd", "maxTokens", "supervisorMode", "supervisorModeActive", "maxCycles", "maxWorkers",
  "requireHumanApproval", "autonomyPolicy", "topologyId", "topologyName", "supervisorNodeId",
  "projectScopeId", "projectIds", "projects", "cycle", "costUsd", "tokens", "cachedTokens", "totalTokens",
  "prUrl", "baseRef", "createdAt", "startedAt", "finishedAt", "elapsedSec", "error", "summary",
  "result", "resultSource", "resultExcerpt", "escalation", "supervisorBusy", "parentMissionId",
  "pipelineRunId", "pipelineStepId", "followUp", "parentMission", "domain", "childMissionIds",
  "childMissions", "repoPath", "targetNode", "archived", "archivedAt",
];

export function summarizeMission(m) {
  if (!m || typeof m !== "object") return m;
  if (m.summaryView) return m;
  const out = {};
  for (const k of SUMMARY_FIELDS) if (m[k] !== undefined) out[k] = m[k];
  out.workers = (m.workers || []).map((w) => ({
    id: w.id,
    runId: w.runId || null,
    status: w.status,
    role: w.role,
    agentName: w.agentName,
    topologyNodeId: w.topologyNodeId || null,
    branch: w.branch || null,
    prUrl: w.prUrl || null,
    startedAt: w.startedAt || null,
    finishedAt: w.finishedAt || null,
  }));
  out.workerCount = out.workers.length;
  out.summaryView = true;
  return out;
}

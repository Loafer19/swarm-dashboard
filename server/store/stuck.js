// Marks runs (and the agents that own them) that have gone silent, and separately
// flags agents whose latest run failed. A failed run is never "stuck":
//   stuck  = an active run that is silent past the threshold or reports a stuck liveness
//   failed = a run that ended with status "failed"

export const ACTIVE = new Set(["running", "queued", "starting"]);

export function stuckAfterMs() {
  const n = Number(process.env.STUCK_AFTER_MIN ?? 15);
  return (Number.isFinite(n) && n > 0 ? n : 15) * 60000;
}

function livenessStuck(value) {
  return /stuck|stale|hung|unresponsive|timeout/i.test(String(value || ""));
}

export function annotateStuck(runs, agents, now = Date.now()) {
  const threshold = stuckAfterMs();
  for (const run of runs || []) {
    const active = ACTIVE.has(run.status);
    const failed = run.status === "failed";
    const ref = run.lastOutputAt || run.startedAt || run.createdAt;
    const refMs = ref ? new Date(ref).getTime() : NaN;
    const age = Number.isFinite(refMs) ? Math.max(0, now - refMs) : 0;
    const silent = active && Number.isFinite(refMs) && age >= threshold;
    const stuck = Boolean(!failed && ((active && livenessStuck(run.liveness)) || silent));
    run.stuck = stuck;
    run.stuckSince = stuck && Number.isFinite(refMs) ? new Date(refMs).toISOString() : null;
    run.stuckMinutes = stuck ? Math.max(0, Math.round(age / 60000)) : 0;
    run.failed = failed;
    if (failed) {
      const endRef = run.finishedAt || run.createdAt || run.startedAt;
      const endMs = endRef ? new Date(endRef).getTime() : NaN;
      run.failedMinutes = Number.isFinite(endMs) ? Math.max(0, Math.round((now - endMs) / 60000)) : 0;
    } else {
      run.failedMinutes = 0;
    }
  }
  const byCreated = (a, b) => new Date(b.createdAt || b.startedAt || 0) - new Date(a.createdAt || a.startedAt || 0);
  for (const agent of agents || []) {
    const mine = (runs || []).filter((r) => r.agentId === agent.id).sort(byCreated);
    const pick = mine.find((r) => r.stuck && ACTIVE.has(r.status)) || null;
    agent.stuck = Boolean(pick);
    agent.stuckSince = pick?.stuckSince || null;
    agent.stuckMinutes = pick?.stuckMinutes || 0;
    agent.stuckRunId = pick?.id || null;
    const latest = mine[0];
    const failedPick = !pick && latest && latest.status === "failed" ? latest : null;
    agent.failed = Boolean(failedPick);
    agent.failedRunId = failedPick?.id || null;
    agent.failedMinutes = failedPick?.failedMinutes || 0;
  }
}

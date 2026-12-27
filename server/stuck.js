// Marks runs (and the agents that own them) that have gone silent or failed.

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
    const stuck = Boolean(failed || (active && livenessStuck(run.liveness)) || silent);
    run.stuck = stuck;
    run.stuckSince = stuck && Number.isFinite(refMs) ? new Date(refMs).toISOString() : null;
    run.stuckMinutes = stuck ? Math.max(0, Math.round(age / 60000)) : 0;
  }
  const byCreated = (a, b) => new Date(b.createdAt || b.startedAt || 0) - new Date(a.createdAt || a.startedAt || 0);
  for (const agent of agents || []) {
    const mine = (runs || []).filter((r) => r.agentId === agent.id).sort(byCreated);
    const activeStuck = mine.find((r) => r.stuck && ACTIVE.has(r.status));
    const latest = mine[0];
    const pick = activeStuck || (latest && latest.status === "failed" && latest.stuck ? latest : null);
    agent.stuck = Boolean(pick);
    agent.stuckSince = pick?.stuckSince || null;
    agent.stuckMinutes = pick?.stuckMinutes || 0;
    agent.stuckRunId = pick?.id || null;
  }
}

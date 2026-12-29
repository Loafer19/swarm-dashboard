// Mission watchdog policy. Workers already marked stuck stay eligible for
// nudge / respawn. The strike clock (heartbeat timeout or repeated errors)
// is unchanged, so a fresh steer is not immediately escalated again.

const ACTIVE_WORKER = new Set(["pending", "running", "starting", "queued", "in_progress"]);

export function noteAdapterStuck(worker) {
  if (!worker) return;
  worker.status = "stuck";
  worker._stuckByWatchdog = true;
}

export function decideWatchdogAction(worker, {
  now = Date.now(),
  timeoutMs = 300000,
  maxNudges = 2,
  maxRespawns = 2,
  errorLoopAt = 3,
} = {}) {
  if (!worker || (!ACTIVE_WORKER.has(worker.status) && worker.status !== "stuck")) {
    return { action: "skip", timedOut: false, errorLoop: false };
  }
  const lastRaw = worker.lastActivityAt || worker.startedAt || now;
  const last = new Date(lastRaw).getTime();
  const timedOut = Number.isFinite(last) && Number.isFinite(timeoutMs) && now - last >= timeoutMs;
  const errorLoop = (worker._errorRepeatCount || 0) >= errorLoopAt;
  if (!timedOut && !errorLoop) return { action: "wait", timedOut, errorLoop };
  if ((worker.nudgeCount || 0) < maxNudges) return { action: "nudge", timedOut, errorLoop };
  if ((worker.respawnCount || 0) < maxRespawns) return { action: "respawn", timedOut, errorLoop };
  return { action: "fail", timedOut, errorLoop };
}

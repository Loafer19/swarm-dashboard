const STOPS = [[47, 107, 255], [61, 220, 151], [245, 197, 66], [255, 85, 0], [255, 45, 85]];
const ACTIVE = new Set(["running", "queued", "starting"]);

export function heatColor(t) {
  const x = Math.max(0, Math.min(1, Number(t) || 0)) * (STOPS.length - 1);
  const i = Math.min(STOPS.length - 2, Math.floor(x));
  const f = x - i;
  const rgb = STOPS[i].map((v, k) => Math.round(v + (STOPS[i + 1][k] - v) * f));
  return "#" + rgb.map((n) => n.toString(16).padStart(2, "0")).join("");
}

export function scoreAgents(state, { at = null, costs = null } = {}) {
  const now = at || Date.now();
  const hour = 3600000;
  const rows = (state?.agents || []).map((agent) => {
    let active = 0;
    if (at) {
      for (const run of state.runs || []) {
        if (run.agentId !== agent.id) continue;
        const start = new Date(run.startedAt || run.createdAt || 0).getTime();
        if (!Number.isFinite(start)) continue;
        const end = run.finishedAt ? new Date(run.finishedAt).getTime() : Date.now();
        if (start <= at && at < end) active += 1;
      }
    } else {
      active = (state.runs || []).filter((r) => r.agentId === agent.id && ACTIVE.has(r.status)).length;
    }
    const queue = (state.issues || []).filter((i) => i.assigneeAgentId === agent.id && ["todo", "in_progress", "blocked"].includes(i.status)).length;
    let burn = 0;
    const events = costs || null;
    if (events) {
      for (const event of events) {
        if (event.agentId !== agent.id) continue;
        const t = new Date(event.at || 0).getTime();
        if (t > now - hour && t <= now + 1000) burn += Number(event.costCents) || 0;
      }
    } else {
      for (const run of state.runs || []) {
        if (run.agentId !== agent.id) continue;
        const t = new Date(run.finishedAt || run.lastOutputAt || run.startedAt || 0).getTime();
        if (t > now - hour && t <= now + 1000) burn += Number(run.costCents) || 0;
      }
    }
    const raw = active * 1.4 + Math.min(queue, 8) * 0.35 + Math.min(burn, 400) / 400;
    return { id: agent.id, active, queue, burn, raw };
  });
  const max = Math.max(0.0001, ...rows.map((r) => r.raw));
  return new Map(rows.map((r) => [r.id, { heatT: r.raw <= 0 ? 0 : r.raw / max, heatMeta: r }]));
}

export function pickHandoffs(state) {
  const list = state?.handoffs || [];
  if (state?.replayAt) return list.slice(0, 10);
  const now = Date.now();
  return [...list].filter((h) => {
    const age = now - new Date(h.at || 0).getTime();
    return age >= -60000 && age <= 6 * 3600000;
  }).sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0)).slice(0, 10);
}

export const HANDOFF_COLORS = {
  delegation: "#ff5500",
  subtask: "#38bdf8",
  review: "#a78bfa",
  handoff: "#f5c542",
};

// Slim dashboard snapshot. The full /api/state carries every issue description
// (worker prompts) and every run result and stdout/stderr tail. The web UI only
// shows an issue description in the Inspector, which loads it on demand from
// GET /api/issues/:id, and run output comes from the run preview / logs routes.
// ?slim=1 (and the dashboard socket) drop those heavy fields; the default
// /api/state response stays unchanged for any other client.
export function slimState(state) {
  if (!state || typeof state !== "object") return state;
  const issues = Array.isArray(state.issues)
    ? state.issues.map((issue) => {
      if (!issue || typeof issue !== "object" || !("description" in issue)) return issue;
      const { description, ...rest } = issue;
      return { ...rest, hasDescription: Boolean(description) };
    })
    : state.issues;
  const runs = Array.isArray(state.runs)
    ? state.runs.map((run) => {
      if (!run || typeof run !== "object") return run;
      const { result, stdoutTail, stderrTail, ...rest } = run;
      return rest;
    })
    : state.runs;
  return { ...state, issues, runs, slim: true };
}

export function findIssue(state, id) {
  const key = String(id || "");
  return (state?.issues || []).find((i) => i && (i.id === key || i.identifier === key)) || null;
}

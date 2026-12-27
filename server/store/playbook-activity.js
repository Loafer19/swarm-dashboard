// Demo-mode structured activity for playbook steps.
// Produces heartbeat-style log rows (same shape as Paperclip heartbeat_run_events via mapLog)
// so the console ActivityStream renders files read/edited/created, bash checks, commits, PRs and usage.

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
}

function shaOf(seed) {
  const a = hash(seed).toString(16).padStart(8, "0");
  const b = hash(seed + ":b").toString(16).padStart(8, "0");
  return (a + b).slice(0, 10);
}

function slugOf(task) {
  const s = String(task || "task").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).replace(/-$/, "");
  return s || "task";
}

const REPO = "https://github.com/fable-swarm/harbor/";

function roleOf(label) {
  const l = String(label || "").toLowerCase();
  if (/plan|analy|research/.test(l)) return "plan";
  if (/ui|ux|design|audit/.test(l)) return "ui";
  if (/review/.test(l)) return "review";
  if (/verif|qa|test/.test(l)) return "verify";
  if (/deploy|release|ship/.test(l)) return "deploy";
  if (/refactor/.test(l)) return "refactor";
  return "code";
}

function read(path, summary, u) {
  return { type: "tool.execution.completed", message: "read_file " + path, payload: { toolName: "read_file", status: "completed", summary, files: [{ path, action: "read" }], usage: u } };
}
function edit(path, summary, u) {
  return { type: "tool", message: "edit " + path, payload: { tool: "edit", status: "ok", summary, files: [{ path, action: "edited" }], usage: u } };
}
function create(path, summary, u) {
  return { type: "tool", message: "write_file " + path, payload: { tool: "write_file", status: "ok", summary, files: [{ path, action: "created" }], usage: u } };
}
function bash(command, summary, u, callId) {
  return { type: "tool.execution.completed", message: "bash " + command, payload: { toolName: "bash", toolCallId: callId, status: "completed", command, summary, usage: u } };
}
function plan(summary, u) {
  return { type: "step", message: "step · " + summary, payload: { tool: "plan", status: "ok", summary, usage: u } };
}
function commit(sha, subject, u) {
  const url = REPO + "commit/" + sha;
  return { type: "tool", message: "[playbook " + sha + "] " + subject + "\n" + url, payload: { tool: "git", status: "ok", command: 'git commit -m "' + subject + '"', commit: { sha, url, subject }, usage: u } };
}
function pr(number, title, u) {
  const url = REPO + "pull/" + number;
  return { type: "tool", message: "opened " + url, payload: { tool: "gh", status: "ok", command: "gh pr create --fill", summary: "opened pull request #" + number, pr: { number, url, title }, usage: u } };
}

function scriptFor(run, s, idx) {
  const slug = slugOf(run.task);
  const branch = "playbook/" + String(run.id || "").slice(-6);
  const seed = String(run.id) + ":" + idx;
  const sha = shaOf(seed);
  const prNo = 40 + (hash(seed) % 50);
  const short = String(run.task || "").length > 70 ? String(run.task).slice(0, 67) + "…" : String(run.task || "");
  const role = roleOf(s.label);
  const cid = (n) => seed + ":bash:" + n;
  if (role === "plan") {
    return [
      plan("Investigate «" + short + "» and draft the plan", null),
      read("README.md", "Read project overview", null),
      read("src/" + slug + "/index.ts", "Located the entry point for the task", null),
      bash("rg -n \"" + slug.split("-")[0] + "\" src", "Found 6 references in 3 files", null, cid(1)),
      read("tests/" + slug + ".test.ts", "Checked existing coverage", null),
      create("notes/" + slug + "-plan.md", "Wrote the plan: files to touch, fix approach, verification steps", null),
    ];
  }
  if (role === "refactor") {
    return [
      plan("Apply top refactorings for «" + short + "»", null),
      read("src/lib/fetch.ts", "Read duplicated fetch helpers", null),
      edit("src/lib/fetch.ts", "Merged duplicated helpers into one", null),
      edit("src/views/" + slug + ".tsx", "Split oversized view component", null),
      bash("npm run lint", "Lint clean", null, cid(1)),
      commit(sha, "refactor: " + slug, null),
    ];
  }
  if (role === "ui") {
    return [
      plan("Audit the UI for «" + short + "» at 1440 and 390", null),
      bash("npx playwright screenshot --viewport 1440x900 preview", "Captured desktop preview", null, cid(1)),
      read("screenshots/desktop.png", "Checked spacing and contrast", null),
      bash("npx playwright screenshot --viewport 390x844 preview", "Captured mobile preview", null, cid(2)),
      edit("src/views/" + slug + ".tsx", "Fixed mobile overflow and contrast", null),
      create("notes/" + slug + "-ui-audit.md", "Audit report: 2 fixes, no overflow remaining", null),
      commit(sha, "fix(ui): " + slug + " audit fixes", null),
    ];
  }
  if (role === "review") {
    return [
      plan("Review the fix for «" + short + "»", null),
      bash("git diff --stat", "Diff scoped to the task, 4 files changed", null, cid(1)),
      read("src/" + slug + "/index.ts", "Reviewed the change", null),
      read("tests/" + slug + ".test.ts", "Reviewed the regression test", null),
      bash("npm test -- --run " + slug, "18 passed, 0 failed", null, cid(2)),
      bash("git push -u origin HEAD", "Pushed the playbook branch", null, cid(3)),
      pr(prNo, "Fix: " + short, null),
    ];
  }
  if (role === "verify") {
    return [
      plan("Verify the refactor for «" + short + "»", null),
      read("src/lib/fetch.ts", "Checked refactored helpers", null),
      bash("npm test", "42 passed, 0 failed", null, cid(1)),
      bash("npm run lint && npm run typecheck", "Lint and typecheck clean", null, cid(2)),
      create("notes/" + slug + "-verify.md", "Verification summary: all checks green", null),
    ];
  }
  if (role === "deploy") {
    return [
      plan("Deploy «" + short + "»", null),
      bash("npm run build", "Build succeeded", null, cid(1)),
      bash("deploy preview", "Preview deployed", null, cid(2)),
      read("preview/healthz", "Health check 200", null),
    ];
  }
  return [
    plan("Implement the plan for «" + short + "» on the playbook branch", null),
    read("notes/" + slug + "-plan.md", "Read the plan from the previous step", null),
    read("src/" + slug + "/index.ts", "Read the module to change", null),
    edit("src/" + slug + "/index.ts", "Applied the fix", null),
    create("tests/" + slug + ".test.ts", "Added a regression test", null),
    bash("npm test -- --run " + slug, "18 passed, 0 failed", null, cid(1)),
    commit(sha, "fix: " + slug, null),
  ];
}

// Refresh s.logs for a demo step according to its progress. Returns true if the visible log count changed.
export function syncDemoStepLogs(run, s, idx) {
  if (!s.startedAt || ["pending", "waiting_approval", "waiting_gate"].includes(s.status)) return false;
  const script = scriptFor(run, s, idx);
  const done = s.status === "done" || s.status === "succeeded";
  let frac = 1;
  if (!done) {
    if (s.simDurationSec) frac = Math.min(1, (s.simElapsedSec || 0) / s.simDurationSec);
    else frac = 1;
    if (["running", "starting"].includes(s.status)) frac = Math.min(0.999, frac);
  }
  // First event appears right away; the rest are spread across the step.
  let count = Math.min(script.length, 1 + Math.floor(frac * script.length));
  if (done) count = script.length;
  if (!done && !["running", "starting"].includes(s.status)) count = Math.max(1, Math.min(script.length, 1 + Math.floor(frac * script.length)));
  const prev = Array.isArray(s.logs) ? s.logs.length : 0;
  if (prev === count && Array.isArray(s.logs)) return false;

  const totalTokens = Number(done ? s.tokens : (s.simTokens || s.tokens) || 0);
  const totalCost = Number(done ? s.costUsd : (s.simCost || s.costUsd) || 0);
  const startMs = new Date(s.startedAt).getTime();
  const endMs = s.finishedAt ? new Date(s.finishedAt).getTime() : Date.now();
  const span = Math.max(1000, endMs - startMs);
  const weights = script.map((_, i) => 0.7 + ((hash(String(run.id) + idx + i) % 60) / 100));
  const wSum = weights.reduce((a, b) => a + b, 0);
  const runKey = run.id + ":" + idx;
  s.logs = script.slice(0, count).map((ev, i) => {
    const share = weights[i] / wSum;
    const tok = Math.round(totalTokens * share);
    const input = Math.round(tok * 0.78);
    const usage = { inputTokens: input, outputTokens: tok - input, costCents: Math.round(totalCost * share * 10000) / 100 };
    const row = {
      runId: runKey,
      agentId: s.agentId || null,
      seq: i,
      type: ev.type,
      stream: "stdout",
      level: "info",
      message: ev.message,
      at: new Date(startMs + (span * (i + 0.5)) / script.length).toISOString(),
      payload: { ...ev.payload, usage },
    };
    if (!done && ["running", "starting"].includes(s.status) && i === count - 1 && count < script.length) {
      row.payload.status = "started";
    }
    return row;
  });
  return true;
}

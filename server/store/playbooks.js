// Playbooks: preset + custom agent chains, run history, and the sequential execution engine.
// Persisted in the data dir (/data on the Dokploy volume) as playbooks.json and playbook-runs.json.
import crypto from "node:crypto";
import { readJson, writeJson } from "./data-dir.js";
import { pool, pc, uuid, q, fetchLogs, PAPERCLIP_API_KEY } from "../adapters/paperclip.js";
import { getActiveAdapter } from "../adapters/registry.js";
import { syncDemoStepLogs } from "./playbook-activity.js";

const PLAYBOOKS_FILE = "playbooks.json";
const RUNS_FILE = "playbook-runs.json";
const TICK_MS = 500;
const MAX_RUNS = 200;
const LIVE_START_TIMEOUT_MS = Number(process.env.PLAYBOOK_START_TIMEOUT_MS || 10 * 60 * 1000);
const LIVE_STEP_TIMEOUT_MS = Number(process.env.PLAYBOOK_STEP_TIMEOUT_MS || 3 * 60 * 60 * 1000);
const ACTIVE_RUN = new Set(["running", "waiting_approval"]);
const PAPERCLIP_ACTIVE = new Set(["running", "queued", "starting", "scheduled"]);

const uid = (p) => p + "_" + crypto.randomBytes(6).toString("hex");
const nowIso = () => new Date().toISOString();
const clampNum = (v, min, max, fallback) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

function step(label, promptTemplate, estimatedSec, extra = {}) {
  return { id: uid("st"), label, agentId: null, promptTemplate, requireApproval: false, estimatedSec, ...extra };
}

export function presetPlaybooks() {
  const at = "2026-12-27T00:00:00.000Z";
  return [
    {
      id: "pb-bugfix",
      name: "Bugfix PR",
      description: "Reproduce, fix, and review a bug, then open a PR after your approval.",
      budgetCapUsd: 10,
      approveBeforePush: true,
      builtin: true,
      steps: [
        step("Planner", "You are the planner. Investigate this bug and write a short fix plan with the files to touch and how to verify it.\n\nTask:\n{{task}}", 60),
        step("Coder", "You are the coder. Implement the fix from the plan below, add or update tests, and commit to a branch. Do not push yet.\n\nTask:\n{{task}}\n\nPlan from the previous step:\n{{prev_output}}", 180),
        step("Reviewer", "You are the reviewer. Review the fix below against the task, run the checks, and if it is good push the branch and open a pull request.\n\nTask:\n{{task}}\n\nFix summary:\n{{prev_output}}", 90),
      ],
      createdAt: at,
      updatedAt: at,
    },
    {
      id: "pb-feature-ui",
      name: "Feature + UI Audit",
      description: "Plan and build a feature, audit the UI/UX in the browser, then review before push.",
      budgetCapUsd: 15,
      approveBeforePush: true,
      builtin: true,
      steps: [
        step("Planner", "You are the planner. Break this feature into implementation steps and acceptance criteria.\n\nTask:\n{{task}}", 90),
        step("Coder", "You are the coder. Implement the feature according to the plan and commit to a branch. Do not push yet.\n\nTask:\n{{task}}\n\nPlan:\n{{prev_output}}", 300),
        step("UI/UX Auditor", "You are the UI/UX auditor. Open the preview in a browser at desktop and mobile widths, check the feature against the task, fix visual issues, and report findings.\n\nTask:\n{{task}}\n\nImplementation:\n{{prev_output}}", 180),
        step("Reviewer", "You are the reviewer. Review the code and the UI audit, and if everything is good push the branch and open a pull request.\n\nTask:\n{{task}}\n\nAudit:\n{{prev_output}}", 90),
      ],
      createdAt: at,
      updatedAt: at,
    },
    {
      id: "pb-nightly-refactor",
      name: "Nightly Refactor",
      description: "Analyze hot spots, refactor safely, and verify with the test suite. Runs unattended.",
      budgetCapUsd: 8,
      approveBeforePush: false,
      builtin: true,
      steps: [
        step("Analyzer", "You are the analyzer. Find refactoring candidates for this scope and rank them by risk and value.\n\nTask:\n{{task}}", 60),
        step("Refactorer", "You are the refactorer. Apply the top refactorings below without changing behavior, and commit them.\n\nTask:\n{{task}}\n\nCandidates:\n{{prev_output}}", 240),
        step("Verifier", "You are the verifier. Run the tests and linters on the refactor, fix anything broken, and summarize the result.\n\nTask:\n{{task}}\n\nRefactor summary:\n{{prev_output}}", 120),
      ],
      createdAt: at,
      updatedAt: at,
    },
  ];
}

function bad(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function cleanSteps(raw, prevSteps = []) {
  if (!Array.isArray(raw) || !raw.length) throw bad("at least one step is required");
  if (raw.length > 12) throw bad("at most 12 steps");
  return raw.map((s, i) => {
    const label = String(s?.label || "").trim().slice(0, 60);
    if (!label) throw bad("step " + (i + 1) + " needs a label");
    const id = s?.id && prevSteps.some((p) => p.id === s.id) ? String(s.id) : uid("st");
    return {
      id,
      label,
      agentId: s?.agentId ? String(s.agentId).slice(0, 80) : null,
      promptTemplate: String(s?.promptTemplate ?? "{{task}}").slice(0, 6000),
      requireApproval: Boolean(s?.requireApproval),
      estimatedSec: Math.round(clampNum(s?.estimatedSec, 5, 86400, 120)),
    };
  });
}

function cleanPlaybook(body, prev = null) {
  const name = body.name != null ? String(body.name).trim().slice(0, 80) : prev?.name;
  if (!name) throw bad("name is required");
  const out = {
    name,
    description: body.description != null ? String(body.description).trim().slice(0, 400) : (prev?.description || ""),
    budgetCapUsd: Math.round(clampNum(body.budgetCapUsd, 0, 100000, prev?.budgetCapUsd ?? 10) * 100) / 100,
    approveBeforePush: body.approveBeforePush != null ? Boolean(body.approveBeforePush) : Boolean(prev?.approveBeforePush),
    steps: body.steps != null ? cleanSteps(body.steps, prev?.steps || []) : (prev?.steps || cleanSteps([{ label: "Step 1" }])),
  };
  return out;
}

export function renderPrompt(template, task, prevOutput) {
  return String(template || "{{task}}")
    .replaceAll("{{task}}", task || "")
    .replaceAll("{{prev_output}}", prevOutput || "(no previous output)");
}

// Role keywords used to auto-match a step label to an agent when no agent is chosen.
const ROLE_HINTS = [
  [/plan|analy|research/i, /pm|planner|research|analyst|ceo|product|manager/i],
  [/ui|ux|design|audit/i, /design|ui|ux/i],
  [/review|verif|qa|test/i, /review|qa|test/i],
  [/code|refactor|implement|engineer|deploy|build/i, /engineer|develop|coder|implement/i],
  [/ops|deploy/i, /ops|devops/i],
];

export function matchAgent(agents, stepDef) {
  const list = (agents || []).filter((a) => a.rawStatus !== "terminated");
  if (!list.length) return null;
  if (stepDef.agentId) {
    const chosen = list.find((a) => a.id === stepDef.agentId);
    if (chosen) return chosen;
  }
  const label = String(stepDef.label || "").toLowerCase();
  const byName = list.find((a) => label && (String(a.name || "").toLowerCase().includes(label) || String(a.title || "").toLowerCase() === label));
  if (byName) return byName;
  for (const [labelRe, roleRe] of ROLE_HINTS) {
    if (!labelRe.test(label)) continue;
    const hit = list.find((a) => roleRe.test(String(a.role || "") + " " + String(a.title || "") + " " + String(a.capabilities || "")));
    if (hit) return hit;
  }
  return list.find((a) => a.status === "idle") || list[0];
}

export function createPlaybooks({ memory, refresh }) {
  let playbooks = null;
  let runs = null;
  let timer = null;
  let lastPersist = 0;
  let ticking = false;

  const mode = () => {
    try {
      const id = getActiveAdapter().id;
      if (id === "paperclip" || id === "local" || id === "demo") return id;
    } catch { /* registry is ready before the first request */ }
    return pool ? "paperclip" : "demo";
  };

  function loadPlaybooks() {
    if (playbooks) return playbooks;
    const raw = readJson(PLAYBOOKS_FILE, null);
    if (raw && Array.isArray(raw.playbooks)) {
      playbooks = raw.playbooks;
      // Make sure presets exist (e.g. after an upgrade) without overwriting edits.
      let changed = false;
      for (const p of presetPlaybooks()) {
        if (!playbooks.some((x) => x.id === p.id) && !(raw.removedBuiltins || []).includes(p.id)) { playbooks.push(p); changed = true; }
      }
      if (changed) savePlaybooks();
    } else {
      playbooks = presetPlaybooks();
      savePlaybooks();
    }
    return playbooks;
  }

  function savePlaybooks() {
    writeJson(PLAYBOOKS_FILE, { version: 1, playbooks: playbooks || [] });
  }

  function loadRuns() {
    if (runs) return runs;
    const raw = readJson(RUNS_FILE, null);
    runs = raw && Array.isArray(raw.runs) ? raw.runs : [];
    // Resume: a restart loses in-memory timers, but persisted runs keep their state.
    for (const r of runs) {
      if (r.status === "running") {
        const s = r.steps[r.currentStepIndex];
        if (s && s.status === "running" && r.mode === "demo" && s.simStartedAt) {
          // keep going; tick continues from simStartedAt
        }
      }
    }
    return runs;
  }

  function saveRuns() {
    if (!runs) return;
    if (runs.length > MAX_RUNS) {
      const keep = [];
      let finished = 0;
      for (const r of runs) {
        if (ACTIVE_RUN.has(r.status)) keep.push(r);
        else if (finished < MAX_RUNS) { keep.push(r); finished++; }
      }
      runs = keep;
    }
    writeJson(RUNS_FILE, { version: 1, runs });
    lastPersist = Date.now();
  }

  // ---------- derived progress ----------
  function historyAvgSec(playbookId, stepId, label) {
    const vals = [];
    for (const r of loadRuns()) {
      if (r.mode === "demo") continue; // demo durations are compressed; don't skew real estimates
      for (const s of r.steps) {
        if (s.status !== "done" || !s.durationSec) continue;
        if ((r.playbookId === playbookId && s.stepId === stepId) || s.label === label) vals.push(s.durationSec);
      }
    }
    if (!vals.length) return null;
    return vals.reduce((a, b) => a + b, 0) / vals.length;
  }

  function stepElapsedSec(s, now) {
    if (!s.startedAt) return 0;
    const end = s.finishedAt ? new Date(s.finishedAt).getTime() : now;
    return Math.max(0, (end - new Date(s.startedAt).getTime()) / 1000 - (s.pausedSec || 0));
  }

  function decorate(run) {
    const now = Date.now();
    const steps = run.steps.map((s, i) => {
      if (run.mode === "demo") { try { syncDemoStepLogs(run, s, i); } catch {} }
      const { logs, ...rest } = s;
      return { ...rest, logCount: Array.isArray(logs) ? logs.length : undefined, elapsedSec: Math.round(stepElapsedSec(s, now) * 10) / 10 };
    });
    const weights = run.steps.map((s) => s.expectedSec || s.estimatedSec || 60);
    const totalW = weights.reduce((a, b) => a + b, 0) || 1;
    let doneW = 0;
    let eta = 0;
    run.steps.forEach((s, i) => {
      const w = weights[i];
      if (s.status === "done") { doneW += w; return; }
      if (s.status === "running") {
        const el = stepElapsedSec(s, now);
        let frac;
        if (run.mode === "demo" && s.simDurationSec) frac = Math.min(0.97, (s.simElapsedSec || 0) / s.simDurationSec);
        else frac = Math.min(0.95, el / Math.max(1, w));
        doneW += w * frac;
        eta += run.mode === "demo" ? Math.max(0, w * (1 - frac)) : Math.max(w * 0.05, w - el);
        return;
      }
      if (["pending", "waiting_approval", "starting"].includes(s.status)) eta += w;
    });
    const terminal = !ACTIVE_RUN.has(run.status);
    let progressPct = Math.round((doneW / totalW) * 100);
    if (run.status === "done") progressPct = 100;
    progressPct = Math.max(0, Math.min(100, progressPct));
    const startedMs = new Date(run.startedAt).getTime();
    const endMs = run.finishedAt ? new Date(run.finishedAt).getTime() : now;
    const elapsedSec = Math.max(0, Math.round((endMs - startedMs) / 1000 - (run.pausedSec || 0)));
    const tokens = run.steps.reduce((a, s) => a + (s.tokens || 0), 0);
    const costUsd = Math.round(run.steps.reduce((a, s) => a + (s.costUsd || 0), 0) * 10000) / 10000;
    return {
      ...run,
      steps,
      tokens,
      costUsd,
      elapsedSec,
      progressPct,
      etaSec: terminal ? 0 : Math.round(eta),
      expectedTotalSec: Math.round(totalW),
    };
  }

  // ---------- notifications ----------
  function broadcast(run, force = false) {
    const decorated = decorate(run);
    try { memory.sendAll({ type: "playbook_run", run: decorated }); } catch {}
    if (memory.telegram && typeof memory.telegram.onPlaybookUpdate === "function") {
      Promise.resolve(memory.telegram.onPlaybookUpdate(decorated, { force })).catch(() => {});
    }
  }

  function broadcastList() {
    try { memory.sendAll({ type: "playbooks", playbooks: loadPlaybooks() }); } catch {}
  }

  async function telegram(text, rows) {
    const tg = memory.telegram;
    if (!tg || typeof tg.notify !== "function") return;
    try { await tg.notify(text, rows); } catch {}
  }

  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const usd = (n) => "$" + Number(n || 0).toFixed(2);

  function gateMessage(run, s, idx) {
    const d = decorate(run);
    return "<b>PLAYBOOK GATE</b> · " + esc(run.playbookName)
      + "\n" + esc(run.task).slice(0, 300)
      + "\nStep " + (idx + 1) + "/" + run.steps.length + " · <b>" + esc(s.label) + "</b> is waiting for your approval"
      + (s.gateReason === "push" ? " (approve before push)" : "")
      + "\nSpent " + usd(d.costUsd) + (run.budgetCapUsd ? " / $" + Number(run.budgetCapUsd).toFixed(2) : "") + " · " + Math.round(d.tokens).toLocaleString("en-US") + " tokens";
  }

  // ---------- engine ----------
  function ensureTimer() {
    if (timer) return;
    timer = setInterval(() => { tick().catch((e) => console.warn("playbooks tick: " + (e.message || e))); }, TICK_MS);
    timer.unref?.();
  }

  function stopTimerIfIdle() {
    if (!timer) return;
    if (loadRuns().some((r) => r.status === "running" || (r.cancelWatchUntil && Date.now() <= r.cancelWatchUntil))) return;
    clearInterval(timer);
    timer = null;
  }

  function currentStep(run) {
    return run.steps[run.currentStepIndex] || null;
  }

  function finishRun(run, status, error) {
    run.status = status;
    run.finishedAt = nowIso();
    if (error) run.error = String(error).slice(0, 500);
    run.gate = null;
    for (const s of run.steps) {
      if (["pending", "waiting_approval"].includes(s.status)) s.status = "skipped";
      if (["running", "starting"].includes(s.status)) {
        s.status = status === "done" ? "done" : "stopped";
        s.finishedAt = s.finishedAt || nowIso();
      }
    }
    saveRuns();
    const decorated = decorate(run);
    try { memory.sendAll({ type: "playbook_run", run: decorated }); } catch {}
    if (memory.telegram && typeof memory.telegram.onPlaybookFinish === "function") {
      Promise.resolve(memory.telegram.onPlaybookFinish(decorated)).catch(() => {});
    }
  }

  // ---------- cancelling Paperclip runs behind a step ----------
  const CANCEL_WATCH_MS = 15 * 60 * 1000;
  const cancelledPcRuns = new Set();

  function cancelPcRun(id) {
    if (!id || cancelledPcRuns.has(id)) return;
    cancelledPcRuns.add(id);
    pc("POST", "/heartbeat-runs/" + id + "/cancel", {}).catch(() => { cancelledPcRuns.delete(id); });
  }

  // Paperclip runs that belong to this step: the resolved runId, or runs on the step's issue
  // (or, before the issue id is known, runs of the step's agent started after dispatch).
  function matchingPcRuns(s) {
    const all = memory.state?.runs || [];
    if (memory.state?.source === "demo") return [];
    const since = new Date(s.dispatchedAt || s.startedAt || 0).getTime() - 5000;
    return all.filter((r) => {
      if (s.runId && r.id === s.runId) return true;
      if (!PAPERCLIP_ACTIVE.has(r.status)) return false;
      if (s.issueId) return r.issueId === s.issueId;
      if (s.agentId && r.agentId === s.agentId && !s.issueId && s.status !== "pending") {
        return new Date(r.createdAt || r.startedAt || 0).getTime() >= since && /playbook/i.test(String(r.issueTitle || ""));
      }
      return false;
    });
  }

  // Cancel whatever Paperclip run is behind step s. If the runId is not known yet, look it up,
  // and keep watching for a late-arriving run so it gets cancelled as soon as it appears.
  function cancelStepRuns(run, s) {
    if (!s) return;
    if (run.mode === "local") {
      s.cancelRequested = true;
      const local = getActiveAdapter();
      const ids = new Set();
      if (s.runId) ids.add(s.runId);
      const since = new Date(s.dispatchedAt || s.startedAt || 0).getTime() - 5000;
      for (const row of local.peekRuns?.() || []) {
        if (!PAPERCLIP_ACTIVE.has(row.status) && row.status !== "running") continue;
        if (s.runId && row.id === s.runId) ids.add(row.id);
        else if (s.issueId && row.issueId === s.issueId && new Date(row.createdAt || row.startedAt || 0).getTime() >= since) ids.add(row.id);
      }
      for (const id of ids) local.stopRun(id).catch(() => {});
      return;
    }
    if (run.mode !== "paperclip") return;
    if (s.runId) cancelPcRun(s.runId);
    for (const r of matchingPcRuns(s)) if (PAPERCLIP_ACTIVE.has(r.status)) cancelPcRun(r.id);
    s.cancelRequested = true;
    run.cancelWatchUntil = Date.now() + CANCEL_WATCH_MS;
    ensureTimer();
  }

  function sweepCancelled() {
    const now = Date.now();
    for (const run of loadRuns()) {
      if (!run.cancelWatchUntil) continue;
      if (ACTIVE_RUN.has(run.status) || now > run.cancelWatchUntil) {
        if (now > run.cancelWatchUntil) { run.cancelWatchUntil = null; saveRuns(); }
        continue;
      }
      if (run.mode !== "paperclip") continue;
      for (const s of run.steps) {
        if (!s.cancelRequested) continue;
        for (const r of matchingPcRuns(s)) {
          if (PAPERCLIP_ACTIVE.has(r.status)) {
            if (!s.runId) s.runId = r.id;
            cancelPcRun(r.id);
          }
        }
      }
    }
  }

  function checkBudget(run) {
    if (!run.budgetCapUsd || run.budgetCapUsd <= 0) return false;
    const cost = run.steps.reduce((a, s) => a + (s.costUsd || 0), 0);
    if (cost <= run.budgetCapUsd) return false;
    const s = currentStep(run);
    const wasActive = Boolean(s && ["running", "starting"].includes(s.status));
    finishRun(run, "budget_stopped", "Budget cap " + usd(run.budgetCapUsd) + " exceeded (" + usd(cost) + ")");
    if (wasActive) cancelStepRuns(run, s);
    if (!memory.telegram || typeof memory.telegram.onPlaybookFinish !== "function") {
      telegram("<b>PLAYBOOK BUDGET STOP</b> · " + esc(run.playbookName) + "\n" + esc(run.task).slice(0, 300)
        + "\nSpent " + usd(cost) + " > cap $" + Number(run.budgetCapUsd).toFixed(2) + (s ? "\nStopped at step " + esc(s.label) : ""));
    }
    return true;
  }

  function gateNeeded(run, idx) {
    const s = run.steps[idx];
    if (s.requireApproval) return "manual";
    if (run.approveBeforePush && idx === run.steps.length - 1) return "push";
    return null;
  }

  // Enter step idx: either pause on a gate or start it.
  function enterStep(run, idx) {
    run.currentStepIndex = idx;
    const s = run.steps[idx];
    const gate = s.approved ? null : gateNeeded(run, idx);
    if (gate) {
      s.status = "waiting_approval";
      s.gateReason = gate;
      run.status = "waiting_approval";
      run.gate = { stepIndex: idx, reason: gate, since: nowIso() };
      saveRuns();
      broadcast(run, true);
      if (memory.telegram && typeof memory.telegram.onPlaybookGate === "function") {
        Promise.resolve(memory.telegram.onPlaybookGate(decorate(run), s, idx)).catch(() => {});
      } else {
        telegram(gateMessage(run, s, idx), [[
          { text: "Approve", callback_data: "pb:approve:" + run.id },
          { text: "Reject", callback_data: "pb:reject:" + run.id },
        ]]);
      }
      return;
    }
    startStep(run, idx);
  }

  function prevOutput(run, idx) {
    for (let i = idx - 1; i >= 0; i--) if (run.steps[i].output) return run.steps[i].output;
    return "";
  }

  function startStep(run, idx) {
    const s = run.steps[idx];
    run.status = "running";
    run.gate = null;
    s.prompt = renderPrompt(s.promptTemplate, run.task, prevOutput(run, idx));
    s.startedAt = nowIso();
    const agents = memory.state?.agents || [];
    const agent = matchAgent(agents, s);
    s.agentId = agent?.id || s.agentId || null;
    s.agentName = agent?.name || null;
    s.expectedSec = Math.round(historyAvgSec(run.playbookId, s.stepId, s.label) || s.estimatedSec || 60);
    if (run.mode === "local") {
      s.status = "starting";
      s.tokens = 0;
      s.costUsd = 0;
      dispatchLocal(run, idx).catch((e) => {
        s.status = "failed";
        s.error = String(e.message || e).slice(0, 300);
        s.finishedAt = nowIso();
        finishRun(run, "failed", s.label + ": " + s.error);
      });
    } else if (run.mode === "demo") {
      s.status = "running";
      // Compressed, realistic-looking simulation: a few seconds per step.
      s.simDurationSec = Math.round((6 + Math.min(8, (s.estimatedSec || 60) / 40) + Math.random() * 2) * 10) / 10;
      s.simStartedAt = Date.now();
      s.simElapsedSec = 0;
      const base = { Planner: 9000, Analyzer: 11000, Coder: 42000, Refactorer: 38000, "UI/UX Auditor": 24000, Reviewer: 14000, Verifier: 12000 }[s.label] || 18000;
      s.simTokens = Math.round(base * (0.8 + Math.random() * 0.5));
      const rate = 0.9 + Math.random() * 0.6; // $ per 10k tokens
      s.simCost = Math.round((s.simTokens / 10000) * rate * 100) / 100;
      s.tokens = 0;
      s.costUsd = 0;
    } else {
      s.status = "starting";
      s.tokens = 0;
      s.costUsd = 0;
      dispatchLive(run, idx).catch((e) => {
        s.status = "failed";
        s.error = String(e.message || e).slice(0, 300);
        s.finishedAt = nowIso();
        finishRun(run, "failed", s.label + ": " + s.error);
      });
    }
    saveRuns();
    broadcast(run, true);
    ensureTimer();
  }

  async function dispatchLocal(run, idx) {
    const s = run.steps[idx];
    const local = getActiveAdapter();
    if (!s.agentId) throw new Error("no agent available for step " + s.label);
    const agent = (memory.state?.agents || []).find((a) => a.id === s.agentId);
    if (agent?.rawStatus === "paused") throw new Error(s.label + ": agent is paused");
    const title = ("[" + run.playbookName + " · " + (idx + 1) + "/" + run.steps.length + " " + s.label + "] " + run.task).slice(0, 200);
    const description = s.prompt + "\n\n---\nPlaybook run " + run.id + " · step " + (idx + 1) + " (" + s.label + "). When done, leave a short summary for the next step.";
    const issue = await local.createTask({
      title,
      description: description.slice(0, 8000),
      priority: "medium",
      status: "todo",
      assigneeAgentId: s.agentId,
      wake: true,
      source: "playbook",
    });
    s.issueId = issue.id;
    s.issueIdentifier = issue.identifier || null;
    s.runId = issue.runId || null;
    s.dispatchedAt = nowIso();
    if (!ACTIVE_RUN.has(run.status)) {
      s.cancelRequested = true;
      if (s.runId) local.stopRun(s.runId).catch(() => {});
      saveRuns();
      return;
    }
    if (s.status === "starting") s.status = "running";
    saveRuns();
    broadcast(run);
    setTimeout(() => refresh?.(true), 40);
  }

  async function dispatchLive(run, idx) {
    const s = run.steps[idx];
    if (!PAPERCLIP_API_KEY) throw new Error("Paperclip control is not configured (PAPERCLIP_API_KEY missing)");
    const companyId = memory.state?.company?.id;
    if (!companyId || !uuid(companyId)) throw new Error("company unknown");
    if (!s.agentId || !uuid(s.agentId)) throw new Error("no agent available for step " + s.label);
    const title = ("[" + run.playbookName + " · " + (idx + 1) + "/" + run.steps.length + " " + s.label + "] " + run.task).slice(0, 200);
    const description = s.prompt + "\n\n---\nPlaybook run " + run.id + " · step " + (idx + 1) + " (" + s.label + "). When done, leave a comment with a short summary for the next step.";
    const issue = await pc("POST", "/companies/" + companyId + "/issues", { title, description: description.slice(0, 8000), priority: "medium", status: "todo", assigneeAgentId: s.agentId });
    s.issueId = issue.id;
    s.issueIdentifier = issue.identifier || null;
    s.dispatchedAt = nowIso();
    if (!ACTIVE_RUN.has(run.status)) {
      // The playbook was stopped before Paperclip returned the issue: cancel whatever starts for it.
      s.cancelRequested = true;
      run.cancelWatchUntil = Date.now() + CANCEL_WATCH_MS;
      cancelStepRuns(run, s);
      saveRuns();
      return;
    }
    try {
      await pc("POST", "/agents/" + s.agentId + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason: "Swarm playbook: " + run.playbookName + " / " + s.label, payload: { issueId: issue.id } });
    } catch (e) {
      s.note = "wakeup failed: " + String(e.message || e).slice(0, 120);
    }
    if (s.status === "starting") s.status = "running";
    saveRuns();
    broadcast(run);
    setTimeout(() => refresh?.(true), 400);
  }

  async function liveOutput(run, s) {
    const parts = [];
    try {
      if (s.issueId && uuid(s.issueId)) {
        const rows = await q("select c.body, c.author_agent_id from issue_comments c where c.issue_id=$1 and c.deleted_at is null order by c.created_at desc limit 5", [s.issueId]);
        const mine = rows.filter((c) => !c.author_agent_id || c.author_agent_id === s.agentId);
        if (mine.length) parts.push(mine.reverse().map((c) => c.body).join("\n"));
      }
    } catch {}
    if (!parts.length && s.runId) {
      try {
        const logs = await fetchLogs([s.runId]);
        const text = logs.filter((l) => l.stream !== "stderr").map((l) => l.message).filter(Boolean).slice(-12).join("\n");
        if (text) parts.push(text);
      } catch {}
    }
    const head = (s.issueIdentifier ? s.issueIdentifier + " " : "") + s.label + " finished";
    return (parts.length ? parts.join("\n") : head).slice(-3000);
  }

  function advance(run, idx) {
    if (idx + 1 < run.steps.length) enterStep(run, idx + 1);
    else finishRun(run, "done");
  }

  function demoOutput(run, s) {
    const t = run.task.length > 80 ? run.task.slice(0, 77) + "…" : run.task;
    const samples = {
      Planner: "Plan for «" + t + "»: 1) reproduce and locate the cause, 2) change the affected module, 3) add a regression test, 4) verify on the preview.",
      Analyzer: "Found 3 refactor candidates for «" + t + "»: duplicated fetch helpers, oversized view component, stale feature flag.",
      Coder: "Implemented the change on branch playbook/" + run.id.slice(-6) + ", added tests, committed locally (not pushed).",
      Refactorer: "Applied 3 refactorings, no behavior change, committed locally.",
      "UI/UX Auditor": "Checked desktop 1440 and mobile 390: fixed spacing and contrast issues, no overflow remaining.",
      Reviewer: "Review passed: tests green, diff scoped to the task. Ready to push and open the PR.",
      Verifier: "Tests and lint pass after the refactor.",
    };
    return samples[s.label] || s.label + " finished «" + t + "».";
  }

  function tickDemo(run) {
    const idx = run.currentStepIndex;
    const s = run.steps[idx];
    if (!s || s.status !== "running") return;
    const el = (Date.now() - s.simStartedAt) / 1000;
    s.simElapsedSec = Math.min(s.simDurationSec, el);
    const frac = Math.min(1, el / s.simDurationSec);
    // Ease the counters so they tick up smoothly.
    s.tokens = Math.round(s.simTokens * frac);
    s.costUsd = Math.round(s.simCost * frac * 10000) / 10000;
    if (checkBudget(run)) return;
    if (frac >= 1) {
      s.status = "done";
      s.finishedAt = nowIso();
      s.durationSec = Math.round(stepElapsedSec(s, Date.now()) * 10) / 10;
      s.tokens = s.simTokens;
      s.costUsd = s.simCost;
      s.output = demoOutput(run, s);
      if (checkBudget(run)) return;
      advance(run, idx);
      return;
    }
    broadcast(run);
    if (Date.now() - lastPersist > 5000) saveRuns();
  }

  async function tickLive(run) {
    const idx = run.currentStepIndex;
    const s = run.steps[idx];
    if (!s || !["running", "starting"].includes(s.status)) return;
    if (!memory.state || memory.state.source === "demo") return;
    const runsAll = memory.state.runs || [];
    let pr = s.runId ? runsAll.find((r) => r.id === s.runId) : null;
    if (!pr && s.issueId) {
      const since = new Date(s.dispatchedAt || s.startedAt).getTime() - 5000;
      const cands = runsAll.filter((r) => r.issueId === s.issueId && new Date(r.createdAt || r.startedAt || 0).getTime() >= since);
      pr = cands.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))[0] || null;
      if (pr) { s.runId = pr.id; if (pr.agentId && pr.agentId !== s.agentId) { s.agentId = pr.agentId; s.agentName = memory.state.agents?.find((a) => a.id === pr.agentId)?.name || s.agentName; } }
    }
    if (pr) {
      s.tokens = (pr.inputTokens || 0) + (pr.outputTokens || 0);
      s.costUsd = Math.round(Number(pr.costCents || 0)) / 100;
      if (s.status === "starting") s.status = "running";
    }
    if (checkBudget(run)) return;
    const age = Date.now() - new Date(s.startedAt).getTime();
    if (!pr) {
      // Maybe the agent already finished the issue without a run visible in the 24h window.
      const issue = (memory.state.issues || []).find((i) => i.id === s.issueId);
      if (issue && ["done", "in_review"].includes(issue.status) && age > 15000) {
        s.status = "done";
        s.finishedAt = nowIso();
        s.output = await liveOutput(run, s);
        advance(run, idx);
        return;
      }
      if (age > LIVE_START_TIMEOUT_MS) {
        s.status = "failed";
        s.error = "agent did not start a run in time";
        s.finishedAt = nowIso();
        finishRun(run, "failed", s.label + ": " + s.error);
      } else broadcast(run);
      return;
    }
    if (PAPERCLIP_ACTIVE.has(pr.status)) {
      if (age > LIVE_STEP_TIMEOUT_MS) {
        pc("POST", "/heartbeat-runs/" + pr.id + "/cancel", {}).catch(() => {});
        s.status = "failed";
        s.error = "step timed out";
        s.finishedAt = nowIso();
        finishRun(run, "timed_out", s.label + " timed out");
        return;
      }
      broadcast(run);
      return;
    }
    s.finishedAt = pr.finishedAt || nowIso();
    s.durationSec = Math.round(stepElapsedSec(s, Date.now()) * 10) / 10;
    if (pr.status === "succeeded" || pr.status === "completed") {
      s.status = "done";
      s.output = await liveOutput(run, s);
      if (checkBudget(run)) return;
      advance(run, idx);
    } else {
      s.status = "failed";
      s.error = pr.error || ("run " + pr.status);
      finishRun(run, pr.status === "cancelled" ? "stopped" : "failed", s.label + ": " + s.error);
    }
  }

  async function tickLocal(run) {
    const idx = run.currentStepIndex;
    const s = run.steps[idx];
    if (!s || !["running", "starting"].includes(s.status)) return;
    const local = getActiveAdapter();
    const runsAll = local.peekRuns?.() || memory.state?.runs || [];
    let pr = s.runId ? runsAll.find((r) => r.id === s.runId) : null;
    if (!pr && s.issueId) {
      const since = new Date(s.dispatchedAt || s.startedAt || 0).getTime() - 5000;
      const cands = runsAll.filter((r) => r.issueId === s.issueId && new Date(r.createdAt || r.startedAt || 0).getTime() >= since);
      pr = cands.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))[0] || null;
      if (pr) s.runId = pr.id;
    }
    if (pr) {
      s.tokens = (pr.inputTokens || 0) + (pr.outputTokens || 0);
      s.costUsd = Math.round(Number(pr.costCents || 0)) / 100;
      if (s.status === "starting") s.status = "running";
    }
    if (checkBudget(run)) return;
    const age = Date.now() - new Date(s.startedAt).getTime();
    if (!pr) {
      if (age > LIVE_START_TIMEOUT_MS) {
        s.status = "failed";
        s.error = "agent did not start a run in time";
        s.finishedAt = nowIso();
        finishRun(run, "failed", s.label + ": " + s.error);
      } else broadcast(run);
      return;
    }
    if (PAPERCLIP_ACTIVE.has(pr.status)) {
      if (age > LIVE_STEP_TIMEOUT_MS) {
        local.stopRun(pr.id).catch(() => {});
        s.status = "failed";
        s.error = "step timed out";
        s.finishedAt = nowIso();
        finishRun(run, "timed_out", s.label + " timed out");
        return;
      }
      broadcast(run);
      if (Date.now() - lastPersist > 5000) saveRuns();
      return;
    }
    s.finishedAt = pr.finishedAt || nowIso();
    s.durationSec = Math.round(stepElapsedSec(s, Date.now()) * 10) / 10;
    if (pr.status === "succeeded" || pr.status === "completed") {
      s.status = "done";
      try {
        const logs = await local.getRunLog(pr.id, {});
        const text = logs.map((l) => l.message).filter(Boolean).slice(-20).join("\n");
        s.output = (text || (s.issueIdentifier ? s.issueIdentifier + " " : "") + s.label + " finished").slice(-3000);
      } catch {
        s.output = s.label + " finished";
      }
      if (checkBudget(run)) return;
      advance(run, idx);
    } else {
      s.status = "failed";
      s.error = pr.error || ("run " + pr.status);
      finishRun(run, pr.status === "cancelled" ? "stopped" : "failed", s.label + ": " + s.error);
    }
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      try { sweepCancelled(); } catch (e) { console.warn("playbooks cancel sweep: " + (e.message || e)); }
      for (const run of loadRuns()) {
        if (run.status !== "running") continue;
        if (run.mode === "demo") tickDemo(run);
        else if (run.mode === "local") await tickLocal(run);
        else await tickLive(run);
      }
    } finally {
      ticking = false;
      stopTimerIfIdle();
    }
  }

  // ---------- API ----------
  function list() {
    return { playbooks: loadPlaybooks(), mode: mode() };
  }

  function get(id) {
    const p = loadPlaybooks().find((x) => x.id === id);
    if (!p) throw bad("playbook not found", 404);
    return p;
  }

  function create(body) {
    const clean = cleanPlaybook(body || {});
    const p = { id: uid("pb"), ...clean, builtin: false, createdAt: nowIso(), updatedAt: nowIso() };
    loadPlaybooks().push(p);
    savePlaybooks();
    broadcastList();
    return p;
  }

  function update(id, body) {
    const p = get(id);
    const clean = cleanPlaybook(body || {}, p);
    Object.assign(p, clean, { updatedAt: nowIso() });
    savePlaybooks();
    broadcastList();
    return p;
  }

  function remove(id) {
    const p = get(id);
    if (p.builtin) throw bad("built-in presets cannot be deleted; duplicate and edit instead", 409);
    playbooks = loadPlaybooks().filter((x) => x.id !== id);
    savePlaybooks();
    broadcastList();
    return { id };
  }

  function duplicate(id) {
    const p = get(id);
    const copy = {
      ...structuredClone(p),
      id: uid("pb"),
      name: (p.name + " copy").slice(0, 80),
      builtin: false,
      steps: p.steps.map((s) => ({ ...s, id: uid("st") })),
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    loadPlaybooks().push(copy);
    savePlaybooks();
    broadcastList();
    return copy;
  }

  function start(id, body = {}) {
    const p = get(id);
    const task = String(body.task || "").trim();
    if (!task) throw bad("task is required");
    if (task.length > 4000) throw bad("task is too long");
    const cap = body.budgetCapUsd != null && body.budgetCapUsd !== "" ? Math.round(clampNum(body.budgetCapUsd, 0, 100000, p.budgetCapUsd) * 100) / 100 : p.budgetCapUsd;
    const run = {
      id: uid("pbr"),
      playbookId: p.id,
      playbookName: p.name,
      task,
      budgetCapUsd: cap,
      approveBeforePush: Boolean(p.approveBeforePush),
      mode: mode(),
      status: "running",
      currentStepIndex: 0,
      steps: p.steps.map((s) => ({
        stepId: s.id,
        label: s.label,
        agentId: s.agentId || null,
        agentName: null,
        promptTemplate: s.promptTemplate,
        requireApproval: Boolean(s.requireApproval),
        estimatedSec: s.estimatedSec,
        expectedSec: s.estimatedSec,
        status: "pending",
        tokens: 0,
        costUsd: 0,
        output: "",
      })),
      gate: null,
      error: null,
      tgMessageId: null,
      startedAt: nowIso(),
      finishedAt: null,
    };
    loadRuns().unshift(run);
    saveRuns();
    enterStep(run, 0);
    const decorated = decorate(run);
    if (!body.skipTelegramStartCard && memory.telegram && typeof memory.telegram.onPlaybookStart === "function") {
      Promise.resolve(memory.telegram.onPlaybookStart(decorated)).catch(() => {});
    }
    return decorated;
  }

  function findRun(runId) {
    const r = loadRuns().find((x) => x.id === runId);
    if (!r) throw bad("run not found", 404);
    return r;
  }

  function approve(runId, via = "ui") {
    const run = findRun(runId);
    if (run.status !== "waiting_approval") throw bad("run is not waiting for approval", 409);
    const idx = run.currentStepIndex;
    const s = run.steps[idx];
    s.approved = true;
    s.approvedVia = via;
    s.approvedAt = nowIso();
    if (run.gate?.since) run.pausedSec = (run.pausedSec || 0) + (Date.now() - new Date(run.gate.since).getTime()) / 1000;
    startStep(run, idx);
    return decorate(run);
  }

  function reject(runId, via = "ui") {
    const run = findRun(runId);
    if (run.status !== "waiting_approval") throw bad("run is not waiting for approval", 409);
    const s = run.steps[run.currentStepIndex];
    s.status = "rejected";
    s.rejectedVia = via;
    s.finishedAt = nowIso();
    finishRun(run, "rejected", "Rejected at " + s.label);
    return decorate(run);
  }

  function stop(runId) {
    const run = findRun(runId);
    if (!ACTIVE_RUN.has(run.status)) throw bad("run is not active", 409);
    const s = currentStep(run);
    const wasActive = Boolean(s && ["running", "starting"].includes(s.status));
    finishRun(run, "stopped", "Stopped by user");
    // Works even when the step's Paperclip runId has not been resolved yet.
    if (wasActive) cancelStepRuns(run, s);
    saveRuns();
    return decorate(run);
  }

  // Logs + structured activity for one step of a playbook run.
  async function stepLogs(runId, stepIndex) {
    const run = findRun(runId);
    const idx = Number(stepIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= run.steps.length) throw bad("step not found", 404);
    const s = run.steps[idx];
    let logs = [];
    let paperclipRun = null;
    let note = null;
    if (run.mode === "demo") {
      syncDemoStepLogs(run, s, idx);
      logs = Array.isArray(s.logs) ? s.logs : [];
      if (!s.startedAt) note = s.status === "waiting_approval" ? "Waiting for approval before this step starts." : "This step has not started yet.";
    } else if (run.mode === "local") {
      const local = getActiveAdapter();
      let localRunId = s.runId || null;
      const all = local.peekRuns?.() || memory.state?.runs || [];
      if (!localRunId && s.issueId) {
        const since = new Date(s.dispatchedAt || s.startedAt || 0).getTime() - 5000;
        const cands = all.filter((r) => r.issueId === s.issueId && new Date(r.createdAt || r.startedAt || 0).getTime() >= since);
        localRunId = cands.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))[0]?.id || null;
      }
      if (localRunId) {
        logs = await local.getRunLog(localRunId, {});
        const pr = all.find((r) => r.id === localRunId);
        paperclipRun = pr ? { id: pr.id, status: pr.status, agentId: pr.agentId, issueIdentifier: pr.issueIdentifier || s.issueIdentifier || null, inputTokens: pr.inputTokens || 0, outputTokens: pr.outputTokens || 0, costCents: pr.costCents ?? null, startedAt: pr.startedAt || null, finishedAt: pr.finishedAt || null, branch: pr.branch || null, worktreePath: pr.worktreePath || null } : { id: localRunId, status: s.status === "done" ? "succeeded" : s.status };
      } else if (!s.startedAt) {
        note = s.status === "waiting_approval" ? "Waiting for approval before this step starts." : "This step has not started yet.";
      } else {
        note = "Waiting for the local CLI run to appear…";
      }
    } else {
      let pcRunId = s.runId || null;
      const all = memory.state?.runs || [];
      if (!pcRunId && s.issueId) {
        const since = new Date(s.dispatchedAt || s.startedAt || 0).getTime() - 5000;
        const cands = all.filter((r) => r.issueId === s.issueId && new Date(r.createdAt || r.startedAt || 0).getTime() >= since);
        pcRunId = cands.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))[0]?.id || null;
      }
      if (pcRunId && uuid(pcRunId)) {
        logs = await fetchLogs([pcRunId]);
        const pr = all.find((r) => r.id === pcRunId);
        paperclipRun = pr ? { id: pr.id, status: pr.status, agentId: pr.agentId, issueIdentifier: pr.issueIdentifier || s.issueIdentifier || null, inputTokens: pr.inputTokens || 0, outputTokens: pr.outputTokens || 0, costCents: pr.costCents ?? null, startedAt: pr.startedAt || null, finishedAt: pr.finishedAt || null } : { id: pcRunId, status: s.status === "done" ? "succeeded" : s.status };
      } else if (!s.startedAt) {
        note = s.status === "waiting_approval" ? "Waiting for approval before this step starts." : "This step has not started yet.";
      } else {
        note = "Waiting for the agent's Paperclip run to appear…";
      }
    }
    return {
      runId: run.id,
      stepIndex: idx,
      mode: run.mode,
      step: {
        label: s.label,
        status: s.status,
        agentId: s.agentId || null,
        agentName: s.agentName || null,
        runId: run.mode === "demo" ? run.id + ":" + idx : (paperclipRun?.id || s.runId || null),
        issueId: s.issueId || null,
        issueIdentifier: s.issueIdentifier || null,
        tokens: s.tokens || 0,
        costUsd: s.costUsd || 0,
        startedAt: s.startedAt || null,
        finishedAt: s.finishedAt || null,
      },
      paperclipRun,
      note,
      logs,
    };
  }

  function pendingGates() {
    return loadRuns().filter((r) => r.status === "waiting_approval").map((r) => {
      const idx = r.currentStepIndex;
      const s = r.steps[idx] || {};
      return {
        id: r.id,
        playbookId: r.playbookId,
        playbookName: r.playbookName,
        task: r.task,
        stepIndex: idx,
        stepCount: r.steps.length,
        stepLabel: s.label || "step",
        reason: s.gateReason || r.gate?.reason || "manual",
        agentId: s.agentId || null,
        agentName: s.agentName || null,
        since: r.gate?.since || s.startedAt || r.startedAt,
        costUsd: Math.round(r.steps.reduce((a, x) => a + (x.costUsd || 0), 0) * 10000) / 10000,
        budgetCapUsd: r.budgetCapUsd ?? null,
      };
    });
  }

  function listRuns(limit = 50) {
    return { runs: loadRuns().slice(0, limit).map(decorate), mode: mode() };
  }

  function boot() {
    loadPlaybooks();
    loadRuns();
    if (runs.some((r) => r.status === "running" || (r.cancelWatchUntil && Date.now() <= r.cancelWatchUntil))) ensureTimer();
  }

  function getRun(runId) {
    return decorate(findRun(runId));
  }

  function setTelegramMessage(runId, messageId) {
    const run = loadRuns().find((x) => x.id === runId);
    if (!run) return null;
    run.tgMessageId = messageId || null;
    saveRuns();
    return run.tgMessageId;
  }

  return { list, get, create, update, remove, duplicate, start, approve, reject, stop, listRuns, getRun, setTelegramMessage, stepLogs, boot, mode, pendingGates };
}

// Playbooks: default seeds + user DAG pipelines, run history, and the execution engine.
// Linear playbooks (steps without dependsOn) stay sequential. Steps with dependsOn run
// in parallel when their dependencies have all succeeded, and fan-out planners can
// spawn dynamic workers that a downstream join waits for.
// Persisted through server/store/db.js as playbooks and pipeline_runs. JSON files stay as the import backup.
import crypto from "node:crypto";
import { readJson, writeJson } from "./data-dir.js";
import { pool, pc, uuid, q, fetchLogs, PAPERCLIP_API_KEY } from "../adapters/paperclip.js";
import { getActiveAdapter } from "../adapters/registry.js";
import { syncDemoStepLogs } from "./playbook-activity.js";
import { resolveChecks, isDefaultResolution, expectedChecks } from "./memory-checks.js";
import { extractFileHints } from "./memory-context.js";
import { workerSelfCheckBlock, reviewerSelfCheckBlock, nudgeMessage, parseSelfCheck, needsNudge, fitSelfCheckPrompt, mergeSelfCheckOutput, mergeFollowUpSelfCheck } from "./self-check.js";
import {
  MAX_FANOUT, DEFAULT_FANOUT, bad, clampNum, cleanFanout, cleanStepType, cleanMissionConfig, cleanGateConfig, cleanStepInputs,
  assertAcyclic, normalizeSteps, parseFanoutSpec, demoFanoutItems,
} from "./playbook-dag.js";
import { reportArtifactId, missionArtifacts } from "../routes/artifacts.js";

const PLAYBOOKS_FILE = "playbooks.json";
const RUNS_FILE = "playbook-runs.json";
const TICK_MS = 500;
const MAX_RUNS = 200;
const LIVE_START_TIMEOUT_MS = Number(process.env.PLAYBOOK_START_TIMEOUT_MS || 10 * 60 * 1000);
const LIVE_STEP_TIMEOUT_MS = Number(process.env.PLAYBOOK_STEP_TIMEOUT_MS || 3 * 60 * 60 * 1000);
const UPSTREAM_CAP = 4000;
const ACTIVE_RUN = new Set(["running", "waiting_approval", "waiting_gate"]);
const ACTIVE_NODE = new Set(["running", "starting"]);
const WAITING = new Set(["waiting_gate", "waiting_approval"]);
const SUCCESS = new Set(["succeeded", "done"]);
const DEAD = new Set(["failed", "cancelled", "skipped", "rejected", "stopped"]);
const PAPERCLIP_ACTIVE = new Set(["running", "queued", "starting", "scheduled"]);

const uid = (p) => p + "_" + crypto.randomBytes(6).toString("hex");
const nowIso = () => new Date().toISOString();

function step(id, label, promptTemplate, estimatedSec, extra = {}) {
  const gate = Boolean(extra.gate || extra.requireApproval);
  return {
    id,
    label,
    agentId: extra.agentId || null,
    promptTemplate,
    requireApproval: gate,
    gate,
    estimatedSec,
    dependsOn: extra.dependsOn || [],
    fanout: extra.fanout || null,
  };
}

const FANOUT_HINT = "\n\nWhen you finish, emit a fenced json block naming the parallel workers (at most 6):\n```json\n{ \"fanout\": [ { \"title\": \"short slice\", \"agent\": \"role or agent name\", \"prompt\": \"what this worker should do\" } ] }\n```";

export function presetPlaybooks() {
  const at = "2026-12-27T00:00:00.000Z";
  return [
    {
      id: "pb-bugfix",
      name: "Bugfix PR",
      description: "Reproduce, fix, and review a bug, then open a PR after your approval.",
      budgetCapUsd: 10,
      approveBeforePush: true,
      steps: [
        step("bf-plan", "Planner", "You are the planner. Investigate this bug and write a short fix plan with the files to touch and how to verify it.\n\nTask:\n{{task}}", 60, { dependsOn: [] }),
        step("bf-code", "Coder", "You are the coder. Implement the fix from the plan below, add or update tests, and commit to a branch. Do not push yet.\n\nTask:\n{{task}}\n\nPlan from the previous step:\n{{prev_output}}", 180, { dependsOn: ["bf-plan"] }),
        step("bf-review", "Reviewer", "You are the reviewer. Review the fix below against the task, run the checks, and if it is good push the branch and open a draft pull request (`gh pr create --draft`).\n\nTask:\n{{task}}\n\nFix summary:\n{{prev_output}}", 90, { dependsOn: ["bf-code"] }),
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
      steps: [
        step("fu-plan", "Planner", "You are the planner. Break this feature into implementation steps and acceptance criteria.\n\nTask:\n{{task}}", 90, { dependsOn: [] }),
        step("fu-code", "Coder", "You are the coder. Implement the feature according to the plan and commit to a branch. Do not push yet.\n\nTask:\n{{task}}\n\nPlan:\n{{prev_output}}", 300, { dependsOn: ["fu-plan"] }),
        step("fu-ui", "UI/UX Auditor", "You are the UI/UX auditor. Open the preview in a browser at desktop and mobile widths, check the feature against the task, fix visual issues, and report findings.\n\nTask:\n{{task}}\n\nImplementation:\n{{prev_output}}", 180, { dependsOn: ["fu-code"] }),
        step("fu-review", "Reviewer", "You are the reviewer. Review the code and the UI audit, and if everything is good push the branch and open a draft pull request (`gh pr create --draft`).\n\nTask:\n{{task}}\n\nAudit:\n{{prev_output}}", 90, { dependsOn: ["fu-ui"] }),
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
      steps: [
        step("nr-analyze", "Analyzer", "You are the analyzer. Find refactoring candidates for this scope and rank them by risk and value.\n\nTask:\n{{task}}", 60, { dependsOn: [] }),
        step("nr-refactor", "Refactorer", "You are the refactorer. Apply the top refactorings below without changing behavior, and commit them.\n\nTask:\n{{task}}\n\nCandidates:\n{{prev_output}}", 240, { dependsOn: ["nr-analyze"] }),
        step("nr-verify", "Verifier", "You are the verifier. Run the tests and linters on the refactor, fix anything broken, and summarize the result.\n\nTask:\n{{task}}\n\nRefactor summary:\n{{prev_output}}", 120, { dependsOn: ["nr-refactor"] }),
      ],
      createdAt: at,
      updatedAt: at,
    },
    {
      id: "pb-swarm-parallel",
      name: "Swarm Parallel Feature",
      description: "A planner fans out into parallel workers. Reviewer & QA joins them, then a manual gate clears the merge.",
      budgetCapUsd: 20,
      approveBeforePush: false,
      steps: [
        step("spf-plan", "Planner", "You are the planner. Split this feature into independent slices that can land on separate branches.\n\nTask:\n{{task}}" + FANOUT_HINT, 70, {
          dependsOn: [],
          fanout: { enabled: true, maxWorkers: 6, defaultAgentId: null },
        }),
        step("spf-review", "Reviewer & QA", "You are the reviewer and QA. Read every upstream worker summary, run the checks, and write one verdict with the branches to merge.\n\nTask:\n{{task}}\n\nUpstream outputs:\n{{upstream_outputs}}", 120, { dependsOn: ["spf-plan"] }),
        step("spf-gate", "Approve Gate", "You are preparing the merge. Summarize the review for a human approver. Do not merge until this gate is approved.\n\nTask:\n{{task}}\n\nReview:\n{{upstream_outputs}}", 40, { dependsOn: ["spf-review"], gate: true }),
        step("spf-merge", "Merge & Wrap-up", "You are the merger. Merge the approved branches, resolve conflicts, and wrap up with a short changelog.\n\nTask:\n{{task}}\n\nApproved review:\n{{prev_output}}", 90, { dependsOn: ["spf-gate"] }),
      ],
      createdAt: at,
      updatedAt: at,
    },
    {
      id: "pb-parallel-audit",
      name: "Parallel Audit & Fix",
      description: "Scope the change, then audit backend, frontend, and security in parallel. Synthesis writes the PR plan and waits on a manual gate.",
      budgetCapUsd: 16,
      approveBeforePush: false,
      steps: [
        step("paf-scope", "Scope & Triage", "You are the triage lead. Scope this change, list the risks, and name what backend, frontend, and security should each check.\n\nTask:\n{{task}}", 60, { dependsOn: [] }),
        step("paf-be", "Backend Audit", "You are the backend auditor. Audit APIs, data, and tests for the scope below. Fix safe issues on your branch and summarize findings.\n\nTask:\n{{task}}\n\nScope:\n{{prev_output}}", 150, { dependsOn: ["paf-scope"] }),
        step("paf-fe", "Frontend Audit", "You are the frontend auditor. Audit UI, states, and mobile layout for the scope below. Fix safe issues on your branch and summarize findings.\n\nTask:\n{{task}}\n\nScope:\n{{prev_output}}", 150, { dependsOn: ["paf-scope"] }),
        step("paf-sec", "Security Check", "You are the security reviewer. Check auth, input, and secrets for the scope below. Report concrete findings.\n\nTask:\n{{task}}\n\nScope:\n{{prev_output}}", 120, { dependsOn: ["paf-scope"] }),
        step("paf-syn", "Synthesis & PR Plan", "You are the synthesizer. Join the backend, frontend, and security audits into one PR plan with owners and a test list.\n\nTask:\n{{task}}\n\nAudits:\n{{upstream_outputs}}", 90, { dependsOn: ["paf-be", "paf-fe", "paf-sec"] }),
        step("paf-gate", "Manual Gate", "You are holding the PR plan for a human. Restate the plan and wait for approval before anyone merges.\n\nTask:\n{{task}}\n\nPlan:\n{{upstream_outputs}}", 30, { dependsOn: ["paf-syn"], gate: true }),
      ],
      createdAt: at,
      updatedAt: at,
    },
    {
      id: "pb-analyze-approve-fix-review",
      name: "Analyze → Approve → Fix → Review",
      description: "Multi-mission DAG pipeline: Analyze with Hub & Spoke, wait at a human gate with the Report, Fix with a squad, then Review with Mesh Pair.",
      projectId: null,
      budgetCapUsd: 25,
      approveBeforePush: false,
      steps: [
        {
          id: "analyze",
          type: "mission",
          label: "Analyze",
          agentId: null,
          promptTemplate: "Analyze the codebase for: {{task}}. Produce a structured Report with prioritized findings and concrete recommendations.",
          requireApproval: false,
          gate: false,
          gateConfig: null,
          mission: cleanMissionConfig({
            topologyId: "preset-hub-spoke",
            goalTemplate: "Analyze the codebase for: {{task}}. Produce a structured Report with prioritized findings and concrete recommendations.",
            autonomyPolicy: "full_auto",
            budgetCapUsd: 5,
            maxCycles: 4,
            maxWorkers: 3,
            requireIntegrationGate: false,
          }),
          inputs: [],
          dependsOn: [],
          fanout: null,
          estimatedSec: 180,
        },
        {
          id: "approve",
          type: "gate",
          label: "Human Approval",
          agentId: null,
          promptTemplate: "",
          requireApproval: true,
          gate: true,
          gateConfig: cleanGateConfig({
            kind: "human",
            show: ["analyze.report"],
            prompt: "Review the Analyze report and approve to proceed with Fix.",
          }),
          mission: null,
          inputs: [],
          dependsOn: ["analyze"],
          fanout: null,
          estimatedSec: 30,
        },
        {
          id: "fix",
          type: "mission",
          label: "Fix",
          agentId: null,
          promptTemplate: "Implement the approved fixes for: {{task}}. Open a clean draft PR (`gh pr create --draft`).",
          requireApproval: false,
          gate: false,
          gateConfig: null,
          mission: cleanMissionConfig({
            topologyId: "preset-hub-spoke",
            goalTemplate: "Implement the approved fixes for: {{task}}. Open a clean draft PR (`gh pr create --draft`).",
            autonomyPolicy: "full_auto",
            budgetCapUsd: 12,
            maxCycles: 6,
            maxWorkers: 4,
            requireIntegrationGate: true,
          }),
          inputs: [{ from: "analyze", select: "report" }],
          dependsOn: ["approve"],
          fanout: null,
          estimatedSec: 300,
        },
        {
          id: "review",
          type: "mission",
          label: "Review",
          agentId: null,
          promptTemplate: "Review the Fix step output and PR {{steps.fix.prUrl}} for: {{task}}. Verify correctness, edge cases, and report final verdict.",
          requireApproval: false,
          gate: false,
          gateConfig: null,
          mission: cleanMissionConfig({
            topologyId: "preset-mesh-pair",
            goalTemplate: "Review the Fix step output and PR {{steps.fix.prUrl}} for: {{task}}. Verify correctness, edge cases, and report final verdict.",
            autonomyPolicy: "full_auto",
            budgetCapUsd: 6,
            maxCycles: 4,
            maxWorkers: 2,
            requireIntegrationGate: false,
          }),
          inputs: [{ from: "analyze", select: "report" }, { from: "fix", select: "all" }],
          dependsOn: ["fix"],
          fanout: null,
          estimatedSec: 180,
        },
      ],
      createdAt: at,
      updatedAt: at,
    },
  ];
}

function cleanPlaybook(body, prev = null) {
  const name = body.name != null ? String(body.name).trim().slice(0, 80) : prev?.name;
  if (!name) throw bad("name is required");
  return {
    name,
    description: body.description != null ? String(body.description).trim().slice(0, 400) : (prev?.description || ""),
    projectId: body.projectId !== undefined ? (body.projectId ? String(body.projectId).trim().slice(0, 80) : null) : (prev?.projectId || null),
    budgetCapUsd: Math.round(clampNum(body.budgetCapUsd, 0, 100000, prev?.budgetCapUsd ?? 10) * 100) / 100,
    approveBeforePush: body.approveBeforePush != null ? Boolean(body.approveBeforePush) : Boolean(prev?.approveBeforePush),
    steps: body.steps != null ? normalizeSteps(body.steps) : (prev?.steps || normalizeSteps([{ label: "Step 1" }])),
  };
}

// Fill ids, gates, and sequential dependsOn on playbooks saved before the DAG scheduler.
function migratePlaybook(p) {
  let changed = false;
  const steps = (p.steps || []).map((s, i) => {
    const id = s.id || ("step-" + (i + 1));
    if (!s.id) changed = true;
    const gate = Boolean(s.gate || s.requireApproval);
    if (Boolean(s.gate) !== gate || Boolean(s.requireApproval) !== gate) changed = true;
    const fanout = cleanFanout(s.fanout);
    const prevFan = s.fanout?.enabled ? { enabled: true, maxWorkers: s.fanout.maxWorkers, defaultAgentId: s.fanout.defaultAgentId || null } : null;
    if ((prevFan || fanout) && JSON.stringify(prevFan) !== JSON.stringify(fanout)) changed = true;
    const type = cleanStepType(s.type);
    return {
      ...s,
      id,
      type,
      gate: type === "gate" ? true : gate,
      requireApproval: type === "gate" ? true : gate,
      gateConfig: type === "gate" ? cleanGateConfig(s.gateConfig) : (s.gateConfig || null),
      mission: type === "mission" ? cleanMissionConfig(s.mission) : (s.mission || null),
      inputs: type === "mission" ? cleanStepInputs(s.inputs) : [],
      fanout: type === "task" ? fanout : null,
    };
  });
  steps.forEach((s, i) => {
    if (s.dependsOn == null) {
      s.dependsOn = i === 0 ? [] : [steps[i - 1].id];
      changed = true;
    }
  });
  return { playbook: { ...p, steps }, changed };
}

export function renderPrompt(template, task, prevOutput, upstream) {
  const prev = prevOutput || "(no previous output)";
  const up = upstream || prev;
  let out = String(template || "{{task}}")
    .replaceAll("{{task}}", task || "")
    .replaceAll("{{prev_output}}", prev)
    .replaceAll("{{upstream_outputs}}", up);
  const src = String(template || "");
  if (upstream && !src.includes("{{upstream_outputs}}") && !src.includes("{{prev_output}}")) {
    out += "\n\n---\nUpstream outputs:\n" + upstream;
  }
  return out.slice(0, 7000);
}

// Role keywords used to auto-match a step label to an agent when no agent is chosen.
const ROLE_HINTS = [
  [/plan|analy|research|scope|triage/i, /pm|planner|research|analyst|ceo|product|manager/i],
  [/ui|ux|design|frontend|front-end/i, /design|ui|ux|front/i],
  [/secur/i, /secur/i],
  [/review|verif|qa|test|synth/i, /review|qa|test/i],
  [/code|refactor|implement|engineer|deploy|build|backend|back-end|merge|worker/i, /engineer|develop|coder|implement|backend/i],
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

export function matchFanoutAgent(agents, item, fanout) {
  const list = (agents || []).filter((a) => a.rawStatus !== "terminated");
  const hint = String(item?.agent || "").trim();
  const hintL = hint.toLowerCase();
  if (hint && list.length) {
    const exact = list.find((a) => a.id === hint
      || String(a.name || "").toLowerCase() === hintL
      || String(a.role || "").toLowerCase() === hintL
      || String(a.title || "").toLowerCase() === hintL);
    if (exact) return exact;
    const fuzzy = list.find((a) => String(a.name || "").toLowerCase().includes(hintL)
      || String(a.role || "").toLowerCase().includes(hintL)
      || String(a.title || "").toLowerCase().includes(hintL));
    if (fuzzy) return fuzzy;
  }
  if (fanout?.defaultAgentId) {
    const chosen = list.find((a) => a.id === fanout.defaultAgentId);
    if (chosen) return chosen;
  }
  return matchAgent(list, { agentId: null, label: item?.title || "Coder" });
}

export function createPlaybooks({ memory, refresh, missions = null, projects = null }) {
  let missionsRef = missions;
  let projectsRef = projects;
  function setMissions(ref) { missionsRef = ref || null; }
  function setProjects(ref) { projectsRef = ref || null; }
  let triggersRef = null;
  function setTriggers(ref) { triggersRef = ref || null; }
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

  // Stored playbooks seeded before draft-by-default still carry the old PR wording.
  // Only the untouched preset sentences are rewritten; edited prompts stay as they are.
  const DRAFT_PR_REWRITES = [
    ["if it is good push the branch and open a pull request.", "if it is good push the branch and open a draft pull request (`gh pr create --draft`)."],
    ["push the branch and open a pull request.", "push the branch and open a draft pull request (`gh pr create --draft`)."],
    ["Open a clean PR.", "Open a clean draft PR (`gh pr create --draft`)."],
  ];
  function rewriteDraftPrText(p) {
    let changed = false;
    const fix = (text) => {
      if (typeof text !== "string") return text;
      let out = text;
      for (const [from, to] of DRAFT_PR_REWRITES) out = out.split(from).join(to);
      if (out !== text) changed = true;
      return out;
    };
    for (const st of Array.isArray(p?.steps) ? p.steps : []) {
      if (!st || typeof st !== "object") continue;
      if ("promptTemplate" in st) st.promptTemplate = fix(st.promptTemplate);
      if ("prompt" in st) st.prompt = fix(st.prompt);
      if (st.mission && typeof st.mission === "object" && "goalTemplate" in st.mission) st.mission.goalTemplate = fix(st.mission.goalTemplate);
    }
    return changed;
  }

  // Defaults are seeded once. After that every stored playbook is an ordinary
  // playbook; deleting one is permanent until the user restores defaults.
  function loadPlaybooks() {
    if (playbooks) return playbooks;
    const raw = readJson(PLAYBOOKS_FILE, null);
    if (raw && Array.isArray(raw.playbooks)) {
      let changed = Number(raw.version || 1) < 2;
      playbooks = [];
      for (const p of raw.playbooks) {
        const migrated = migratePlaybook(p);
        if (migrated.changed) changed = true;
        const next = migrated.playbook;
        if (Object.prototype.hasOwnProperty.call(next, "builtin")) {
          delete next.builtin;
          changed = true;
        }
        if (rewriteDraftPrText(next)) changed = true;
        playbooks.push(next);
      }
      if (changed) savePlaybooks();
    } else {
      playbooks = presetPlaybooks();
      savePlaybooks();
    }
    return playbooks;
  }

  function savePlaybooks() {
    writeJson(PLAYBOOKS_FILE, { version: 2, playbooks: playbooks || [] });
  }

  function hydrateRun(run) {
    if (!run || !Array.isArray(run.steps)) return run;
    run.steps.forEach((s, i) => {
      if (!s.id) s.id = s.stepId || ("step-" + (i + 1));
      if (!s.stepId) s.stepId = s.id;
    });
    run.steps.forEach((s, i) => {
      if (s.dependsOn == null) s.dependsOn = i === 0 ? [] : [run.steps[i - 1].id];
    });
    if (ACTIVE_RUN.has(run.status)) {
      for (const s of run.steps) {
        if (s.status === "done") s.status = "succeeded";
        else if (s.status === "waiting_approval") s.status = "waiting_gate";
        else if (s.status === "rejected" || s.status === "stopped") s.status = "cancelled";
      }
    }
    return run;
  }

  function loadRuns() {
    if (runs) return runs;
    const raw = readJson(RUNS_FILE, null);
    runs = raw && Array.isArray(raw.runs) ? raw.runs : [];
    for (const r of runs) hydrateRun(r);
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

  function historyAvgSec(playbookId, stepId, label) {
    const vals = [];
    for (const r of loadRuns()) {
      if (r.mode === "demo") continue;
      for (const s of r.steps) {
        if (!SUCCESS.has(s.status) || !s.durationSec) continue;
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
      if (SUCCESS.has(s.status)) { doneW += w; return; }
      if (ACTIVE_NODE.has(s.status)) {
        const el = stepElapsedSec(s, now);
        let frac;
        if (run.mode === "demo" && s.simDurationSec) frac = Math.min(0.97, (s.simElapsedSec || 0) / s.simDurationSec);
        else frac = Math.min(0.95, el / Math.max(1, w));
        doneW += w * frac;
        eta += run.mode === "demo" ? Math.max(0, w * (1 - frac)) : Math.max(w * 0.05, w - el);
        return;
      }
      if (s.status === "pending" || WAITING.has(s.status)) eta += w;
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
    try { const l = list(); memory.sendAll({ type: "playbooks", playbooks: l.playbooks }); } catch {}
  }

  async function telegram(text, rows) {
    const tg = memory.telegram;
    if (!tg || typeof tg.notify !== "function") return;
    try { await tg.notify(text, rows); } catch {}
  }

  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const usd = (n) => "$" + Number(n || 0).toFixed(2);

  function gateMessage(run, s) {
    const d = decorate(run);
    const idx = run.steps.indexOf(s);
    return "<b>PLAYBOOK GATE</b> · " + esc(run.playbookName)
      + "\n" + esc(run.task).slice(0, 300)
      + "\nStep " + (idx + 1) + "/" + run.steps.length + " · <b>" + esc(s.label) + "</b> is waiting for your approval"
      + (s.gateReason === "push" ? " (approve before push)" : "")
      + "\nSpent " + usd(d.costUsd) + (run.budgetCapUsd ? " / $" + Number(run.budgetCapUsd).toFixed(2) : "") + " · " + Math.round(d.tokens).toLocaleString("en-US") + " tokens";
  }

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

  function nodeById(run, id) {
    return run.steps.find((s) => s.id === id || s.stepId === id) || null;
  }

  function depsOf(run, s) {
    return (s.dependsOn || []).map((id) => nodeById(run, id));
  }

  function depsSucceeded(run, s) {
    const deps = depsOf(run, s);
    return deps.every((d) => d && SUCCESS.has(d.status));
  }

  function isSink(run, s) {
    return !run.steps.some((other) => other.id !== s.id && (other.dependsOn || []).includes(s.id));
  }

  function needsGate(run, s) {
    if (s.approved) return null;
    if (s.gate || s.requireApproval) return "manual";
    if (run.approveBeforePush && isSink(run, s)) return "push";
    return null;
  }

  function waitingNodes(run) {
    return run.steps.filter((s) => WAITING.has(s.status));
  }

  function syncCursor(run) {
    const order = ["running", "starting", "waiting_gate", "waiting_approval"];
    for (const st of order) {
      const i = run.steps.findIndex((s) => s.status === st);
      if (i >= 0) { run.currentStepIndex = i; return; }
    }
    for (let i = run.steps.length - 1; i >= 0; i--) {
      if (run.steps[i].status !== "pending") { run.currentStepIndex = i; return; }
    }
    run.currentStepIndex = 0;
  }

  function gateSnapshot(run, s) {
    const idx = run.steps.indexOf(s);
    return { stepIndex: idx, stepId: s.id, nodeId: s.id, reason: s.gateReason || "manual", since: s.gateSince || nowIso() };
  }

  function syncRunStatus(run) {
    syncCursor(run);
    const running = run.steps.some((s) => ACTIVE_NODE.has(s.status));
    const waiting = waitingNodes(run);
    run.gates = waiting.map((s) => gateSnapshot(run, s));
    run.gate = run.gates[0] || null;
    if (running) { run.status = "running"; return "running"; }
    if (waiting.length) { run.status = "waiting_approval"; return "waiting"; }
    return "idle";
  }

  function finishRun(run, status, error) {
    if (run.finishedAt && !ACTIVE_RUN.has(run.status)) return;
    const actives = run.steps.filter((s) => ACTIVE_NODE.has(s.status));
    run.status = status;
    run.finishedAt = nowIso();
    if (error) run.error = String(error).slice(0, 500);
    run.gate = null;
    run.gates = [];
    for (const s of run.steps) {
      if (s.status === "pending" || WAITING.has(s.status)) s.status = "skipped";
      if (ACTIVE_NODE.has(s.status)) {
        s.status = status === "done" ? "succeeded" : "cancelled";
        s.finishedAt = s.finishedAt || nowIso();
        s.cancelRequested = true;
      }
    }
    for (const s of actives) cancelStepRuns(run, s);
    saveRuns();
    const decorated = decorate(run);
    try { memory.sendAll({ type: "playbook_run", run: decorated }); } catch {}
    if (memory.telegram && typeof memory.telegram.onPlaybookFinish === "function") {
      Promise.resolve(memory.telegram.onPlaybookFinish(decorated)).catch(() => {});
    }
    if (triggersRef && typeof triggersRef.onInternalEvent === "function") {
      const evType = status === "done"
        ? "pipeline.completed"
        : (status === "failed" || status === "rejected" ? "pipeline.failed" : null);
      if (evType) {
        try { triggersRef.onInternalEvent(evType, { pipeline: decorated }); } catch {}
      }
    }
    stopTimerIfIdle();
  }

  function outcome(run) {
    const failed = run.steps.find((s) => s.status === "failed");
    if (failed) return ["failed", failed.label + ": " + (failed.error || "failed")];
    const rejected = run.steps.find((s) => s.rejectedVia);
    if (rejected) return ["rejected", "Rejected at " + rejected.label];
    const cancelled = run.steps.find((s) => s.status === "cancelled");
    if (cancelled) return ["failed", cancelled.label + ": " + (cancelled.error || "cancelled")];
    return ["done", null];
  }

  // ---------- cancelling adapter runs behind a node ----------
  const CANCEL_WATCH_MS = 15 * 60 * 1000;
  const cancelledPcRuns = new Set();

  function cancelPcRun(id) {
    if (!id || cancelledPcRuns.has(id)) return;
    cancelledPcRuns.add(id);
    pc("POST", "/heartbeat-runs/" + id + "/cancel", {}).catch(() => { cancelledPcRuns.delete(id); });
  }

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

  // Cancel whatever adapter run is behind node s, including a runId that arrives late.
  function cancelStepRuns(run, s) {
    if (!s) return;
    s.cancelRequested = true;
    if (s.type === "mission" && s.missionId && missionsRef?.stop) {
      try { missionsRef.stop(s.missionId, "pipeline_stopped"); } catch { /* already finished */ }
      return;
    }
    if (run.mode === "demo") return;
    run.cancelWatchUntil = Date.now() + CANCEL_WATCH_MS;
    ensureTimer();
    if (run.mode === "local") {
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
  }

  function sweepCancelled() {
    const now = Date.now();
    for (const run of loadRuns()) {
      if (!run.cancelWatchUntil) continue;
      if (ACTIVE_RUN.has(run.status) || now > run.cancelWatchUntil) {
        if (now > run.cancelWatchUntil) { run.cancelWatchUntil = null; saveRuns(); }
        continue;
      }
      for (const s of run.steps) {
        if (!s.cancelRequested) continue;
        if (run.mode === "paperclip") {
          for (const r of matchingPcRuns(s)) {
            if (PAPERCLIP_ACTIVE.has(r.status)) {
              if (!s.runId) s.runId = r.id;
              cancelPcRun(r.id);
            }
          }
        } else if (run.mode === "local") cancelStepRuns(run, s);
      }
    }
  }

  function checkBudget(run) {
    if (run.finishedAt && !ACTIVE_RUN.has(run.status)) return true;
    if (!run.budgetCapUsd || run.budgetCapUsd <= 0) return false;
    const cost = run.steps.reduce((a, s) => a + (s.costUsd || 0), 0);
    if (cost <= run.budgetCapUsd) return false;
    const active = run.steps.filter((s) => ACTIVE_NODE.has(s.status));
    finishRun(run, "budget_stopped", "Budget cap " + usd(run.budgetCapUsd) + " exceeded (" + usd(cost) + ")");
    const where = active[0] || run.steps.find((s) => SUCCESS.has(s.status));
    if (!memory.telegram || typeof memory.telegram.onPlaybookFinish !== "function") {
      telegram("<b>PLAYBOOK BUDGET STOP</b> · " + esc(run.playbookName) + "\n" + esc(run.task).slice(0, 300)
        + "\nSpent " + usd(cost) + " > cap $" + Number(run.budgetCapUsd).toFixed(2) + (where ? "\nStopped at step " + esc(where.label) : ""));
    }
    return true;
  }

  function skipBlocked(run) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const s of run.steps) {
        if (s.status !== "pending" && !WAITING.has(s.status)) continue;
        const deps = depsOf(run, s);
        if (deps.some((d) => !d || DEAD.has(d.status))) {
          s.status = "skipped";
          s.finishedAt = s.finishedAt || nowIso();
          if (!s.error && deps.some((d) => !d)) s.error = "missing dependency";
          changed = true;
        }
      }
    }
  }

  function upstreamText(run, node) {
    const deps = depsOf(run, node).filter(Boolean);
    if (!deps.length) return "";
    const body = deps.map((d) => {
      const bits = ["### " + (d.label || d.id)];
      if (d.agentName) bits.push("Agent: " + d.agentName);
      if (d.branch) bits.push("Branch: " + d.branch);
      if (d.worktreePath) bits.push("Worktree: " + d.worktreePath);
      bits.push(d.output || "(no output)");
      return bits.join("\n");
    }).join("\n\n");
    return body.length > UPSTREAM_CAP ? body.slice(0, UPSTREAM_CAP) + "\n…" : body;
  }

  function prevOutput(run, node) {
    const deps = depsOf(run, node).filter(Boolean);
    if (!deps.length) return "";
    if (deps.length > 1) return upstreamText(run, node);
    let cur = deps[0];
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.output) return cur.output;
      const parent = depsOf(run, cur).filter(Boolean);
      cur = parent.length === 1 ? parent[0] : null;
    }
    return deps[0].output || "";
  }

  function armGate(run, s, reason) {
    s.status = "waiting_gate";
    s.gateReason = reason;
    s.gateSince = s.gateSince || nowIso();
    const idx = Math.max(0, run.steps.indexOf(s));
    const key = run.id + ":" + s.id;
    if (memory.telegram && typeof memory.telegram.onPlaybookGate === "function") {
      Promise.resolve(memory.telegram.onPlaybookGate(decorate(run), s, idx)).catch(() => {});
    } else {
      telegram(gateMessage(run, s), [[
        { text: "Approve", callback_data: "pb:approve:" + key },
        { text: "Reject", callback_data: "pb:reject:" + key },
      ]]);
    }
  }

  function collectGateContext(run, s) {
    const reportLinks = [];
    const seen = new Set();
    const addStep = (up) => {
      if (!up || !up.missionId || seen.has(up.missionId)) return;
      seen.add(up.missionId);
      reportLinks.push({
        stepId: up.id,
        label: up.label,
        missionId: up.missionId,
        reportArtifactId: reportArtifactId(up.missionId),
        summary: String(up.outputs?.reportSummary || up.output || "").slice(0, 400),
        prUrl: up.outputs?.prs?.[0] || up.prUrl || null,
      });
    };
    for (const spec of s.gateConfig?.show || []) {
      const refStepId = String(spec).split(".")[0];
      const up = run.steps.find((x) => x.id === refStepId || x.stepId === refStepId);
      addStep(up);
    }
    if (!reportLinks.length) {
      for (const d of depsOf(run, s)) addStep(d);
    }
    return {
      prompt: s.gateConfig?.prompt || "",
      reportLinks,
    };
  }

  function launchReady(run) {
    const ready = run.steps.filter((s) => s.status === "pending" && depsSucceeded(run, s));
    for (const s of ready) {
      if (run.finishedAt) return;
      if (s.type === "gate") {
        s.gateContext = collectGateContext(run, s);
        armGate(run, s, "human_gate");
        continue;
      }
      const gate = needsGate(run, s);
      if (gate) armGate(run, s, gate);
      else startNode(run, s);
    }
  }

  function pump(run) {
    if (run._pumping || (run.finishedAt && !ACTIVE_RUN.has(run.status))) return;
    run._pumping = true;
    try {
      if (run.finishedAt) return;
      skipBlocked(run);
      if (checkBudget(run)) return;
      launchReady(run);
      const phase = syncRunStatus(run);
      if (phase === "idle") {
        const [st, err] = outcome(run);
        finishRun(run, st, err);
        return;
      }
      saveRuns();
      broadcast(run);
      ensureTimer();
    } finally {
      run._pumping = false;
    }
  }

  function failNode(run, s, error) {
    if (run.finishedAt && !ACTIVE_RUN.has(run.status)) return;
    s.status = "failed";
    s.error = String(error || "failed").slice(0, 300);
    s.finishedAt = nowIso();
    pump(run);
  }

  function fanoutItemsFor(run, planner) {
    const cap = Math.min(MAX_FANOUT, Math.max(1, Math.round(Number(planner.fanout?.maxWorkers) || DEFAULT_FANOUT)));
    let items = parseFanoutSpec(planner.output);
    if ((!items || !items.length) && run.mode === "demo") items = demoFanoutItems(run.task, cap);
    if (!items || !items.length) return [];
    return items.slice(0, cap);
  }

  function makeChild(run, planner, item, n) {
    const agents = memory.state?.agents || [];
    const agent = matchFanoutAgent(agents, item, planner.fanout);
    const id = planner.id + "__w" + n;
    return {
      id,
      stepId: id,
      parentStepId: planner.id,
      isDynamic: true,
      label: String(item.title || ("Worker " + n)).slice(0, 60),
      agentId: agent?.id || null,
      agentName: agent?.name || null,
      promptTemplate: item.prompt || item.title || "{{task}}",
      requireApproval: false,
      gate: false,
      dependsOn: [planner.id],
      fanout: null,
      estimatedSec: planner.estimatedSec || 120,
      expectedSec: planner.estimatedSec || 120,
      status: "pending",
      tokens: 0,
      costUsd: 0,
      output: "",
      branch: null,
      worktreePath: null,
    };
  }

  function rewireJoins(run, plannerId, childIds) {
    if (!childIds.length) return;
    for (const s of run.steps) {
      if (s.id === plannerId || childIds.includes(s.id)) continue;
      if (!(s.dependsOn || []).includes(plannerId)) continue;
      const next = [];
      for (const d of s.dependsOn) {
        if (d === plannerId) next.push(...childIds);
        else next.push(d);
      }
      s.dependsOn = [...new Set(next)];
    }
  }

  function materializeFanout(run, planner) {
    if (!planner?.fanout?.enabled || planner.fanoutSpawned) return [];
    planner.fanoutSpawned = true;
    const items = fanoutItemsFor(run, planner);
    if (!items.length) {
      planner.note = "Fan-out produced no child tasks";
      return [];
    }
    const children = items.map((item, i) => makeChild(run, planner, item, i + 1));
    const at = Math.max(0, run.steps.findIndex((s) => s.id === planner.id));
    run.steps.splice(at + 1, 0, ...children);
    rewireJoins(run, planner.id, children.map((c) => c.id));
    return children;
  }

  function demoDuration(estimatedSec) {
    const base = 6 + Math.min(8, (estimatedSec || 60) / 40) + Math.random() * 2;
    const scale = Number(process.env.PLAYBOOK_DEMO_SCALE || 1);
    const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
    return Math.max(0.05, Math.round(base * s * 100) / 100);
  }

  function renderMissionTemplate(template, run, prev, upstream) {
    let out = String(template || "{{task}}")
      .replaceAll("{{task}}", run.task || "")
      .replaceAll("{{prev_output}}", prev || "")
      .replaceAll("{{upstream_outputs}}", upstream || "");
    out = out.replace(/\{\{steps\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_]+)\}\}/g, (_, sid, field) => {
      const st = run.steps.find((x) => x.id === sid || x.stepId === sid);
      if (!st) return "";
      if (field === "prUrl") return st.outputs?.prs?.[0] || st.prUrl || "";
      if (field === "missionId") return st.missionId || "";
      if (field === "reportId") return st.missionId ? reportArtifactId(st.missionId) : "";
      if (field === "verdict") return st.outputs?.verdict || "";
      return String(st[field] ?? "");
    });
    return out.trim().slice(0, 4000);
  }

  function collectMissionInputSources(run, s) {
    const sources = [];
    const seen = new Set();
    const pushStep = (up, select = "report", extraItems = []) => {
      if (!up || !up.missionId || seen.has(up.missionId + ":" + select)) return;
      seen.add(up.missionId + ":" + select);
      sources.push({
        missionId: up.missionId,
        select: select || "report",
        label: up.label || up.id,
        items: Array.isArray(extraItems) ? extraItems : [],
      });
    };
    const gateItems = [];
    for (const d of depsOf(run, s)) {
      if (d?.type === "gate" && Array.isArray(d.selectedItems)) gateItems.push(...d.selectedItems);
    }
    if (Array.isArray(s.inputs) && s.inputs.length) {
      for (const inp of s.inputs) {
        const up = run.steps.find((x) => x.id === inp.from || x.stepId === inp.from);
        if (up?.missionId) pushStep(up, inp.select || "report", gateItems);
      }
    } else {
      const queue = [...depsOf(run, s)];
      const visited = new Set();
      while (queue.length) {
        const cur = queue.shift();
        if (!cur || visited.has(cur.id)) continue;
        visited.add(cur.id);
        if (cur.missionId) pushStep(cur, "report", gateItems);
        else if (cur.type === "gate") queue.push(...depsOf(run, cur));
      }
    }
    return sources;
  }

  function startMissionStep(run, s, prev, upstream) {
    if (!missionsRef?.create) {
      failNode(run, s, "missions engine is not wired");
      return;
    }
    const cfg = s.mission || cleanMissionConfig(null);
    const spent = run.steps.reduce((a, x) => a + (x.costUsd || 0), 0);
    const remaining = run.budgetCapUsd > 0 ? Math.max(0.1, Math.round((run.budgetCapUsd - spent) * 100) / 100) : null;
    const stepCap = cfg.budgetCapUsd > 0 ? cfg.budgetCapUsd : null;
    const effectiveBudget = (stepCap && remaining != null)
      ? Math.min(stepCap, remaining)
      : (stepCap || remaining || 10);
    let proj = null;
    if (run.projectId && projectsRef?.get) {
      try { proj = projectsRef.get(run.projectId); } catch { proj = null; }
    }
    const topologyId = cfg.topologyId || proj?.defaultTopologyId || null;
    const inputSources = collectMissionInputSources(run, s);
    const goal = renderMissionTemplate(cfg.goalTemplate || s.promptTemplate || "{{task}}", run, prev, upstream) || run.task;
    s.startedAt = nowIso();
    s.expectedSec = Math.round(historyAvgSec(run.playbookId, s.stepId, s.label) || s.estimatedSec || 180);
    s.tokens = 0;
    s.costUsd = 0;
    try {
      const created = missionsRef.create({
        title: (run.playbookName + " · " + s.label).slice(0, 100),
        goal,
        topologyId,
        projectIds: run.projectId ? [run.projectId] : [],
        budgetCapUsd: effectiveBudget,
        maxCycles: cfg.maxCycles || 6,
        maxWorkers: cfg.maxWorkers || 4,
        autonomyPolicy: cfg.autonomyPolicy || "full_auto",
        requireIntegrationGate: Boolean(cfg.requireIntegrationGate),
        repoPath: cfg.repoPath || null,
        baseRef: cfg.baseRef || null,
        targetNode: cfg.targetNode || "auto",
        adapterMode: run.mode,
        pipelineRunId: run.id,
        pipelineStepId: s.id,
        triggerId: run.triggerId || null,
        triggerRunId: run.triggerRunId || null,
        triggerChainDepth: run.triggerChainDepth || 0,
        triggerChainIds: run.triggerChainIds || [],
        inputSources,
      });
      s.missionId = created.id;
      s.missionStatus = created.status;
      s.topologyId = created.topologyId || topologyId;
      s.topologyName = created.topologyName || null;
      s.status = "running";
      s.prompt = goal;
    } catch (e) {
      failNode(run, s, e?.message || String(e));
      return;
    }
    syncCursor(run);
    saveRuns();
    broadcast(run);
    ensureTimer();
  }

  function syncMissionStep(run, s) {
    if (s.type !== "mission" || !s.missionId || !missionsRef?.get) return false;
    let m;
    try { m = missionsRef.get(s.missionId); } catch { return false; }
    s.missionStatus = m.status;
    s.tokens = Number(m.tokens || 0);
    s.costUsd = Math.round(Number(m.costUsd || 0) * 10000) / 10000;
    if (m.prUrl) s.prUrl = m.prUrl;
    if (m.topologyName && !s.topologyName) s.topologyName = m.topologyName;
    if (checkBudget(run)) return true;
    if (m.status === "done") {
      const prs = [...new Set([m.prUrl, ...(m.workers || []).map((w) => w.prUrl)].filter(Boolean))];
      let files = [];
      try {
        files = missionArtifacts(missionsRef, m.id)
          .filter((a) => a.type !== "report")
          .map((a) => ({ id: a.id, name: a.name, title: a.title, type: a.type, size: a.size }));
      } catch {}
      const reportText = String(m.result?.text || m.summary || "").trim();
      const verdict = /\b(reject|changes_requested|block|fail)\b/i.test(reportText) ? "changes_requested" : "approved";
      s.outputs = {
        missionId: m.id,
        reportArtifactId: reportArtifactId(m.id),
        reportSummary: reportText.slice(0, 600),
        files,
        prs,
        verdict,
      };
      s.output = reportText.slice(0, 3000) || (s.label + " mission completed");
      s.status = "succeeded";
      s.finishedAt = nowIso();
      onNodeSucceeded(run, s);
      return true;
    }
    if (["failed", "stopped", "budget_stopped", "cancelled"].includes(m.status)) {
      s.status = (m.status === "stopped" || m.status === "cancelled") ? "cancelled" : "failed";
      s.error = m.error || ("Mission " + m.status);
      s.finishedAt = nowIso();
      pump(run);
      return true;
    }
    return false;
  }

  const PB_REVIEW_RE = /review|рев|перевір/i;
  const PB_SKIP_RE = /review|рев|research|дослід|analy|аналіз|audit|аудит|plan|план|report|звіт|synth|gate|approv|merge|verify|qa|triage/i;
  const PB_CODE_RE = /cod|implement|fix|build|refactor|feature|develop|worker|ui\/ux|розроб|виправ|реаліз/i;

  let memoryScopesRef = null;
  function setMemoryScopes(ref) { memoryScopesRef = ref || null; }

  // Same resolution as missions: handbook + project checks + domain checks matching files/hints.
  function pbChecks(run, s, { afterWork = false } = {}) {
    if (!memoryScopesRef) return null;
    let scopeId = null;
    try { scopeId = run.projectId ? projectsRef?.get(run.projectId)?.memoryScopeId || null : null; } catch {}
    const kind = s ? pbStepKind(s) : null;
    const deps = kind === "reviewer" ? depsOf(run, s) : [];
    // Include indirect dependencies: a reviewer may sit behind an audit step or a gate.
    let sources = [];
    if (kind === "reviewer") {
      const seen = new Set([s]);
      const queue = [...deps];
      while (queue.length) {
        const d = queue.shift();
        if (!d || seen.has(d)) continue;
        seen.add(d);
        sources.push(d);
        queue.push(...depsOf(run, d));
      }
    } else if (afterWork && kind === "coder") sources = [s];
    const files = [...new Set(sources.flatMap((d) => d?.diffSummary?.changedFiles || []).filter(Boolean))];
    const res = resolveChecks({
      scopes: memoryScopesRef.list(),
      projectScopeIds: scopeId ? [scopeId] : [],
      files: files.length ? files : null,
      hints: extractFileHints((run.task || "") + " " + (s?.prompt || "") + " " + deps.map((d) => d?.prompt || "").join(" ")),
    });
    return isDefaultResolution(res) ? null : res;
  }

  function playbookSelfCheckOn(run) {
    if (!run.projectId || !projectsRef?.get) return true;
    try { return projectsRef.get(run.projectId)?.selfCheck !== false; } catch { return true; }
  }

  function pbStepKind(s) {
    if (!s || s.type === "mission" || s.gate || s.requireApproval) return "skip";
    const label = String(s.label || "");
    if (PB_REVIEW_RE.test(label)) return "reviewer";
    // Recognize existing saved presets without requiring a new stored field.
    const knownFixes = new Map([
      ["UI/UX Auditor", "fix visual issues"],
      ["Verifier", "fix anything broken"],
      ["Backend Audit", "Fix safe issues"],
      ["Frontend Audit", "Fix safe issues"],
    ]);
    const expected = knownFixes.get(label);
    if (expected && String(s.promptTemplate || "").split(/\n\s*\n/)[0].includes(expected)) return "coder";
    if (PB_SKIP_RE.test(label)) return "skip";
    if (PB_CODE_RE.test(label)) return "coder";
    return "skip";
  }

  function pbReviewerClaims(run, s) {
    const seen = new Set([s]);
    const queue = [...depsOf(run, s)];
    const found = [];
    while (queue.length) {
      const d = queue.shift();
      if (!d || seen.has(d)) continue;
      seen.add(d);
      if (d.selfCheck) found.push({ id: d.id, title: d.label, selfCheck: d.selfCheck });
      queue.push(...depsOf(run, d));
    }
    return found;
  }

  async function pbSelfCheckNudge(run, s) {
    const local = getActiveAdapter();
    if (run.mode !== "local" || !s.agentId || typeof local.steerAgent !== "function") return false;
    try {
      const woke = await local.steerAgent(s.agentId, nudgeMessage(s.selfCheck, pbChecks(run, s, { afterWork: true })), { issueId: s.issueId });
      const previousIds = [s.runId].filter(Boolean);
      if (s.issueId) for (const r of memory.state?.runs || []) if (r.issueId === s.issueId && !previousIds.includes(r.id)) previousIds.push(r.id);
      s._selfCheckAwaiting = null;
      if (woke?.runId && !previousIds.includes(woke.runId)) s.runId = woke.runId;
      else {
        s._selfCheckAwaiting = { previousIds };
        s.runId = null;
      }
    } catch { return false; }
    s.selfCheckNudges = (s.selfCheckNudges || 0) + 1;
    s.status = "running";
    s.finishedAt = null;
    return true;
  }

  async function pbStoreDiff(run, s, pr = null) {
    let summary = pr?.diffSummary || null;
    const id = pr?.id || s.runId;
    if (run.mode === "local" && id) {
      try {
        const adapter = getActiveAdapter();
        if (typeof adapter.getRunDiff === "function") {
          const diff = await adapter.getRunDiff(id);
          if (diff?.diffSummary) summary = diff.diffSummary;
          if (diff?.branch) s.branch = diff.branch;
          if (diff?.worktreePath) s.worktreePath = diff.worktreePath;
        }
      } catch {}
    }
    if (!summary || !Array.isArray(summary.changedFiles)) return;
    // A follow-up run may report only its own changes; keep the files the step already changed.
    const previousFiles = (s.diffSummary?.changedFiles || []).filter((f) => typeof f === "string" && f);
    const incomingFiles = summary.changedFiles.filter((f) => typeof f === "string" && f);
    const changedFiles = [...new Set([...previousFiles, ...incomingFiles])];
    // A follow-up that reports only its own files should not replace the earlier totals.
    const incremental = previousFiles.some((f) => !incomingFiles.includes(f));
    s.diffSummary = {
      branch: summary.branch || s.branch || null,
      worktreePath: summary.worktreePath || s.worktreePath || null,
      changedFiles,
      diffStat: incremental ? String(s.diffSummary?.diffStat || summary.diffStat || "").slice(0, 500) : String(summary.diffStat || "").slice(0, 500),
      insertions: incremental ? Number(s.diffSummary?.insertions || 0) + Number(summary.insertions || 0) : Number(summary.insertions || 0),
      deletions: incremental ? Number(s.diffSummary?.deletions || 0) + Number(summary.deletions || 0) : Number(summary.deletions || 0),
    };
  }

  // Returns true when the step was held for its single follow-up.
  async function pbApplySelfCheck(run, s) {
    if (!playbookSelfCheckOn(run) || pbStepKind(s) !== "coder") {
      if (s._selfCheckPreviousOutput != null) {
        s.output = mergeSelfCheckOutput(s._selfCheckPreviousOutput, s.output);
        delete s._selfCheckPreviousOutput;
      }
      return false;
    }
    const nudged = (s.selfCheckNudges || 0) > 0;
    const res = pbChecks(run, s, { afterWork: true });
    const expected = res ? expectedChecks(res) : null;
    const parsed = parseSelfCheck(s.output, expected);
    const prev = s.selfCheck;
    const use = nudged ? mergeFollowUpSelfCheck(prev, s.output, expected) : parsed;
    if (nudged && s._selfCheckPreviousOutput != null) {
      s.output = mergeSelfCheckOutput(s._selfCheckPreviousOutput, s.output);
      delete s._selfCheckPreviousOutput;
    }
    s.selfCheck = { ...use, nudged, at: nowIso(), ...(expected ? { expected } : {}) };
    if (!nudged && needsNudge(s.selfCheck)) {
      const previousOutput = String(s.output || "");
      if (await pbSelfCheckNudge(run, s)) {
        s._selfCheckPreviousOutput = previousOutput;
        s.selfCheck.nudged = true;
        return true;
      }
    }
    return false;
  }

  function startNode(run, s) {
    run.status = "running";
    const upstream = upstreamText(run, s);
    const prev = prevOutput(run, s);
    if (s.type === "mission") {
      startMissionStep(run, s, prev, upstream);
      return;
    }
    s.prompt = renderPrompt(s.promptTemplate, run.task, prev, upstream);
    delete s._selfCheckPrompt;
    delete s._selfCheckPreviousOutput;
    delete s._selfCheckAwaiting;
    if (playbookSelfCheckOn(run)) {
      const kind = pbStepKind(s);
      if (kind === "coder") s._selfCheckPrompt = workerSelfCheckBlock(pbChecks(run, s));
      else if (kind === "reviewer") s._selfCheckPrompt = reviewerSelfCheckBlock(pbReviewerClaims(run, s), pbChecks(run, s));
      if (s._selfCheckPrompt) s.prompt += "\n\n" + s._selfCheckPrompt;
    }
    s.startedAt = nowIso();
    const agents = memory.state?.agents || [];
    const agent = matchAgent(agents, s);
    if (!s.isDynamic || !s.agentId) {
      s.agentId = agent?.id || s.agentId || null;
      s.agentName = agent?.name || s.agentName || null;
    } else if (!s.agentName && agent?.id === s.agentId) s.agentName = agent.name;
    s.expectedSec = Math.round(historyAvgSec(run.playbookId, s.stepId, s.label) || s.estimatedSec || 60);
    if (run.mode === "local") {
      s.status = "starting";
      s.tokens = 0;
      s.costUsd = 0;
      dispatchLocal(run, s).catch((e) => failNode(run, s, e.message || e));
    } else if (run.mode === "demo") {
      s.status = "running";
      s.simDurationSec = demoDuration(s.estimatedSec);
      s.simStartedAt = Date.now();
      s.simElapsedSec = 0;
      const base = { Planner: 9000, Analyzer: 11000, Coder: 42000, Refactorer: 38000, "UI/UX Auditor": 24000, Reviewer: 14000, Verifier: 12000, "Reviewer & QA": 16000, "Backend Audit": 18000, "Frontend Audit": 18000, "Security Check": 14000 }[s.label] || (s.isDynamic ? 16000 : 18000);
      s.simTokens = Math.round(base * (0.8 + Math.random() * 0.5));
      const rate = 0.9 + Math.random() * 0.6;
      s.simCost = Math.round((s.simTokens / 10000) * rate * 100) / 100;
      s.tokens = 0;
      s.costUsd = 0;
      const tail = s.isDynamic ? ("/" + String(s.id).split("__").pop()) : "";
      s.branch = "playbook/" + String(run.id).slice(-6) + tail;
    } else {
      s.status = "starting";
      s.tokens = 0;
      s.costUsd = 0;
      dispatchLive(run, s).catch((e) => failNode(run, s, e.message || e));
    }
    syncCursor(run);
    saveRuns();
    broadcast(run, true);
    ensureTimer();
  }

  function pbDescription(description, s) {
    const check = s._selfCheckPrompt;
    if (!check || description.length <= 8000) return description.slice(0, 8000);
    const at = s.prompt.lastIndexOf("\n\n" + check);
    if (at < 0 || at + check.length + 2 !== s.prompt.length) return description.slice(0, 8000);
    const footer = description.slice(s.prompt.length + 1);
    if (description.slice(s.prompt.length, s.prompt.length + 1) !== "\n") return description.slice(0, 8000);
    return fitSelfCheckPrompt(s.prompt.slice(0, at), check, footer, 8000);
  }

  async function dispatchLocal(run, s) {
    const local = getActiveAdapter();
    if (!s.agentId) throw new Error("no agent available for step " + s.label);
    const agent = (memory.state?.agents || []).find((a) => a.id === s.agentId);
    if (agent?.rawStatus === "paused") throw new Error(s.label + ": agent is paused");
    const idx = Math.max(0, run.steps.indexOf(s));
    const title = ("[" + run.playbookName + " · " + (idx + 1) + "/" + run.steps.length + " " + s.label + "] " + run.task).slice(0, 200);
    const description = s.prompt + "\n\n---\nPlaybook run " + run.id + " · step " + (idx + 1) + " (" + s.label + "). When done, leave a short summary for the next step.";
    const issue = await local.createTask({
      title,
      description: pbDescription(description, s),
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

  async function dispatchLive(run, s) {
    if (!PAPERCLIP_API_KEY) throw new Error("Paperclip control is not configured (PAPERCLIP_API_KEY missing)");
    const companyId = memory.state?.company?.id;
    if (!companyId || !uuid(companyId)) throw new Error("company unknown");
    if (!s.agentId || !uuid(s.agentId)) throw new Error("no agent available for step " + s.label);
    const idx = Math.max(0, run.steps.indexOf(s));
    const title = ("[" + run.playbookName + " · " + (idx + 1) + "/" + run.steps.length + " " + s.label + "] " + run.task).slice(0, 200);
    const description = s.prompt + "\n\n---\nPlaybook run " + run.id + " · step " + (idx + 1) + " (" + s.label + "). When done, leave a comment with a short summary for the next step.";
    const issue = await pc("POST", "/companies/" + companyId + "/issues", { title, description: pbDescription(description, s), priority: "medium", status: "todo", assigneeAgentId: s.agentId });
    s.issueId = issue.id;
    s.issueIdentifier = issue.identifier || null;
    s.dispatchedAt = nowIso();
    if (!ACTIVE_RUN.has(run.status)) {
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

  async function liveOutput(s) {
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

  function demoOutput(run, s) {
    if (s.fanout?.enabled) {
      const items = demoFanoutItems(run.task, s.fanout.maxWorkers || DEFAULT_FANOUT);
      return "Plan ready. Spawning " + items.length + " parallel workers.\n\n```json\n" + JSON.stringify({ fanout: items }, null, 2) + "\n```";
    }
    const t = run.task.length > 80 ? run.task.slice(0, 77) + "…" : run.task;
    if (s.isDynamic) return s.label + " finished on branch " + (s.branch || "playbook") + ". " + s.label + " is ready for review.";
    const samples = {
      Planner: "Plan for «" + t + "»: 1) reproduce and locate the cause, 2) change the affected module, 3) add a regression test, 4) verify on the preview.",
      Analyzer: "Found 3 refactor candidates for «" + t + "»: duplicated fetch helpers, oversized view component, stale feature flag.",
      Coder: "Implemented the change on branch playbook/" + run.id.slice(-6) + ", added tests, committed locally (not pushed).",
      Refactorer: "Applied 3 refactorings, no behavior change, committed locally.",
      "UI/UX Auditor": "Checked desktop 1440 and mobile 390: fixed spacing and contrast issues, no overflow remaining.",
      Reviewer: "Review passed: tests green, diff scoped to the task. Ready to push and open the PR.",
      "Reviewer & QA": "Joined the worker branches. Tests green. Ready to merge after approval.",
      Verifier: "Tests and lint pass after the refactor.",
      "Scope & Triage": "Scope for «" + t + "»: backend API, frontend layout, and a security pass on auth.",
      "Backend Audit": "Backend audit clean aside from one validation gap, fixed on the audit branch.",
      "Frontend Audit": "Frontend audit: fixed a 390px overflow and a contrast miss.",
      "Security Check": "Security check: no secret leaks. Noted one missing auth check.",
      "Synthesis & PR Plan": "PR plan: land the three audit branches, then run the full suite.",
      "Approve Gate": "Waiting point cleared. Plan is ready to merge.",
      "Merge & Wrap-up": "Merged the approved branches and wrote the changelog.",
      "Manual Gate": "Audit plan is ready for a human go / no-go.",
    };
    const text = samples[s.label] || s.label + " finished «" + t + "».";
    return s.branch ? text + "\nBranch: " + s.branch : text;
  }

  function onNodeSucceeded(run, s) {
    if (checkBudget(run)) return;
    const kids = materializeFanout(run, s);
    if (kids.length) broadcast(run);
    pump(run);
  }

  function advanceDemo(run, s) {
    if (s.status !== "running") return "skip";
    const el = (Date.now() - s.simStartedAt) / 1000;
    s.simElapsedSec = Math.min(s.simDurationSec, el);
    const frac = Math.min(1, el / Math.max(0.05, s.simDurationSec));
    s.tokens = Math.round(s.simTokens * frac);
    s.costUsd = Math.round(s.simCost * frac * 10000) / 10000;
    if (frac >= 1) {
      s.status = "succeeded";
      s.finishedAt = nowIso();
      s.durationSec = Math.round(stepElapsedSec(s, Date.now()) * 10) / 10;
      s.tokens = s.simTokens;
      s.costUsd = s.simCost;
      s.output = demoOutput(run, s);
      return "done";
    }
    if (checkBudget(run)) return "budget";
    return "progress";
  }

  function tickDemo(run) {
    const running = run.steps.filter((s) => s.status === "running");
    const finished = [];
    let progress = false;
    for (const s of running) {
      if (s.type === "mission") {
        if (syncMissionStep(run, s)) return;
        progress = true;
        continue;
      }
      const result = advanceDemo(run, s);
      if (result === "budget") return;
      if (result === "done") finished.push(s);
      if (result === "progress") progress = true;
    }
    for (const s of finished) onNodeSucceeded(run, s);
    if (!finished.length && progress) {
      broadcast(run);
      if (Date.now() - lastPersist > 5000) saveRuns();
    }
  }

  function adoptAdapterRun(s, pr) {
    s.tokens = (pr.inputTokens || 0) + (pr.outputTokens || 0);
    s.costUsd = Math.round(Number(pr.costCents || 0)) / 100;
    if (pr.branch) s.branch = pr.branch;
    if (pr.worktreePath) s.worktreePath = pr.worktreePath;
    if (s.status === "starting") s.status = "running";
  }

  async function settleAdapterNode(run, s, pr, output) {
    s.finishedAt = pr.finishedAt || nowIso();
    s.durationSec = Math.round(stepElapsedSec(s, Date.now()) * 10) / 10;
    if (pr.branch) s.branch = pr.branch;
    if (pr.worktreePath) s.worktreePath = pr.worktreePath;
    if (pr.status === "succeeded" || pr.status === "completed") {
      s.output = output;
      if (pbStepKind(s) === "coder") {
        await pbStoreDiff(run, s, pr);
        if (!ACTIVE_RUN.has(run.status) || run.finishedAt) return;
      }
      if (await pbApplySelfCheck(run, s)) return;
      s.status = "succeeded";
      onNodeSucceeded(run, s);
    } else {
      if (s._selfCheckPreviousOutput != null) {
        s.output = mergeSelfCheckOutput(s._selfCheckPreviousOutput, output);
        delete s._selfCheckPreviousOutput;
      }
      s.status = "failed";
      s.error = pr.error || ("run " + pr.status);
      if (pr.status === "cancelled") {
        s.status = "cancelled";
        pump(run);
      } else failNode(run, s, s.error);
    }
  }

  async function tickLive(run) {
    if (!memory.state || memory.state.source === "demo") return;
    const active = run.steps.filter((s) => ACTIVE_NODE.has(s.status));
    for (const s of active) {
      if (run.finishedAt || !ACTIVE_RUN.has(run.status)) return;
      if (s.type === "mission") {
        if (syncMissionStep(run, s)) return;
        continue;
      }
      const runsAll = memory.state.runs || [];
      if (s._selfCheckAwaiting) {
        const waiting = s._selfCheckAwaiting;
        const next = runsAll.find((r) => s.issueId && r.issueId === s.issueId && !waiting.previousIds.includes(r.id));
        if (!next) {
          if (Date.now() - new Date(s.startedAt).getTime() > LIVE_STEP_TIMEOUT_MS) {
            failNode(run, s, "self-check follow-up did not start a run in time");
            return;
          }
          continue;
        }
        s.runId = next.id;
        delete s._selfCheckAwaiting;
      }
      let pr = s.runId ? runsAll.find((r) => r.id === s.runId) : null;
      if (!pr && s.issueId) {
        const since = new Date(s.dispatchedAt || s.startedAt).getTime() - 5000;
        const cands = runsAll.filter((r) => r.issueId === s.issueId && new Date(r.createdAt || r.startedAt || 0).getTime() >= since);
        pr = cands.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))[0] || null;
        if (pr) {
          s.runId = pr.id;
          if (pr.agentId && pr.agentId !== s.agentId) {
            s.agentId = pr.agentId;
            s.agentName = memory.state.agents?.find((a) => a.id === pr.agentId)?.name || s.agentName;
          }
        }
      }
      if (pr) adoptAdapterRun(s, pr);
      if (checkBudget(run)) return;
      const age = Date.now() - new Date(s.startedAt).getTime();
      if (!pr) {
        const issue = (memory.state.issues || []).find((i) => i.id === s.issueId);
        if (issue && ["done", "in_review"].includes(issue.status) && age > 15000) {
          s.finishedAt = nowIso();
          s.output = await liveOutput(s);
          if (pbStepKind(s) === "coder") {
            await pbStoreDiff(run, s);
            if (!ACTIVE_RUN.has(run.status) || run.finishedAt) return;
          }
          if (await pbApplySelfCheck(run, s)) continue;
          s.status = "succeeded";
          onNodeSucceeded(run, s);
          continue;
        }
        if (age > LIVE_START_TIMEOUT_MS) {
          failNode(run, s, "agent did not start a run in time");
          return;
        }
        continue;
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
        continue;
      }
      await settleAdapterNode(run, s, pr, await liveOutput(s));
    }
    if (ACTIVE_RUN.has(run.status)) {
      broadcast(run);
      if (Date.now() - lastPersist > 5000) saveRuns();
    }
  }

  async function tickLocal(run) {
    const local = getActiveAdapter();
    const active = run.steps.filter((s) => ACTIVE_NODE.has(s.status));
    for (const s of active) {
      if (run.finishedAt || !ACTIVE_RUN.has(run.status)) return;
      if (s.type === "mission") {
        if (syncMissionStep(run, s)) return;
        continue;
      }
      const runsAll = local.peekRuns?.() || memory.state?.runs || [];
      let pr = s.runId ? runsAll.find((r) => r.id === s.runId) : null;
      if (!pr && s.issueId) {
        const since = new Date(s.dispatchedAt || s.startedAt || 0).getTime() - 5000;
        const cands = runsAll.filter((r) => r.issueId === s.issueId && new Date(r.createdAt || r.startedAt || 0).getTime() >= since);
        pr = cands.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))[0] || null;
        if (pr) s.runId = pr.id;
      }
      if (pr) adoptAdapterRun(s, pr);
      if (checkBudget(run)) return;
      const age = Date.now() - new Date(s.startedAt).getTime();
      if (!pr) {
        if (age > LIVE_START_TIMEOUT_MS) {
          failNode(run, s, "agent did not start a run in time");
          return;
        }
        continue;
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
        continue;
      }
      let output = s.label + " finished";
      try {
        const logs = await local.getRunLog(pr.id, {});
        const text = logs.map((l) => l.message).filter(Boolean).slice(-20).join("\n");
        output = (text || (s.issueIdentifier ? s.issueIdentifier + " " : "") + s.label + " finished").slice(-3000);
      } catch { /* keep the short fallback */ }
      await settleAdapterNode(run, s, pr, output);
    }
    if (ACTIVE_RUN.has(run.status)) {
      broadcast(run);
      if (Date.now() - lastPersist > 5000) saveRuns();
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

  function list() {
    return { playbooks: loadPlaybooks(), mode: mode() };
  }

  function activeRunsOf(id) {
    return loadRuns().filter((r) => r.playbookId === id && ACTIVE_RUN.has(r.status));
  }

  function get(id) {
    const p = loadPlaybooks().find((x) => x.id === id);
    if (!p) throw bad("playbook not found", 404);
    return p;
  }

  function create(body) {
    const clean = cleanPlaybook(body || {});
    const p = { id: uid("pb"), ...clean, createdAt: nowIso(), updatedAt: nowIso() };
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
    get(id);
    const active = activeRunsOf(id);
    if (active.length) {
      throw bad("playbook has " + active.length + " active run" + (active.length === 1 ? "" : "s") + "; stop " + (active.length === 1 ? "it" : "them") + " first", 409);
    }
    playbooks = loadPlaybooks().filter((x) => x.id !== id);
    savePlaybooks();
    broadcastList();
    return { id };
  }

  function restoreDefaults() {
    loadPlaybooks();
    const missing = presetPlaybooks().filter((p) => !playbooks.some((x) => x.id === p.id));
    if (missing.length) {
      playbooks.push(...missing);
      savePlaybooks();
      broadcastList();
    }
    return { restored: missing.map((p) => p.id), playbooks };
  }

  function duplicate(id) {
    const p = get(id);
    const idMap = new Map();
    const steps = p.steps.map((s) => {
      const nid = uid("st");
      idMap.set(s.id, nid);
      return { ...s, id: nid };
    });
    for (const s of steps) s.dependsOn = (s.dependsOn || []).map((d) => idMap.get(d)).filter(Boolean);
    const copy = {
      ...structuredClone(p),
      id: uid("pb"),
      name: (p.name + " copy").slice(0, 80),
      steps,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    loadPlaybooks().push(copy);
    savePlaybooks();
    broadcastList();
    return copy;
  }

  function blankNode(def) {
    return {
      id: def.id,
      stepId: def.id,
      type: cleanStepType(def.type),
      parentStepId: null,
      isDynamic: false,
      label: def.label,
      mission: def.mission ? { ...def.mission } : null,
      gateConfig: def.gateConfig ? { ...def.gateConfig, show: [...(def.gateConfig.show || [])] } : null,
      inputs: Array.isArray(def.inputs) ? def.inputs.map((x) => ({ ...x })) : [],
      missionId: null,
      missionStatus: null,
      topologyId: def.mission?.topologyId || null,
      topologyName: null,
      outputs: null,
      gateContext: null,
      agentId: def.agentId || null,
      agentName: null,
      promptTemplate: def.promptTemplate,
      requireApproval: Boolean(def.requireApproval || def.gate),
      gate: Boolean(def.requireApproval || def.gate),
      dependsOn: [...(def.dependsOn || [])],
      fanout: def.fanout ? { ...def.fanout } : null,
      estimatedSec: def.estimatedSec,
      expectedSec: def.estimatedSec,
      status: "pending",
      tokens: 0,
      costUsd: 0,
      output: "",
      branch: null,
      worktreePath: null,
    };
  }

  function start(id, body = {}) {
    const p = get(id);
    const task = String(body.task || "").trim();
    if (!task) throw bad("task is required");
    if (task.length > 4000) throw bad("task is too long");
    assertAcyclic(p.steps || []);
    const cap = body.budgetCapUsd != null && body.budgetCapUsd !== "" ? Math.round(clampNum(body.budgetCapUsd, 0, 100000, p.budgetCapUsd) * 100) / 100 : p.budgetCapUsd;
    const run = {
      id: uid("pbr"),
      playbookId: p.id,
      playbookName: p.name,
      projectId: body.projectId ? String(body.projectId).trim().slice(0, 80) : (p.projectId || null),
      task,
      budgetCapUsd: cap,
      approveBeforePush: Boolean(p.approveBeforePush),
      mode: mode(),
      status: "running",
      currentStepIndex: 0,
      steps: p.steps.map(blankNode),
      gate: null,
      gates: [],
      error: null,
      tgMessageId: null,
      triggerId: body.triggerId ? String(body.triggerId).slice(0, 80) : null,
      triggerRunId: body.triggerRunId ? String(body.triggerRunId).slice(0, 80) : null,
      triggerChainDepth: Number(body.triggerChainDepth || 0) || 0,
      triggerChainIds: Array.isArray(body.triggerChainIds) ? body.triggerChainIds.map((x) => String(x).slice(0, 80)).slice(0, 20) : [],
      startedAt: nowIso(),
      finishedAt: null,
    };
    loadRuns().unshift(run);
    saveRuns();
    pump(run);
    const decorated = decorate(run);
    if (!body.skipTelegramStartCard && memory.telegram && typeof memory.telegram.onPlaybookStart === "function") {
      Promise.resolve(memory.telegram.onPlaybookStart(decorated)).catch(() => {});
    }
    return decorated;
  }

  function findRun(runId) {
    const r = loadRuns().find((x) => x.id === runId);
    if (!r) throw bad("run not found", 404);
    return hydrateRun(r);
  }

  function pickWaiting(run, stepId) {
    const waiting = waitingNodes(run);
    if (!waiting.length) return null;
    if (stepId) {
      const wanted = String(stepId);
      return waiting.find((s) => s.id === wanted || s.stepId === wanted) || null;
    }
    if (waiting.length === 1) return waiting[0];
    const cursor = run.steps[run.currentStepIndex];
    if (cursor && WAITING.has(cursor.status)) return cursor;
    return waiting[0];
  }

  function approve(runId, via = "ui", stepId = null, opts = {}) {
    const run = findRun(runId);
    if (!ACTIVE_RUN.has(run.status)) throw bad("run is not waiting for approval", 409);
    const s = pickWaiting(run, stepId);
    if (!s) throw bad(stepId ? "that step is not waiting for approval" : "run is not waiting for approval", 409);
    s.approved = true;
    s.approvedVia = via;
    s.approvedAt = nowIso();
    if (opts?.note) s.approvedNote = String(opts.note).slice(0, 500);
    if (Array.isArray(opts?.selectedItems)) {
      s.selectedItems = opts.selectedItems.map((x) => String(x || "").trim().slice(0, 300)).filter(Boolean).slice(0, 60);
    }
    if (s.gateSince) {
      const paused = (Date.now() - new Date(s.gateSince).getTime()) / 1000;
      run.pausedSec = (run.pausedSec || 0) + paused;
      s.pausedSec = (s.pausedSec || 0) + paused;
    }
    if (s.type === "gate") {
      s.status = "succeeded";
      s.startedAt = s.startedAt || s.gateSince || nowIso();
      s.finishedAt = nowIso();
      s.output = "Approved via " + via + (s.approvedNote ? ": " + s.approvedNote : "");
    } else {
      s.status = "pending";
    }
    pump(run);
    return decorate(run);
  }

  function reject(runId, via = "ui", stepId = null) {
    const run = findRun(runId);
    if (!ACTIVE_RUN.has(run.status)) throw bad("run is not waiting for approval", 409);
    const s = pickWaiting(run, stepId);
    if (!s) throw bad(stepId ? "that step is not waiting for approval" : "run is not waiting for approval", 409);
    s.status = "cancelled";
    s.rejectedVia = via;
    s.error = "Rejected";
    s.finishedAt = nowIso();
    if (!stepId) {
      finishRun(run, "rejected", "Rejected at " + s.label);
      return decorate(run);
    }
    pump(run);
    return decorate(run);
  }

  function stop(runId) {
    const run = findRun(runId);
    if (!ACTIVE_RUN.has(run.status)) throw bad("run is not active", 409);
    const active = run.steps.filter((s) => ACTIVE_NODE.has(s.status));
    for (const s of active) cancelStepRuns(run, s);
    finishRun(run, "stopped", "Stopped by user");
    return decorate(run);
  }

  function resolveStep(run, stepIndex) {
    const raw = String(stepIndex);
    if (/^\d+$/.test(raw)) {
      const idx = Number(raw);
      if (idx >= 0 && idx < run.steps.length) return { idx, step: run.steps[idx] };
    }
    const idx = run.steps.findIndex((s) => s.id === raw || s.stepId === raw);
    if (idx >= 0) return { idx, step: run.steps[idx] };
    throw bad("step not found", 404);
  }

  async function stepLogs(runId, stepIndex) {
    const run = findRun(runId);
    const { idx, step: s } = resolveStep(run, stepIndex);
    let logs = [];
    let paperclipRun = null;
    let note = null;
    if (run.mode === "demo") {
      syncDemoStepLogs(run, s, idx);
      logs = Array.isArray(s.logs) ? s.logs : [];
      if (!s.startedAt) note = WAITING.has(s.status) ? "Waiting for approval before this step starts." : "This step has not started yet.";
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
        paperclipRun = pr ? { id: pr.id, status: pr.status, agentId: pr.agentId, issueIdentifier: pr.issueIdentifier || s.issueIdentifier || null, inputTokens: pr.inputTokens || 0, outputTokens: pr.outputTokens || 0, costCents: pr.costCents ?? null, startedAt: pr.startedAt || null, finishedAt: pr.finishedAt || null, branch: pr.branch || s.branch || null, worktreePath: pr.worktreePath || s.worktreePath || null } : { id: localRunId, status: SUCCESS.has(s.status) ? "succeeded" : s.status, branch: s.branch || null, worktreePath: s.worktreePath || null };
      } else if (!s.startedAt) {
        note = WAITING.has(s.status) ? "Waiting for approval before this step starts." : "This step has not started yet.";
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
        paperclipRun = pr ? { id: pr.id, status: pr.status, agentId: pr.agentId, issueIdentifier: pr.issueIdentifier || s.issueIdentifier || null, inputTokens: pr.inputTokens || 0, outputTokens: pr.outputTokens || 0, costCents: pr.costCents ?? null, startedAt: pr.startedAt || null, finishedAt: pr.finishedAt || null, branch: pr.branch || s.branch || null } : { id: pcRunId, status: SUCCESS.has(s.status) ? "succeeded" : s.status };
      } else if (!s.startedAt) {
        note = WAITING.has(s.status) ? "Waiting for approval before this step starts." : "This step has not started yet.";
      } else {
        note = "Waiting for the agent's Paperclip run to appear…";
      }
    }
    return {
      runId: run.id,
      stepIndex: idx,
      stepId: s.id,
      nodeId: s.id,
      mode: run.mode,
      step: {
        label: s.label,
        status: s.status,
        agentId: s.agentId || null,
        agentName: s.agentName || null,
        runId: run.mode === "demo" ? run.id + ":" + idx : (paperclipRun?.id || s.runId || null),
        issueId: s.issueId || null,
        issueIdentifier: s.issueIdentifier || null,
        branch: s.branch || paperclipRun?.branch || null,
        worktreePath: s.worktreePath || paperclipRun?.worktreePath || null,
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
    const out = [];
    for (const r of loadRuns()) {
      if (!ACTIVE_RUN.has(r.status)) continue;
      const waiting = waitingNodes(r);
      const costUsd = Math.round(r.steps.reduce((a, x) => a + (x.costUsd || 0), 0) * 10000) / 10000;
      waiting.forEach((s) => {
        const idx = r.steps.indexOf(s);
        out.push({
          id: r.id + ":" + s.id,
          runId: r.id,
          playbookId: r.playbookId,
          playbookName: r.playbookName,
          task: r.task,
          stepIndex: idx,
          stepId: s.id,
          nodeId: s.id,
          stepCount: r.steps.length,
          stepLabel: s.label || "step",
          reason: s.gateReason || "manual",
          agentId: s.agentId || null,
          agentName: s.agentName || null,
          since: s.gateSince || r.gate?.since || r.startedAt,
          costUsd,
          budgetCapUsd: r.budgetCapUsd ?? null,
          stepType: s.type || "task",
          gateContext: s.gateContext || null,
        });
      });
    }
    return out;
  }

  function listRuns(limit = 50) {
    return { runs: loadRuns().slice(0, limit).map(decorate), mode: mode() };
  }

  // Retention: trim step outputs and logs of finished runs older than cutoffMs.
  function pruneOldOutputs(cutoffMs) {
    let n = 0;
    for (const r of loadRuns()) {
      if (ACTIVE_RUN.has(r.status) || r.outputsPrunedAt) continue;
      const end = Date.parse(r.finishedAt || r.startedAt || r.createdAt || "");
      if (!Number.isFinite(end) || end >= cutoffMs) continue;
      for (const s of r.steps || []) {
        if (typeof s.output === "string" && s.output.length > 1000) s.output = s.output.slice(0, 1000) + "\n" + "[output pruned by retention]";
        if (Array.isArray(s.logs) && s.logs.length) s.logs = [];
      }
      r.outputsPrunedAt = new Date().toISOString();
      n++;
    }
    if (n) saveRuns();
    return n;
  }

  function boot() {
    loadPlaybooks();
    loadRuns();
    if (runs.some((r) => r.status === "running" || (r.cancelWatchUntil && Date.now() <= r.cancelWatchUntil))) ensureTimer();
  }

  function getRun(runId) {
    return decorate(findRun(runId));
  }

  function removeRun(runId) {
    const run = findRun(runId);
    if (ACTIVE_RUN.has(run.status)) throw bad("cannot delete an active playbook run; stop it first", 409);
    runs = loadRuns().filter((x) => x.id !== runId);
    saveRuns();
    try { memory.sendAll?.({ type: "playbook_run_deleted", id: runId }); } catch {}
    return { id: runId };
  }

  function clearFinishedRuns() {
    const before = loadRuns();
    const kept = before.filter((x) => ACTIVE_RUN.has(x.status));
    const removed = before.length - kept.length;
    if (removed > 0) {
      runs = kept;
      saveRuns();
      try { memory.sendAll?.({ type: "playbook_runs_cleared", removed }); } catch {}
    }
    return { removed };
  }

  function setTelegramMessage(runId, messageId) {
    const run = loadRuns().find((x) => x.id === runId);
    if (!run) return null;
    run.tgMessageId = messageId || null;
    saveRuns();
    return run.tgMessageId;
  }

  return { setMissions, setProjects, setMemoryScopes, setTriggers, list, get, create, update, remove, restoreDefaults, duplicate, start, approve, reject, stop, listRuns, getRun, removeRun, clearFinishedRuns, pruneOldOutputs, setTelegramMessage, stepLogs, boot, mode, pendingGates };
}

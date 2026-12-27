// Supervisor Missions engine: active orchestrator (observe -> decide -> act) loop
// across Paperclip, Local CLI, and Demo adapters.
import crypto from "node:crypto";
import { readJson, writeJson } from "./data-dir.js";
import { getActiveAdapter } from "../adapters/registry.js";
import { pc, fetchLogs, PAPERCLIP_API_KEY } from "../adapters/paperclip.js";

const FILE = "missions.json";
const MAX_MISSIONS = 60;
const TICK_MS = 1000;
const LIVE_WATCHDOG_MS = 30000;
const ACTIVE_MISSION = new Set(["running", "waiting_human"]);
const ACTIVE_WORKER = new Set(["pending", "running", "starting", "queued", "in_progress"]);
const DONE_WORKER = new Set(["succeeded", "completed", "done"]);
const FAIL_WORKER = new Set(["failed", "error", "timed_out", "cancelled"]);
const ROLES = new Set(["coder", "reviewer", "researcher", "qa"]);

const nowIso = () => new Date().toISOString();
const uid = (prefix) => prefix + "_" + Date.now().toString(36) + "_" + crypto.randomBytes(3).toString("hex");
const clamp = (v, lo, hi, fb) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fb;
};

function demoScale() {
  const s = Number(process.env.MISSION_DEMO_SCALE || process.env.PLAYBOOK_DEMO_SCALE || 1);
  return Number.isFinite(s) && s > 0 ? s : 1;
}

function parseJsonDecision(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [];
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const firstBrace = raw.indexOf("{");
  const lastBrace = raw.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(raw.slice(firstBrace, lastBrace + 1));
  candidates.push(raw);
  for (const c of candidates) {
    try {
      const obj = JSON.parse(c);
      if (obj && typeof obj === "object" && (Array.isArray(obj.actions) || typeof obj.summary === "string")) {
        return {
          summary: String(obj.summary || "").slice(0, 400),
          actions: Array.isArray(obj.actions) ? obj.actions : [],
        };
      }
    } catch { /* try next candidate */ }
  }
  return null;
}

function matchAgent(agents, preferredId, roleHint) {
  const list = Array.isArray(agents) ? agents : [];
  if (preferredId) {
    const exact = list.find((a) => a.id === preferredId);
    if (exact) return exact;
  }
  const active = list.filter((a) => a.rawStatus !== "paused" && a.status !== "terminated");
  const pool = active.length ? active : list;
  if (roleHint) {
    const rx = new RegExp(roleHint, "i");
    const byRole = pool.find((a) => rx.test(String(a.name || "")) || rx.test(String(a.role || "")) || rx.test(String(a.title || "")));
    if (byRole) return byRole;
  }
  return pool[0] || null;
}

function workerElapsedSec(w) {
  if (!w.startedAt) return 0;
  const end = w.finishedAt ? new Date(w.finishedAt).getTime() : Date.now();
  return Math.max(0, Math.round((end - new Date(w.startedAt).getTime()) / 1000));
}

function decorate(m) {
  const elapsedSec = m.startedAt
    ? Math.max(0, Math.round(((m.finishedAt ? new Date(m.finishedAt).getTime() : Date.now()) - new Date(m.startedAt).getTime()) / 1000))
    : 0;
  const workers = (m.workers || []).map((w) => ({
    id: w.id,
    title: w.title,
    role: w.role,
    agentId: w.agentId,
    agentName: w.agentName,
    issueId: w.issueId || null,
    issueIdentifier: w.issueIdentifier || null,
    runId: w.runId || null,
    status: w.status,
    cycleSpawned: w.cycleSpawned || 1,
    iteration: w.iteration || 1,
    parentWorkerId: w.parentWorkerId || null,
    costUsd: Math.round(Number(w.costUsd || 0) * 10000) / 10000,
    tokens: Math.round(Number(w.tokens || 0)),
    output: w.output || "",
    error: w.error || null,
    startedAt: w.startedAt || null,
    finishedAt: w.finishedAt || null,
    elapsedSec: workerElapsedSec(w),
    steeredCount: w.steeredCount || 0,
  }));
  return {
    id: m.id,
    title: m.title,
    goal: m.goal,
    status: m.status,
    adapterMode: m.adapterMode,
    supervisorAgentId: m.supervisorAgentId || null,
    supervisorAgentName: m.supervisorAgentName || "Supervisor",
    workerAgentIds: Array.isArray(m.workerAgentIds) ? m.workerAgentIds : [],
    budgetCapUsd: m.budgetCapUsd,
    maxCycles: m.maxCycles,
    maxWorkers: m.maxWorkers,
    requireHumanApproval: Boolean(m.requireHumanApproval),
    cycle: m.cycle || 0,
    costUsd: Math.round(Number(m.costUsd || 0) * 10000) / 10000,
    tokens: Math.round(Number(m.tokens || 0)),
    createdAt: m.createdAt,
    startedAt: m.startedAt,
    finishedAt: m.finishedAt || null,
    elapsedSec,
    error: m.error || null,
    summary: m.summary || "",
    workers,
    decisions: (m.decisions || []).slice(-60),
    escalation: m.escalation || null,
    supervisorBusy: Boolean(m.supervisorRun && ACTIVE_WORKER.has(m.supervisorRun.status)),
  };
}

export function createMissions({ memory, refresh }) {
  let missions = null;
  let timer = null;

  function load() {
    if (missions) return missions;
    const raw = readJson(FILE, []);
    missions = Array.isArray(raw) ? raw.slice(0, MAX_MISSIONS) : [];
    return missions;
  }

  function save() {
    if (!missions) return;
    if (missions.length > MAX_MISSIONS) missions = missions.slice(0, MAX_MISSIONS);
    writeJson(FILE, missions);
  }

  function broadcast(m) {
    try { memory.sendAll?.({ type: "mission", mission: decorate(m) }); } catch {}
  }

  function ensureTimer() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch((e) => console.warn("missions tick: " + (e.message || e)));
    }, TICK_MS);
    timer.unref?.();
  }

  function stopTimerIfIdle() {
    if (!timer) return;
    if (load().some((m) => m.status === "running")) return;
    clearInterval(timer);
    timer = null;
  }

  function recordDecision(m, { summary, action, targetWorkerId = null, reason = "", costUsd = 0 }) {
    m.decisions = m.decisions || [];
    m.decisions.push({
      cycle: m.cycle || 1,
      at: nowIso(),
      summary: String(summary || action || "supervisor step").slice(0, 300),
      action: String(action || "observe"),
      targetWorkerId: targetWorkerId || null,
      reason: String(reason || "").slice(0, 300),
      costUsd: Math.round(Number(costUsd || 0) * 10000) / 10000,
    });
    if (m.decisions.length > 100) m.decisions = m.decisions.slice(-100);
  }

  function recomputeTotals(m) {
    let cost = Number(m._supervisorCostUsd || 0);
    let tokens = Number(m._supervisorTokens || 0);
    for (const w of m.workers || []) {
      cost += Number(w.costUsd || 0);
      tokens += Number(w.tokens || 0);
    }
    m.costUsd = Math.round(cost * 10000) / 10000;
    m.tokens = Math.round(tokens);
  }

  async function cancelAdapterRun(mode, runId) {
    if (!runId || mode === "demo") return;
    try {
      const adapter = getActiveAdapter();
      if (adapter && typeof adapter.stopRun === "function") {
        await adapter.stopRun(runId);
        return;
      }
    } catch {}
    if (mode === "paperclip" && PAPERCLIP_API_KEY) {
      pc("POST", "/heartbeat-runs/" + runId + "/cancel", {}).catch(() => {});
    }
  }

  function finishMission(m, status, { error = null, summary = null } = {}) {
    if (m.finishedAt && !ACTIVE_MISSION.has(m.status)) return;
    m.status = status;
    m.finishedAt = nowIso();
    if (error) m.error = String(error).slice(0, 500);
    if (summary) m.summary = String(summary).slice(0, 600);
    if (status !== "waiting_human" && m.escalation && !m.escalation.resolvedAt) {
      m.escalation.resolvedAt = nowIso();
      m.escalation.decision = status;
    }
    for (const w of m.workers || []) {
      if (ACTIVE_WORKER.has(w.status) || w.status === "stuck") {
        w.status = status === "done" ? "succeeded" : "cancelled";
        w.finishedAt = w.finishedAt || nowIso();
        if (w.runId && status !== "done") cancelAdapterRun(m.adapterMode, w.runId);
      }
    }
    if (m.supervisorRun && ACTIVE_WORKER.has(m.supervisorRun.status)) {
      m.supervisorRun.status = "cancelled";
      if (m.supervisorRun.runId) cancelAdapterRun(m.adapterMode, m.supervisorRun.runId);
    }
    recomputeTotals(m);
    save();
    broadcast(m);
    if (memory.telegram && typeof memory.telegram.onMissionFinish === "function") {
      Promise.resolve(memory.telegram.onMissionFinish(decorate(m))).catch(() => {});
    }
    setTimeout(() => refresh?.(true), 60);
    stopTimerIfIdle();
  }

  function checkBudget(m) {
    recomputeTotals(m);
    if (!m.budgetCapUsd || m.budgetCapUsd <= 0) return false;
    if (m.costUsd <= m.budgetCapUsd) return false;
    const msg = "Budget cap $" + Number(m.budgetCapUsd).toFixed(2) + " exceeded ($" + m.costUsd.toFixed(2) + ")";
    recordDecision(m, {
      action: "budget_stop",
      summary: msg,
      reason: "Hard mission budget cap reached; cancelling active workers.",
      costUsd: m.costUsd,
    });
    finishMission(m, "budget_stopped", { error: msg });
    return true;
  }

  // ---------- Worker dispatch across Paperclip / Local / Demo ----------
  function spawnWorker(m, spec) {
    const workers = m.workers || [];
    if (workers.length >= m.maxWorkers) {
      recordDecision(m, {
        action: "skip_spawn",
        summary: "Worker cap (" + m.maxWorkers + ") reached; skipped " + (spec.title || "worker"),
        reason: "maxWorkers limit",
      });
      return null;
    }
    const role = ROLES.has(spec.role) ? spec.role : "coder";
    const agents = memory.state?.agents || [];
    const poolIds = m.workerAgentIds?.length ? new Set(m.workerAgentIds) : null;
    const poolAgents = poolIds ? agents.filter((a) => poolIds.has(a.id)) : agents;
    const agent = matchAgent(poolAgents.length ? poolAgents : agents, spec.agentId, role);

    const w = {
      id: uid("wrk"),
      title: String(spec.title || (role + " worker")).slice(0, 80),
      role,
      agentId: agent?.id || spec.agentId || null,
      agentName: agent?.name || (role === "reviewer" ? "Reviewer" : role === "qa" ? "QA" : "Worker"),
      issueId: null,
      issueIdentifier: null,
      runId: null,
      status: "running",
      cycleSpawned: m.cycle || 1,
      iteration: Math.max(1, Math.round(Number(spec.iteration) || 1)),
      parentWorkerId: spec.parentWorkerId || null,
      prompt: String(spec.prompt || m.goal).slice(0, 4000),
      costUsd: 0,
      tokens: 0,
      output: "",
      error: null,
      startedAt: nowIso(),
      finishedAt: null,
      steeredCount: 0,
    };

    if (m.adapterMode === "demo") {
      const scale = demoScale();
      const baseSec = role === "reviewer" ? 3.5 : role === "qa" ? 4.5 : 5.5;
      w._simDurationSec = Math.max(0.08, Math.round(baseSec * scale * 100) / 100);
      w._simStartedAt = Date.now();
      w._simTargetTokens = role === "coder" ? 18000 : 11000;
      w._simTargetCost = Math.round((role === "coder" ? 0.55 : 0.32) * 100) / 100;
      w._willStall = Boolean(spec._willStall);
    } else {
      dispatchLiveWorker(m, w).catch((e) => {
        w.status = "failed";
        w.error = String(e.message || e).slice(0, 300);
        w.finishedAt = nowIso();
        m._needsDecision = true;
        save();
        broadcast(m);
      });
    }

    workers.push(w);
    m.workers = workers;
    recordDecision(m, {
      action: spec.parentWorkerId ? "request_review" : "spawn_worker",
      targetWorkerId: w.id,
      summary: (spec.parentWorkerId ? "Requested review: " : "Spawned worker: ") + w.title + " (" + w.role + ")",
      reason: spec.reason || spec.prompt?.slice(0, 140) || "",
    });
    return w;
  }

  async function dispatchLiveWorker(m, w) {
    const adapter = getActiveAdapter();
    if (!w.agentId) throw new Error("no agent available for worker " + w.title);
    const title = ("[Mission · " + w.role.toUpperCase() + "] " + w.title).slice(0, 180);
    const description = [
      "Mission: " + m.title,
      "Goal: " + m.goal,
      "Worker role: " + w.role + " (iteration #" + w.iteration + ")",
      "",
      w.prompt,
      "",
      "---",
      "Mission ID: " + m.id + " · Worker ID: " + w.id + ". Report concise results and any blockers when finished.",
    ].join("\n").slice(0, 8000);

    const created = await adapter.createTask({
      title,
      description,
      priority: "high",
      status: "todo",
      assigneeAgentId: w.agentId,
      wake: true,
      source: "mission",
    });
    w.issueId = created?.id || null;
    w.issueIdentifier = created?.identifier || null;
    w.runId = created?.runId || null;
    w.dispatchedAt = nowIso();
    if (!ACTIVE_MISSION.has(m.status)) {
      if (w.runId) cancelAdapterRun(m.adapterMode, w.runId);
      w.status = "cancelled";
      w.finishedAt = nowIso();
    }
    save();
    broadcast(m);
    setTimeout(() => refresh?.(true), 120);
  }

  async function steerWorker(m, workerId, message, reason) {
    const w = (m.workers || []).find((x) => x.id === workerId);
    if (!w) return;
    w.steeredCount = (w.steeredCount || 0) + 1;
    w.lastSteerAt = nowIso();
    if (m.adapterMode === "demo") {
      if (w.status === "stuck") {
        w.status = "running";
        w._willStall = false;
        w._simStartedAt = Date.now() - Math.round((w._simDurationSec || 2) * 500);
      }
      w.output = (w.output ? w.output + "\n" : "") + "[Supervisor steer] " + String(message || "").slice(0, 200);
    } else if (w.agentId) {
      try {
        const adapter = getActiveAdapter();
        await adapter.steerAgent(w.agentId, String(message || "Continue and report status"), { issueId: w.issueId });
      } catch (e) {
        w.error = "steer warning: " + String(e.message || e).slice(0, 120);
      }
    }
    recordDecision(m, {
      action: "steer_worker",
      targetWorkerId: w.id,
      summary: "Steered " + w.title + ": " + String(message || "").slice(0, 100),
      reason: reason || "Unblocking worker",
    });
  }

  function retryWorker(m, workerId, prompt, reason) {
    const prev = (m.workers || []).find((x) => x.id === workerId);
    if (!prev) return null;
    if (m.adapterMode === "demo") {
      prev.status = "running";
      prev.iteration = (prev.iteration || 1) + 1;
      prev.error = null;
      prev.finishedAt = null;
      prev._simStartedAt = Date.now();
      prev._willStall = false;
      prev.output = (prev.output ? prev.output + "\n" : "") + "[Retry iter #" + prev.iteration + "] " + String(prompt || "").slice(0, 180);
      recordDecision(m, {
        action: "retry_worker",
        targetWorkerId: prev.id,
        summary: "Retried " + prev.title + " (iter #" + prev.iteration + ")",
        reason: reason || "Revision requested",
      });
      return prev;
    }
    prev.iteration = (prev.iteration || 1) + 1;
    prev.status = "running";
    prev.error = null;
    prev.finishedAt = null;
    prev.prompt = String(prompt || prev.prompt).slice(0, 4000);
    dispatchLiveWorker(m, prev).catch((e) => {
      prev.status = "failed";
      prev.error = String(e.message || e).slice(0, 300);
      prev.finishedAt = nowIso();
      m._needsDecision = true;
    });
    recordDecision(m, {
      action: "retry_worker",
      targetWorkerId: prev.id,
      summary: "Retried " + prev.title + " (iter #" + prev.iteration + ")",
      reason: reason || "Revision requested",
    });
    return prev;
  }

  function escalateToHuman(m, question, reason) {
    m.status = "waiting_human";
    m.escalation = {
      reason: String(reason || "Supervisor requested human approval").slice(0, 300),
      question: String(question || "Review mission progress and approve completion?").slice(0, 500),
      requestedAt: nowIso(),
      resolvedAt: null,
      decision: null,
      note: null,
    };
    recordDecision(m, {
      action: "escalate_to_human",
      summary: "Waiting for human approval: " + m.escalation.question.slice(0, 120),
      reason: m.escalation.reason,
    });
    save();
    broadcast(m);
    if (memory.telegram && typeof memory.telegram.onMissionEscalation === "function") {
      Promise.resolve(memory.telegram.onMissionEscalation(decorate(m))).catch(() => {});
    }
    setTimeout(() => refresh?.(true), 60);
    stopTimerIfIdle();
  }

  function executeActions(m, decision) {
    const actions = Array.isArray(decision?.actions) ? decision.actions : [];
    if (!actions.length && decision?.summary) {
      recordDecision(m, { action: "observe", summary: decision.summary });
      return;
    }
    for (const act of actions) {
      if (!ACTIVE_MISSION.has(m.status) || m.status === "waiting_human") break;
      const type = String(act?.type || "").toLowerCase();
      if (type === "spawn_worker") {
        spawnWorker(m, act);
      } else if (type === "steer_worker") {
        steerWorker(m, act.workerId, act.message, act.reason).catch(() => {});
      } else if (type === "retry_worker") {
        retryWorker(m, act.workerId, act.prompt, act.reason);
      } else if (type === "request_review") {
        const target = (m.workers || []).find((x) => x.id === act.workerId);
        spawnWorker(m, {
          title: act.title || ("Review: " + (target?.title || "worker output")),
          role: "reviewer",
          agentId: act.reviewerAgentId || act.agentId || null,
          parentWorkerId: target?.id || null,
          prompt: (act.prompt || "Review the work and verify tests/edge cases.") + (target?.output ? "\n\nWorker output:\n" + target.output.slice(-1500) : ""),
          reason: act.reason || "Quality review gate",
        });
      } else if (type === "escalate_to_human") {
        escalateToHuman(m, act.question, act.reason);
        return;
      } else if (type === "complete") {
        recordDecision(m, {
          action: "complete",
          summary: String(act.summary || decision.summary || "Mission goal achieved"),
          reason: act.reason || "All workers and checks passed",
        });
        finishMission(m, "done", { summary: act.summary || decision.summary || "Completed by supervisor." });
        return;
      }
    }
  }

  // ---------- Live Supervisor Turn (Paperclip / Local) ----------
  function buildSupervisorPrompt(m) {
    const agents = (memory.state?.agents || []).map((a) => ({ id: a.id, name: a.name, role: a.role || a.title || "" }));
    const snapshot = {
      missionId: m.id,
      title: m.title,
      goal: m.goal,
      cycle: m.cycle,
      maxCycles: m.maxCycles,
      maxWorkers: m.maxWorkers,
      workersSpawned: (m.workers || []).length,
      budgetCapUsd: m.budgetCapUsd,
      spentUsd: m.costUsd,
      requireHumanApproval: m.requireHumanApproval,
      humanNudges: (m.pendingNudges || []).slice(-5),
      availableAgents: agents.slice(0, 12),
      workers: (m.workers || []).map((w) => ({
        id: w.id,
        title: w.title,
        role: w.role,
        status: w.status,
        iteration: w.iteration,
        parentWorkerId: w.parentWorkerId,
        elapsedSec: workerElapsedSec(w),
        costUsd: w.costUsd,
        error: w.error,
        outputTail: String(w.output || "").slice(-400),
      })),
    };
    return [
      "You are the Supervisor Orchestrator for a Swarm Mission. Observe the current state and decide the next concrete actions.",
      "Respond ONLY with a JSON object matching:",
      '{ "summary": "short status", "actions": [ { "type": "spawn_worker"|"steer_worker"|"retry_worker"|"request_review"|"escalate_to_human"|"complete", ... } ] }',
      "Rules:",
      "- Spawn parallel workers for independent subtasks (up to maxWorkers).",
      "- Steer stuck workers or retry failed/rejected workers.",
      "- Request a reviewer worker before completing important code changes.",
      m.requireHumanApproval ? "- Before final completion, emit escalate_to_human so the owner can approve." : "- Emit complete once the goal is verified.",
      "",
      "STATE JSON:",
      JSON.stringify(snapshot, null, 2),
    ].join("\n");
  }

  async function dispatchSupervisorTurn(m) {
    if (m.cycle >= m.maxCycles) {
      if (m.requireHumanApproval) {
        escalateToHuman(m, "Reached max cycles (" + m.maxCycles + "). Approve to finalize or reject to stop?", "Max cycles reached");
      } else {
        finishMission(m, "done", { summary: "Reached max cycles (" + m.maxCycles + ") and finalized." });
      }
      return;
    }
    const adapter = getActiveAdapter();
    const agents = memory.state?.agents || [];
    const supAgent = matchAgent(agents, m.supervisorAgentId, "architect|lead|supervisor|planner");
    if (!supAgent) {
      finishMission(m, "failed", { error: "No supervisor agent available" });
      return;
    }
    m.supervisorAgentId = supAgent.id;
    m.supervisorAgentName = supAgent.name;
    m.cycle = (m.cycle || 0) + 1;
    m._needsDecision = false;
    m._lastDecisionAt = Date.now();
    const prompt = buildSupervisorPrompt(m);
    m.pendingNudges = [];
    m.supervisorRun = { status: "running", cycle: m.cycle, startedAt: nowIso(), issueId: null, runId: null };
    save();
    broadcast(m);

    try {
      const created = await adapter.createTask({
        title: ("[Supervisor · Cycle " + m.cycle + "] " + m.title).slice(0, 180),
        description: prompt.slice(0, 8000),
        priority: "high",
        status: "todo",
        assigneeAgentId: supAgent.id,
        wake: true,
        source: "mission_supervisor",
      });
      m.supervisorRun.issueId = created?.id || null;
      m.supervisorRun.runId = created?.runId || null;
      save();
      broadcast(m);
    } catch (e) {
      m.supervisorRun.status = "failed";
      recordDecision(m, { action: "error", summary: "Supervisor dispatch failed: " + String(e.message || e).slice(0, 140) });
      save();
      broadcast(m);
    }
  }

  // ---------- Demo Simulation Loop ----------
  function tickDemoMission(m) {
    const workers = m.workers || [];
    let changed = false;

    // 1. Advance active demo workers
    for (const w of workers) {
      if (w.status !== "running") continue;
      const elapsed = Math.max(0, (Date.now() - (w._simStartedAt || Date.now())) / 1000);
      const dur = Math.max(0.08, w._simDurationSec || 4);
      const pct = Math.min(1, elapsed / dur);
      w.tokens = Math.round((w._simTargetTokens || 14000) * pct);
      w.costUsd = Math.round((w._simTargetCost || 0.4) * pct * 1000) / 1000;

      // Simulate one worker stalling mid-run so Supervisor visibly steers it
      if (w._willStall && pct >= 0.45) {
        w.status = "stuck";
        w._willStall = false;
        w.output = "Waiting on schema clarification for " + w.title + "…";
        m._needsDecision = true;
        changed = true;
        continue;
      }

      if (pct >= 1) {
        w.status = "succeeded";
        w.finishedAt = nowIso();
        w.tokens = w._simTargetTokens || 14000;
        w.costUsd = w._simTargetCost || 0.4;
        w.output = w.role === "reviewer"
          ? "Review complete: diff verified, edge cases covered, build & smoke tests green."
          : "Implemented " + w.title + " for mission goal. All unit checks passing.";
        m._needsDecision = true;
        changed = true;
      }
    }

    if (checkBudget(m)) return;

    // 2. Decide & act in demo mode
    const stuckWorkers = workers.filter((w) => w.status === "stuck");
    const runningWorkers = workers.filter((w) => ACTIVE_WORKER.has(w.status));
    const doneCoders = workers.filter((w) => w.role === "coder" && DONE_WORKER.has(w.status));
    const reviewers = workers.filter((w) => w.role === "reviewer");

    // Cycle 1: initial fan-out of parallel workers
    if (m.cycle === 0) {
      m.cycle = 1;
      const plan = [
        { title: "Backend API & Store", role: "coder", prompt: "Implement backend engine for: " + m.goal, _willStall: true },
        { title: "UI Graph & Controls", role: "coder", prompt: "Build frontend view for: " + m.goal },
        { title: "Integration Tests", role: "qa", prompt: "Verify edge cases and smoke tests for: " + m.goal },
      ];
      const count = Math.min(m.maxWorkers, m.requireHumanApproval && m.maxWorkers >= 4 ? 3 : Math.max(1, Math.min(2, m.maxWorkers)));
      for (const spec of plan.slice(0, count)) spawnWorker(m, spec);
      changed = true;
    } else if (stuckWorkers.length) {
      // Cycle 2: Supervisor catches stuck worker and steers it
      m.cycle = Math.min(m.maxCycles, m.cycle + 1);
      for (const sw of stuckWorkers) {
        steerWorker(m, sw.id, "Use the existing adapter contract and proceed with default schema.", "Detected stalled worker");
      }
      changed = true;
    } else if ((m.pendingNudges || []).length) {
      // Process human nudge immediately
      m.cycle = Math.min(m.maxCycles, m.cycle + 1);
      const nudge = m.pendingNudges.shift();
      recordDecision(m, {
        action: "human_nudge",
        summary: "Applied human guidance: " + String(nudge.message || "").slice(0, 120),
        reason: "Nudge from " + (nudge.via || "ui"),
      });
      changed = true;
    } else if (!runningWorkers.length && doneCoders.length && !reviewers.length && workers.length < m.maxWorkers && m.cycle < m.maxCycles) {
      // Cycle 3: Spawn Reviewer linked to primary coder worker
      m.cycle = Math.min(m.maxCycles, m.cycle + 1);
      const primary = doneCoders[0];
      spawnWorker(m, {
        title: "Reviewer & QA Gate",
        role: "reviewer",
        parentWorkerId: primary.id,
        prompt: "Review outputs of all completed workers against goal: " + m.goal,
        reason: "All implementation workers finished; running verification review.",
      });
      changed = true;
    } else if (!runningWorkers.length && workers.length > 0 && (reviewers.length > 0 || workers.length >= m.maxWorkers || m.cycle >= m.maxCycles)) {
      // Cycle 4: Escalate to human or complete
      m.cycle = Math.min(m.maxCycles, m.cycle + 1);
      if (m.requireHumanApproval && !m._humanApproved) {
        escalateToHuman(
          m,
          "All " + workers.length + " workers & review checks passed ($" + m.costUsd.toFixed(2) + "). Approve to mark mission complete?",
          "Final human approval gate"
        );
        return;
      }
      recordDecision(m, {
        action: "complete",
        summary: "All workers & review verified. Mission complete.",
        reason: "Goal achieved within budget",
      });
      finishMission(m, "done", { summary: "Completed across " + workers.length + " workers in " + m.cycle + " supervisor cycles." });
      return;
    }

    if (changed) {
      recomputeTotals(m);
      save();
      broadcast(m);
    }
  }

  // ---------- Live Observation (Paperclip / Local) ----------
  async function observeLiveMission(m) {
    const adapter = getActiveAdapter();
    const stateRuns = memory.state?.runs || [];
    const localRuns = m.adapterMode === "local" && typeof adapter.peekRuns === "function" ? adapter.peekRuns() : [];
    const allRuns = m.adapterMode === "local" ? localRuns : stateRuns;
    let changed = false;

    const findRun = (item) => {
      if (item.runId) {
        const byId = allRuns.find((r) => r.id === item.runId);
        if (byId) return byId;
      }
      if (item.issueId) {
        const byIssue = allRuns.find((r) => r.issueId === item.issueId);
        if (byIssue) return byIssue;
      }
      return null;
    };

    const readRunOutput = async (runId) => {
      if (!runId) return "";
      try {
        if (m.adapterMode === "local") {
          const rows = await adapter.getRunLog(runId, { sinceSeq: -1 });
          return rows.map((r) => r.message).filter(Boolean).slice(-20).join("\n").slice(-3000);
        }
        const rows = await fetchLogs([runId]);
        return rows.filter((r) => r.stream !== "stderr").map((r) => r.message).filter(Boolean).slice(-20).join("\n").slice(-3000);
      } catch {
        return "";
      }
    };

    // Check workers
    for (const w of m.workers || []) {
      if (!ACTIVE_WORKER.has(w.status) && w.status !== "stuck") continue;
      const r = findRun(w);
      if (!r) continue;
      if (!w.runId) w.runId = r.id;
      const cost = Number(r.costUsd ?? (r.costCents != null ? r.costCents / 100 : w.costUsd) ?? 0);
      const tokens = Number(r.tokens ?? ((r.inputTokens || 0) + (r.outputTokens || 0)) ?? w.tokens ?? 0);
      if (cost !== w.costUsd || tokens !== w.tokens) { w.costUsd = cost; w.tokens = tokens; changed = true; }

      if (r.stuck && w.status !== "stuck") {
        w.status = "stuck";
        m._needsDecision = true;
        changed = true;
      } else if (DONE_WORKER.has(r.status)) {
        w.status = "succeeded";
        w.finishedAt = nowIso();
        w.output = await readRunOutput(r.id);
        m._needsDecision = true;
        changed = true;
      } else if (FAIL_WORKER.has(r.status)) {
        w.status = "failed";
        w.finishedAt = nowIso();
        w.error = String(r.error || r.status || "failed").slice(0, 300);
        w.output = await readRunOutput(r.id);
        m._needsDecision = true;
        changed = true;
      }
    }

    // Check in-flight supervisor turn
    if (m.supervisorRun && ACTIVE_WORKER.has(m.supervisorRun.status)) {
      const sr = findRun(m.supervisorRun);
      if (sr) {
        if (!m.supervisorRun.runId) m.supervisorRun.runId = sr.id;
        const scost = Number(sr.costUsd ?? (sr.costCents != null ? sr.costCents / 100 : 0) ?? 0);
        const stok = Number(sr.tokens ?? ((sr.inputTokens || 0) + (sr.outputTokens || 0)) ?? 0);
        m._supervisorCostUsd = Math.max(m._supervisorCostUsd || 0, scost);
        m._supervisorTokens = Math.max(m._supervisorTokens || 0, stok);
        if (DONE_WORKER.has(sr.status)) {
          m.supervisorRun.status = "succeeded";
          const out = await readRunOutput(sr.id);
          const decision = parseJsonDecision(out);
          if (decision) executeActions(m, decision);
          else recordDecision(m, { action: "observe", summary: out.slice(-180) || "Supervisor cycle finished" });
          changed = true;
        } else if (FAIL_WORKER.has(sr.status)) {
          m.supervisorRun.status = "failed";
          recordDecision(m, { action: "error", summary: "Supervisor turn failed: " + String(sr.error || sr.status) });
          changed = true;
        }
      }
    }

    if (checkBudget(m)) return;

    // Trigger next supervisor decision if idle and needed
    const supBusy = m.supervisorRun && ACTIVE_WORKER.has(m.supervisorRun.status);
    const hasActiveWorkers = (m.workers || []).some((w) => ACTIVE_WORKER.has(w.status));
    const watchdogDue = hasActiveWorkers && (Date.now() - (m._lastDecisionAt || 0) >= LIVE_WATCHDOG_MS);
    if (m.status === "running" && !supBusy && (m.cycle === 0 || m._needsDecision || (m.pendingNudges || []).length || watchdogDue)) {
      await dispatchSupervisorTurn(m);
      return;
    }

    if (changed) {
      recomputeTotals(m);
      save();
      broadcast(m);
    }
  }

  async function tick() {
    const list = load();
    let anyRunning = false;
    for (const m of list) {
      if (m.status !== "running") continue;
      anyRunning = true;
      if (m.adapterMode === "demo") tickDemoMission(m);
      else await observeLiveMission(m);
    }
    if (!anyRunning) stopTimerIfIdle();
  }

  // ---------- Public API ----------
  function list() {
    return load().map(decorate);
  }

  function get(id) {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    return decorate(m);
  }

  function create(payload = {}) {
    const goal = String(payload.goal || "").trim();
    if (!goal) { const e = new Error("goal is required"); e.status = 400; throw e; }
    const title = String(payload.title || goal.split(/\r?\n/)[0] || "Supervisor Mission").trim().slice(0, 100);
    const adapter = getActiveAdapter();
    const adapterMode = payload.adapterMode || adapter?.id || "demo";
    const agents = memory.state?.agents || [];
    const supAgent = matchAgent(agents, payload.supervisorAgentId, "architect|lead|supervisor|planner");

    const m = {
      id: uid("msn"),
      title,
      goal: goal.slice(0, 4000),
      status: "running",
      adapterMode,
      supervisorAgentId: supAgent?.id || payload.supervisorAgentId || null,
      supervisorAgentName: supAgent?.name || "Supervisor",
      workerAgentIds: Array.isArray(payload.workerAgentIds) ? payload.workerAgentIds.filter(Boolean).map(String) : [],
      budgetCapUsd: clamp(payload.budgetCapUsd, 0.1, 10000, 15),
      maxCycles: Math.round(clamp(payload.maxCycles, 1, 30, 8)),
      maxWorkers: Math.round(clamp(payload.maxWorkers, 1, 12, 5)),
      requireHumanApproval: payload.requireHumanApproval !== false,
      cycle: 0,
      costUsd: 0,
      tokens: 0,
      createdAt: nowIso(),
      startedAt: nowIso(),
      finishedAt: null,
      error: null,
      summary: "",
      workers: [],
      decisions: [],
      escalation: null,
      pendingNudges: [],
      supervisorRun: null,
      _needsDecision: true,
      _lastDecisionAt: 0,
      _supervisorCostUsd: 0,
      _supervisorTokens: 0,
      _humanApproved: false,
    };

    const all = load();
    all.unshift(m);
    save();
    broadcast(m);
    ensureTimer();
    // Kick off first cycle immediately on next tick
    setTimeout(() => { tick().catch(() => {}); }, 25);
    return decorate(m);
  }

  function approve(id, note = "", via = "ui") {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    if (m.status !== "waiting_human") { const e = new Error("mission is not waiting for approval"); e.status = 409; throw e; }
    m._humanApproved = true;
    if (m.escalation) {
      m.escalation.resolvedAt = nowIso();
      m.escalation.decision = "approved";
      m.escalation.note = String(note || "").slice(0, 300) || null;
    }
    recordDecision(m, {
      action: "human_approved",
      summary: "Human approved escalation (" + via + ")" + (note ? ": " + String(note).slice(0, 100) : ""),
      reason: "Approved via " + via,
    });
    const hasPendingWork = (m.workers || []).some((w) => ACTIVE_WORKER.has(w.status));
    if (m.adapterMode === "demo" && !hasPendingWork) {
      finishMission(m, "done", { summary: "Human approved. Completed across " + (m.workers || []).length + " workers in " + m.cycle + " cycles." });
      return decorate(m);
    }
    m.status = "running";
    m._needsDecision = true;
    if (note) m.pendingNudges.push({ message: "Human approved with note: " + String(note), via, at: nowIso() });
    save();
    broadcast(m);
    ensureTimer();
    setTimeout(() => refresh?.(true), 60);
    return decorate(m);
  }

  function reject(id, reason = "", via = "ui") {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    if (m.status !== "waiting_human") { const e = new Error("mission is not waiting for approval"); e.status = 409; throw e; }
    if (m.escalation) {
      m.escalation.resolvedAt = nowIso();
      m.escalation.decision = "rejected";
      m.escalation.note = String(reason || "").slice(0, 300) || null;
    }
    recordDecision(m, {
      action: "human_rejected",
      summary: "Human rejected escalation (" + via + ")" + (reason ? ": " + String(reason).slice(0, 100) : ""),
      reason: reason || "Rejected via " + via,
    });
    finishMission(m, "stopped", { error: reason || "Rejected by human (" + via + ")" });
    return decorate(m);
  }

  function nudge(id, message, via = "ui") {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    const text = String(message || "").trim();
    if (!text) { const e = new Error("message is required"); e.status = 400; throw e; }
    if (!ACTIVE_MISSION.has(m.status)) { const e = new Error("mission is not active"); e.status = 409; throw e; }
    m.pendingNudges = m.pendingNudges || [];
    m.pendingNudges.push({ message: text.slice(0, 1000), via, at: nowIso() });
    recordDecision(m, {
      action: "nudge",
      summary: "Human nudge (" + via + "): " + text.slice(0, 140),
      reason: "Queued for supervisor next cycle",
    });
    m._needsDecision = true;
    save();
    broadcast(m);
    if (m.status === "running") ensureTimer();
    return decorate(m);
  }

  function stop(id, via = "ui") {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    if (!ACTIVE_MISSION.has(m.status)) return decorate(m);
    recordDecision(m, {
      action: "stop",
      summary: "Mission stopped (" + via + ")",
      reason: "Manual stop requested",
    });
    finishMission(m, "stopped", { error: "Stopped by user (" + via + ")" });
    return decorate(m);
  }

  function pendingEscalations() {
    return load()
      .filter((m) => m.status === "waiting_human")
      .map((m) => ({
        missionId: m.id,
        title: m.title,
        goal: m.goal,
        supervisorAgentName: m.supervisorAgentName || "Supervisor",
        cycle: m.cycle,
        maxCycles: m.maxCycles,
        costUsd: m.costUsd,
        budgetCapUsd: m.budgetCapUsd,
        question: m.escalation?.question || "Waiting for human approval",
        reason: m.escalation?.reason || "",
        since: m.escalation?.requestedAt || m.startedAt,
      }));
  }

  function boot() {
    if (load().some((m) => m.status === "running")) ensureTimer();
  }

  return {
    boot,
    list,
    get,
    create,
    approve,
    reject,
    nudge,
    stop,
    pendingEscalations,
    tick,
  };
}

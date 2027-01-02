// Local CLI adapter: agents defined in DATA_DIR/local-agents.json run grok, claude,
// codex, or a custom argv in an isolated git worktree. Runs, issues, and approvals
// persist in DATA_DIR/local-state.json. Log bytes go to DATA_DIR/local-logs/<runId>.log.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { buildAnalytics, buildAttention } from "../store/analytics.js";
import { annotateStuck, ACTIVE } from "../store/stuck.js";
import { attachBudgets } from "../store/budgets.js";
import { deriveHandoffs } from "../store/handoffs.js";
import { capDescription } from "../store/prompt-cap.js";
import { buildAgentEnv } from "../store/agent-env.js";
import { dataDir, readJson, writeJson } from "../store/data-dir.js";
import { DAILY_BUDGET_USD, DASHBOARD_PASSWORD, SWARM_LOCAL_ENABLED } from "../config.js";
import { commandExecAllowed } from "../security/control-plane.js";
import { askRunDiff, bindRun, isNodeOnline, releaseRun, reserveRun, selectTarget, sendToNode } from "../store/workers.js";
import { capTail, detectPrUrl, diffStatOf, TAIL_LINES } from "../store/run-preview.js";
import { resolveTask } from "../store/tasks.js";
import { createAdapter } from "./base.js";

const REMOTE_SKIP = new Set(["issue", "issueId", "prompt", "source", "reuse", "model", "modelTier", "targetNode"]);

// In-process CLI runner. start() is the existing spawn path, unchanged.
export class LocalRunner {
  constructor(deps) {
    this.spawnRun = deps.spawnRun;
  }

  start(run, agent, cwd) {
    return this.spawnRun(run, agent, cwd);
  }
}

// Dispatches one run to a connected worker and folds the stream back into the
// local run record through the same emit / noteUsage / settle functions.
export class RemoteNodeRunner {
  constructor(deps) {
    this.deps = deps;
    this.run = deps.run;
    this.unbind = null;
  }

  start(message) {
    const { bindRun: bind, sendToNode: send, emit, noteUsage, settle } = this.deps;
    this.unbind = bind(this.run.id, {
      nodeId: this.deps.nodeId,
      onStarted: (msg) => {
        if (msg?.worktreePath) this.run.worktreePath = String(msg.worktreePath).slice(0, 500);
        if (msg?.branch) this.run.branch = String(msg.branch).slice(0, 200);
        if (msg?.cwd) this.run.cwd = String(msg.cwd).slice(0, 500);
        this.deps.flush?.();
      },
      onLog: (msg) => emit(this.run, msg?.stream === "stderr" ? "stderr" : "stdout", msg?.line, { skipUsage: Boolean(msg?.hasUsage) }),
      onUsage: (msg) => noteUsage(this.run, msg?.usage),
      onDone: (msg) => this.finish(msg),
      onDisconnect: (error) => {
        if (this.run._settled) return;
        if (this.run._cancel || this.run.status === "cancelled") {
          settle(this.run, "cancelled", this.run.error || "cancelled", null);
          return;
        }
        settle(this.run, "failed", error || "worker disconnected", null);
      },
    });
    const ok = send(this.deps.nodeId, message);
    if (!ok) {
      try { this.unbind?.(); } catch { /* already dropped */ }
      const err = new Error("node_offline");
      err.status = 409;
      settle(this.run, "failed", "node_offline", null);
      throw err;
    }
  }

  finish(msg) {
    if (this.run._settled) return;
    if (msg?.branch) this.run.branch = String(msg.branch).slice(0, 200);
    if (msg?.worktreePath) this.run.worktreePath = String(msg.worktreePath).slice(0, 500);
    if (msg?.diffSummary && typeof msg.diffSummary === "object") {
      this.run.diffSummary = msg.diffSummary;
      this.run._diffFromWorker = true;
      if (!this.run.branch && msg.diffSummary.branch) this.run.branch = String(msg.diffSummary.branch).slice(0, 200);
      if (!this.run.worktreePath && msg.diffSummary.worktreePath) this.run.worktreePath = String(msg.diffSummary.worktreePath).slice(0, 500);
    }
    if (typeof msg?.prUrl === "string") {
      const found = detectPrUrl(msg.prUrl);
      if (found) this.run.prUrl = found;
    }
    const numeric = msg?.exitCode == null || msg.exitCode === "" ? null : Number(msg.exitCode);
    const exitCode = Number.isFinite(numeric) ? numeric : null;
    const error = msg?.error ? String(msg.error).slice(0, 500) : null;
    if (this.run._cancel || this.run.status === "cancelled") {
      this.deps.settle(this.run, "cancelled", this.run.error || error || "cancelled", exitCode);
      return;
    }
    if (error) this.deps.settle(this.run, "failed", error, exitCode);
    else if (exitCode === 0) this.deps.settle(this.run, "succeeded", null, exitCode);
    else this.deps.settle(this.run, "failed", exitCode == null ? "remote run failed" : "exit " + exitCode, exitCode);
  }

  cancel() {
    return this.deps.sendToNode(this.deps.nodeId, { type: "run.cancel", runId: this.run.id });
  }
}

const AGENTS_FILE = "local-agents.json";
const STATE_FILE = "local-state.json";
const CLIS = ["grok", "claude", "codex"];
const CLI_SET = new Set([...CLIS, "custom"]);
const PRIOS = ["low", "medium", "high", "critical", "urgent"];
const STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked", "done", "cancelled"];
const LOG_RING = 800;
const SAVE_MS = 250;
const KILL_MS = 5000;
const MAX_ISSUES = 500;
const MAX_FINISHED_ISSUES = 400;

// Same rule as runs: once the list passes the cap, keep every open issue and
// only the newest finished ones. state.issues is newest-first.
function capIssueList(issues) {
  if (!Array.isArray(issues) || issues.length <= MAX_ISSUES) return issues;
  const keep = [];
  let finished = 0;
  for (const issue of issues) {
    const open = issue && !["done", "cancelled"].includes(issue.status);
    if (open) keep.push(issue);
    else if (finished < MAX_FINISHED_ISSUES) {
      keep.push(issue);
      finished += 1;
    }
  }
  return keep;
}

const nowIso = () => new Date().toISOString();

function fail(status, message) {
  const e = new Error(message);
  e.status = status;
  throw e;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function slug(value) {
  const out = String(value || "agent").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  return out || "agent";
}

function nid(prefix) {
  return prefix + crypto.randomBytes(6).toString("hex");
}

function safeRef(value) {
  const s = String(value || "").trim();
  if (!s) return null;
  if (s.startsWith("-") || s.includes("..") || !/^[A-Za-z0-9._/-]{1,120}$/.test(s)) fail(400, "bad base branch");
  return s;
}

function parseBudget(value, name) {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1000000) fail(400, "bad " + name);
  return Math.round(n * 100) / 100;
}

function tokenize(input) {
  const s = String(input || "").trim();
  const out = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) { quote = null; continue; }
      if (c === "\\" && i + 1 < s.length) { cur += s[++i]; continue; }
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (/\s/.test(c)) {
      if (cur) { out.push(cur); cur = ""; }
      continue;
    }
    cur += c;
  }
  if (quote) fail(400, "unclosed quote in custom command");
  if (cur) out.push(cur);
  return out;
}

function execFileAsync(file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 4000, maxBuffer: 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        const e = new Error(String(stderr || err.message || file + " failed").trim().slice(0, 400));
        e.stderr = String(stderr || "");
        e.code = err.code;
        reject(e);
        return;
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function git(cwd, args) {
  return execFileAsync("git", args, {
    cwd,
    timeout: 20000,
    maxBuffer: 4 * 1024 * 1024,
    env: buildAgentEnv({ baseEnv: process.env }),
  });
}

function emptyState() {
  return {
    version: 1,
    issues: [],
    runs: [],
    approvals: [],
    activity: [],
    comments: {},
    seq: { issue: 0, approval: 0, activity: 0, comment: 0 },
  };
}

export function createLocalCliAdapter({ memory, projects } = {}) {
  const mem = memory || { sendAll() {}, logCursors: new Map() };
  let projectsRef = projects || null;
  function setProjects(ref) { projectsRef = ref || null; }
  function projectAllowedNodes(projectId) {
    if (!projectId || !projectsRef?.get) return null;
    try {
      const allowed = projectsRef.get(projectId)?.rules?.allowedNodes;
      return Array.isArray(allowed) && allowed.length ? allowed : null;
    } catch { return null; }
  }

  function resolveProjectEnv(projectId, explicitEnv) {
    let fromProject = null;
    if (projectId && projectsRef?.get) {
      try { fromProject = projectsRef.get(projectId)?.agentEnv || null; } catch { fromProject = null; }
    }
    if (explicitEnv && typeof explicitEnv === "object") {
      return { ...(fromProject || {}), ...explicitEnv };
    }
    return fromProject;
  }
  let agents = [];
  let state = emptyState();
  let saveTimer = null;
  const children = new Map();
  const remoteRuns = new Map();
  const buffers = new Map();
  const fileQueues = new Map();
  let detected = null;
  let detectedAt = 0;

  function logsDir() {
    const dir = path.join(dataDir(), "local-logs");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function logPath(runId) {
    const safe = String(runId || "").replace(/[^a-z0-9_-]/gi, "");
    if (!safe) fail(400, "bad run id");
    return path.join(logsDir(), safe + ".log");
  }

  function persistableRun(run) {
    const out = {};
    for (const [key, value] of Object.entries(run)) {
      if (!key.startsWith("_")) out[key] = value;
    }
    if (typeof out.result === "string" && out.result.length > 24000) {
      out.result = out.result.slice(0, 64000);
    }
    return out;
  }

  function snapshotState() {
    return {
      version: 1,
      issues: state.issues,
      runs: state.runs.map(persistableRun),
      approvals: state.approvals,
      activity: state.activity,
      comments: state.comments,
      seq: state.seq,
    };
  }

  function flush() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    try { writeJson(STATE_FILE, snapshotState()); }
    catch (e) { console.warn("local state: " + (e.message || e)); }
  }

  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; flush(); }, SAVE_MS);
    saveTimer.unref?.();
  }

  function saveAgents() {
    writeJson(AGENTS_FILE, { version: 1, agents });
  }

  function loadAgents() {
    const raw = readJson(AGENTS_FILE, null);
    if (Array.isArray(raw)) agents = raw;
    else if (raw && Array.isArray(raw.agents)) agents = raw.agents;
    else agents = [];
  }

  function loadState() {
    const raw = readJson(STATE_FILE, null);
    state = raw && typeof raw === "object" ? { ...emptyState(), ...raw } : emptyState();
    state.issues = capIssueList(Array.isArray(state.issues) ? state.issues : []);
    state.runs = Array.isArray(state.runs) ? state.runs : [];
    state.approvals = Array.isArray(state.approvals) ? state.approvals : [];
    state.activity = Array.isArray(state.activity) ? state.activity : [];
    state.comments = state.comments && typeof state.comments === "object" ? state.comments : {};
    state.seq = { issue: 0, approval: 0, activity: 0, comment: 0, ...(state.seq || {}) };
    let changed = false;
    const loadedIssues = Array.isArray(raw?.issues) ? raw.issues.length : 0;
    if (state.issues.length !== loadedIssues) changed = true;
    const interruptedEvent = (run, createdAt = nowIso()) => {
      const issue = run.issueId ? state.issues.find((i) => i && i.id === run.issueId) : null;
      return {
        id: "act-interrupted-" + run.id,
        actorType: "system",
        actorId: "local",
        action: "run.interrupted",
        entityType: "heartbeat_run",
        entityId: run.id,
        agentId: run.agentId || null,
        runId: run.id,
        details: {
          reason: "interrupted by server restart",
          issueId: run.issueId || null,
          issue: run.issueIdentifier || issue?.identifier || null,
          title: run.issueTitle || issue?.title || null,
          projectId: run.projectId || issue?.projectId || null,
        },
        createdAt,
      };
    };

    // Older versions wrote one unlinked event for all runs interrupted by a restart.
    const migrated = [];
    for (const event of state.activity) {
      if (event?.id === "act-boot" && event.action === "run.interrupted" && !event.runId) {
        const at = new Date(event.createdAt || 0).getTime();
        const matches = state.runs.filter((run) => {
          if (!run || run.error !== "interrupted by server restart" || !run.finishedAt) return false;
          const delta = at - new Date(run.finishedAt).getTime();
          return delta >= 0 && delta <= 2000;
        });
        if (matches.length) {
          migrated.push(...matches.map((run) => interruptedEvent(run, event.createdAt)));
          changed = true;
          continue;
        }
      }
      migrated.push(event);
    }
    state.activity = migrated;

    const interrupted = [];
    for (const run of state.runs) {
      if (!run || !ACTIVE.has(run.status)) continue;
      run.status = "failed";
      run.error = "interrupted by server restart";
      run.finishedAt = run.finishedAt || nowIso();
      run.liveness = "finished";
      run.exitCode = run.exitCode == null ? null : run.exitCode;
      if (run.startedAt) run.elapsedMs = Math.max(0, new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime());
      changed = true;
      interrupted.push(interruptedEvent(run));
    }
    if (interrupted.length) state.activity.unshift(...interrupted);
    if (changed) {
      if (state.activity.length > 120) state.activity.length = 120;
      flush();
    }
  }

  function mustAgent(id) {
    const agent = agents.find((a) => a.id === id);
    if (!agent) fail(404, "agent not found");
    return agent;
  }

  function mustIssue(id) {
    const issue = state.issues.find((i) => i.id === id);
    if (!issue) fail(404, "issue not found");
    return issue;
  }

  function mustRun(id) {
    const run = state.runs.find((r) => r.id === id);
    if (!run) fail(404, "run not found");
    return run;
  }

  function newestRun(agentId) {
    return state.runs.filter((r) => r.agentId === agentId)
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))[0] || null;
  }

  function pushActivity(row) {
    state.seq.activity = (state.seq.activity || 0) + 1;
    state.activity.unshift({
      id: "act-" + String(state.seq.activity).padStart(4, "0"),
      actorType: row.actorType || "user",
      actorId: row.actorId || "board",
      action: row.action,
      entityType: row.entityType || null,
      entityId: row.entityId || null,
      agentId: row.agentId || null,
      runId: row.runId || null,
      details: row.details == null ? null : row.details,
      createdAt: nowIso(),
    });
    if (state.activity.length > 120) state.activity.length = 120;
  }

  function addComment(issueId, body, author) {
    const list = state.comments[issueId] || (state.comments[issueId] = []);
    state.seq.comment = (state.seq.comment || 0) + 1;
    const row = {
      id: "c-" + state.seq.comment,
      body: String(body || "").slice(0, 8000),
      author: author || "Board",
      authorType: author && author !== "Board" ? "agent" : "user",
      createdAt: nowIso(),
    };
    list.push(row);
    const issue = state.issues.find((i) => i.id === issueId);
    if (issue) issue.updatedAt = row.createdAt;
    return row;
  }

  function cleanAgent(input, prev) {
    const name = String(input?.name != null ? input.name : (prev?.name || "")).trim().slice(0, 80);
    if (!name) fail(400, "name is required");
    const cli = String(input?.cli != null ? input.cli : (prev?.cli || "")).trim();
    if (!CLI_SET.has(cli)) fail(400, "cli must be grok, claude, codex, or custom");
    const customCommand = String(input?.customCommand != null ? input.customCommand : (prev?.customCommand || "")).slice(0, 1000);
    if (cli === "custom") {
      if (!commandExecAllowed()) fail(403, "command execution is disabled");
      if (!customCommand.trim()) fail(400, "custom command is required");
      tokenize(customCommand);
    }
    const repoPath = String(input?.repoPath != null ? input.repoPath : (prev?.repoPath || "")).trim().slice(0, 500);
    if (!repoPath) fail(400, "repoPath is required");
    const role = String(input?.role != null ? input.role : (prev?.role || "")).trim().slice(0, 60);
    const model = String(input?.model != null ? input.model : (prev?.model || "")).trim().slice(0, 80);
    const systemPrompt = String(input?.systemPrompt != null ? input.systemPrompt : (prev?.systemPrompt || "")).slice(0, 8000);
    const baseBranch = input?.baseBranch != null || !prev ? safeRef(input?.baseBranch) : (prev.baseBranch || null);
    const enabled = input?.enabled != null ? Boolean(input.enabled) : (prev ? prev.enabled !== false : true);
    return {
      name, role, cli, customCommand, repoPath, baseBranch, model, systemPrompt, enabled,
      dailyBudgetUsd: input?.dailyBudgetUsd !== undefined || !prev ? parseBudget(input?.dailyBudgetUsd, "dailyBudgetUsd") : (prev.dailyBudgetUsd ?? null),
      monthlyBudgetUsd: input?.monthlyBudgetUsd !== undefined || !prev ? parseBudget(input?.monthlyBudgetUsd, "monthlyBudgetUsd") : (prev.monthlyBudgetUsd ?? null),
    };
  }

  function publicAgentRecord(agent) {
    return clone(agent);
  }

  function candidateBins(name) {
    const home = process.env.HOME || os.homedir();
    const list = [
      path.join(dataDir(), "bin", name),
      process.env.GROK_HOME ? path.join(process.env.GROK_HOME, "bin", name) : null,
      path.join(home, ".local", "bin", name),
      path.join(home, ".local", "share", "mise", "shims", name),
      path.join(home, ".grok", "bin", name),
      path.join(home, ".claude", "local", name),
      path.join(home, ".claude", "bin", name),
      path.join(home, ".codex", "bin", name),
    ];
    return list.filter(Boolean);
  }

  async function detectOne(name) {
    let binPath = null;
    try {
      const found = await execFileAsync("which", [name], { timeout: 2000 });
      binPath = found.stdout.split("\n").map((s) => s.trim()).find(Boolean) || null;
    } catch { binPath = null; }
    if (!binPath) {
      for (const candidate of candidateBins(name)) {
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
          binPath = candidate;
          break;
        } catch { /* next */ }
      }
    }
    if (!binPath) return { id: name, available: false, path: null, version: null, outputFormat: null };
    let version = null;
    try {
      const v = await execFileAsync(binPath, ["--version"], { timeout: 2500 });
      version = (v.stdout || v.stderr).trim().split("\n")[0].slice(0, 160) || null;
    } catch { version = null; }
    let outputFormat = null;
    if (name === "grok") {
      outputFormat = "stream-json";
      try {
        const help = await execFileAsync(binPath, ["--help"], { timeout: 2500, maxBuffer: 512 * 1024 });
        const text = help.stdout + "\n" + help.stderr;
        if (!/stream-json/.test(text) && /plain/.test(text)) outputFormat = "plain";
      } catch { /* keep stream-json */ }
    }
    return { id: name, available: true, path: binPath, version, outputFormat };
  }

  async function detectClis(force = false) {
    if (!force && detected && Date.now() - detectedAt < 30000) return detected;
    const out = {};
    for (const name of CLIS) out[name] = await detectOne(name);
    detected = out;
    detectedAt = Date.now();
    return out;
  }

  function binFor(agent, clis) {
    if (agent.cli === "custom") return null;
    return clis?.[agent.cli]?.path || agent.cli;
  }

  function buildInvocation(agent, prompt, cwd, clis, modelOverride = null) {
    const model = String(modelOverride || agent.model || "").trim();
    if (model.startsWith("-")) fail(400, "bad model");
    if (agent.cli === "grok") {
      const format = clis?.grok?.outputFormat || "stream-json";
      const args = ["-p", prompt, "--always-approve", "--output-format", format];
      if (model) args.push("-m", model);
      return { bin: binFor(agent, clis), args };
    }
    if (agent.cli === "claude") {
      const args = ["-p", prompt, "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions"];
      if (model) args.push("--model", model);
      return { bin: binFor(agent, clis), args };
    }
    if (agent.cli === "codex") {
      const args = ["exec"];
      if (model) args.push("-m", model);
      args.push(prompt);
      return { bin: binFor(agent, clis), args };
    }
    if (!commandExecAllowed()) fail(403, "command execution is disabled");
    const raw = String(agent.customCommand || "");
    const hasPrompt = raw.includes("{{prompt}}");
    const tokens = tokenize(raw).map((token) => token
      .replaceAll("{{prompt}}", prompt)
      .replaceAll("{{cwd}}", cwd)
      .replaceAll("{{model}}", model));
    if (!tokens.length) fail(400, "custom command is empty");
    if (!hasPrompt) tokens.push(prompt);
    const bin = tokens[0];
    if (!bin || bin.startsWith("-")) fail(400, "custom command must start with a program");
    return { bin, args: tokens.slice(1) };
  }

  function buildPrompt(agent, issue, explicit) {
    const parts = [];
    if (agent.systemPrompt && String(agent.systemPrompt).trim()) parts.push(String(agent.systemPrompt).trim());
    if (issue) parts.push("Task " + (issue.identifier || issue.id) + ": " + (issue.title || ""));
    if (explicit && String(explicit).trim()) parts.push(String(explicit).trim());
    else if (issue?.description) parts.push(String(issue.description));
    const text = parts.filter(Boolean).join("\n\n").trim();
    return (text || "Inspect the repository and continue the assigned work.").slice(0, 100000);
  }

  function readLogFile(runId) {
    try {
      const text = fs.readFileSync(logPath(runId), "utf8");
      const lines = text.split("\n").filter(Boolean).slice(-LOG_RING);
      const rows = [];
      for (const line of lines) {
        try { rows.push(JSON.parse(line)); } catch { /* skip a torn line */ }
      }
      return rows;
    } catch {
      return [];
    }
  }

  function bufferFor(runId) {
    if (buffers.has(runId)) return buffers.get(runId);
    const rows = readLogFile(runId);
    buffers.set(runId, rows);
    return rows;
  }

  function ensureTails(run) {
    if (!run || run._tailsReady) return;
    run._tailsReady = true;
    const out = [];
    const err = [];
    for (const row of bufferFor(run.id)) {
      const text = String(row?.message ?? "");
      if (row?.stream === "stderr" || row?.type === "stderr") err.push(text);
      else out.push(text);
    }
    run._stdoutLines = out.slice(-TAIL_LINES);
    run._stderrLines = err.slice(-TAIL_LINES);
    run._stdoutTail = capTail(run._stdoutLines);
    run._stderrTail = capTail(run._stderrLines);
  }

  function appendTail(run, stream, message) {
    ensureTails(run);
    const lines = stream === "stderr" ? run._stderrLines : run._stdoutLines;
    lines.push(String(message ?? ""));
    if (lines.length > TAIL_LINES) lines.splice(0, lines.length - TAIL_LINES);
    if (stream === "stderr") run._stderrTail = capTail(lines);
    else run._stdoutTail = capTail(lines);
  }

  function ghPrUrl(cwd) {
    return new Promise((resolve) => {
      if (!cwd) return resolve(null);
      execFile("gh", ["pr", "view", "--json", "url,state"], {
        cwd,
        timeout: 2000,
        maxBuffer: 64 * 1024,
        env: buildAgentEnv({ baseEnv: process.env }),
      }, (err, stdout) => {
        if (err) return resolve(null);
        try {
          const info = JSON.parse(String(stdout || ""));
          if (String(info?.state || "").toUpperCase() !== "OPEN") return resolve(null);
          return resolve(detectPrUrl(info?.url));
        } catch {
          return resolve(null);
        }
      });
    });
  }

  // Records the routing rejection and throws 409. Active runs already on the
  // node are left alone; only this new run is refused.
  function rejectTarget(run, decision) {
    if (!decision?.error) return;
    const code = decision.error === "worker_draining" ? "worker_draining" : "node_offline";
    settle(run, "failed", code, null);
    fail(409, code);
  }

  function appendLogFile(runId, row) {
    const file = logPath(runId);
    const line = JSON.stringify(row) + "\n";
    const prev = fileQueues.get(runId) || Promise.resolve();
    const next = prev.then(() => fs.promises.appendFile(file, line)).catch(() => {});
    fileQueues.set(runId, next);
  }

  function noteUsage(run, obj) {
    if (!obj || typeof obj !== "object") return;
    const usage = obj.usage || obj.message?.usage || obj.delta?.usage || obj.stats?.usage || obj.result?.usage;
    if (usage && typeof usage === "object") {
      const rawInput = Number(usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens ?? usage.promptTokens ?? 0);
      const output = Number(usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens ?? usage.completionTokens ?? 0);
      const cacheRead = Number(
        usage.cache_read_input_tokens ?? usage.cacheReadTokens ?? usage.cacheReadInputTokens
        ?? usage.cached_input_tokens ?? usage.cachedInputTokens
        ?? usage.prompt_tokens_details?.cached_tokens ?? 0
      );
      const cacheWrite = Number(usage.cache_creation_input_tokens ?? usage.cacheWriteTokens ?? 0);
      const cached = (Number.isFinite(cacheRead) ? cacheRead : 0) + (Number.isFinite(cacheWrite) ? cacheWrite : 0);
      const input = Number.isFinite(rawInput) ? rawInput : 0;
      const out = Number.isFinite(output) ? output : 0;

      // Capture incremental per-turn usage so stopped/killed runs still preserve partial usage,
      // while final cumulative "result" events take Math.max without double-counting.
      const isCumulative = obj.type === "result" || obj.type === "session_summary" || obj.type === "done";
      if (!isCumulative && (obj.message?.id || obj.turn_id || obj.step_id || obj.type === "assistant" || obj.type === "message_delta" || obj.type === "turn.completed")) {
        if (!run._turnUsage) run._turnUsage = new Map();
        const key = String(obj.message?.id || obj.turn_id || obj.step_id || ("seq_" + (run._turnUsage.size + 1)));
        const prev = run._turnUsage.get(key) || { input: 0, output: 0, cached: 0 };
        run._turnUsage.set(key, {
          input: Math.max(prev.input, input),
          output: Math.max(prev.output, out),
          cached: Math.max(prev.cached, cached),
        });
        let sumIn = 0; let sumOut = 0; let sumCached = 0;
        for (const t of run._turnUsage.values()) {
          sumIn += t.input; sumOut += t.output; sumCached += t.cached;
        }
        if (sumIn > (run.inputTokens || 0)) run.inputTokens = sumIn;
        if (sumOut > (run.outputTokens || 0)) run.outputTokens = sumOut;
        if (sumCached > (run.cachedInputTokens || 0)) run.cachedInputTokens = sumCached;
      } else {
        if (input > (run.inputTokens || 0)) run.inputTokens = input;
        if (out > (run.outputTokens || 0)) run.outputTokens = out;
        if (cached > (run.cachedInputTokens || 0)) run.cachedInputTokens = cached;
      }
    }
    const usd = obj.total_cost_usd ?? obj.totalCostUsd ?? usage?.total_cost_usd ?? usage?.cost_usd ?? usage?.costUsd;
    if (usd != null && Number.isFinite(Number(usd))) {
      run.costCents = Math.max(run.costCents || 0, Math.round(Number(usd) * 100));
    }
  }

  function extractEventText(obj) {
    if (!obj || typeof obj !== "object") return "";
    if (obj.type === "result" && typeof obj.result === "string" && obj.result.trim()) {
      return obj.result.trim();
    }
    if (obj.type === "result" && typeof obj.text === "string" && obj.text.trim()) {
      return obj.text.trim();
    }
    if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
      const texts = obj.message.content
        .filter((c) => c && c.type === "text" && typeof c.text === "string" && c.text.trim())
        .map((c) => c.text.trim());
      if (texts.length) return texts.join("\n");
    }
    return "";
  }

  function emit(run, stream, message, opts = {}) {
    const text = String(message ?? "").replace(/\r$/, "");
    if (!text.trim()) return;
    run._seq = (run._seq || 0) + 1;
    const row = {
      runId: run.id,
      agentId: run.agentId,
      seq: run._seq,
      type: stream === "stderr" ? "stderr" : "stdout",
      stream,
      level: stream === "stderr" ? "error" : "info",
      message: text.length > 8000 ? text.slice(0, 8000) : text,
      at: nowIso(),
    };
    const trimmed = text.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === "object") {
          if (typeof obj.type === "string" && obj.type) row.type = obj.type.slice(0, 80);
          const extracted = extractEventText(obj);
          if (extracted) {
            row.message = extracted.slice(0, 8000);
            if (obj.type === "result") {
              run.result = extracted.slice(0, 100000);
            } else if (obj.type === "assistant") {
              run._assistantText = ((run._assistantText ? run._assistantText + "\n" : "") + extracted).slice(-100000);
            }
          } else if (typeof obj.message === "string" && obj.message) {
            row.message = obj.message.slice(0, 8000);
          }
          const encoded = JSON.stringify(obj);
          if (encoded.length <= 8000) row.payload = obj;
          if (!opts.skipUsage) noteUsage(run, obj);
        }
      } catch { /* raw text is enough */ }
    }
    appendTail(run, stream, row.message);
    const list = bufferFor(run.id);
    list.push(row);
    if (list.length > LOG_RING) list.splice(0, list.length - LOG_RING);
    appendLogFile(run.id, row);
    run.lastOutputAt = row.at;
    if (mem.logCursors) mem.logCursors.set(run.id, Math.max(mem.logCursors.get(run.id) ?? -1, row.seq));
    try { mem.sendAll?.({ type: "logs", logs: [row] }); } catch { /* fan-out is best-effort */ }
    scheduleSave();
  }

  // Strict line-buffered splitter so JSONL events (e.g. grok/claude stream-json)
  // are never torn across arbitrary chunk boundaries or short flush timers.
  function makeSplitter(run, stream) {
    const MAX_LINE_BYTES = 256 * 1024;
    let carry = "";
    const flushCarry = () => {
      if (!carry) return;
      const text = carry;
      carry = "";
      emit(run, stream, text);
    };
    return {
      push(chunk) {
        carry += chunk;
        let idx;
        while ((idx = carry.indexOf("\n")) !== -1) {
          const line = carry.slice(0, idx);
          carry = carry.slice(idx + 1);
          emit(run, stream, line);
        }
        if (carry.length >= MAX_LINE_BYTES) flushCarry();
      },
      end: flushCarry,
    };
  }

  function statusPaths(text) {
    const out = [];
    for (const line of String(text || "").split("\n")) {
      if (!line.trim()) continue;
      let file = line.length > 3 ? line.slice(3).trim() : line.trim();
      const arrow = file.lastIndexOf(" -> ");
      if (arrow >= 0) file = file.slice(arrow + 4).trim();
      if (file) out.push(file);
    }
    return out;
  }

  // Diff against the point where the worker branch left its base, so committed
  // work is counted too (git diff HEAD only sees uncommitted edits). Untracked
  // files are added from git status.
  async function diffBaseRef(cwd) {
    for (const ref of ["origin/HEAD", "origin/main", "origin/master", "main", "master"]) {
      try {
        const mb = await git(cwd, ["merge-base", "HEAD", ref]);
        const sha = String(mb.stdout || "").trim();
        if (sha) return sha;
      } catch { /* try the next candidate */ }
    }
    return "HEAD";
  }

  async function captureDiff(run) {
    if (run._diffFromWorker && run.diffSummary && typeof run.diffSummary === "object") return run.diffSummary;
    const summary = {
      branch: run.branch || null,
      worktreePath: run.worktreePath || null,
      changedFiles: [],
      diffStat: "",
      insertions: 0,
      deletions: 0,
      note: run.note || null,
    };
    if (run.worktreePath && fs.existsSync(run.worktreePath)) {
      try {
        const base = await diffBaseRef(run.worktreePath);
        const [status, stat, numstat, names] = await Promise.all([
          git(run.worktreePath, ["status", "--short", "--untracked-files=all"]),
          git(run.worktreePath, ["diff", "--stat", base]),
          git(run.worktreePath, ["diff", "--numstat", base]),
          git(run.worktreePath, ["diff", "--name-only", base]),
        ]);
        const files = [];
        const seen = new Set();
        const add = (f) => { const k = String(f || "").trim(); if (k && !seen.has(k)) { seen.add(k); files.push(k); } };
        for (const f of String(names.stdout || "").split("\n")) add(f);
        const untracked = [];
        for (const line of String(status.stdout || "").split("\n")) {
          if (!line.trim()) continue;
          if (line.startsWith("??")) {
            const f = line.slice(3).trim();
            if (f && !seen.has(f)) untracked.push(f);
            add(f);
          } else {
            for (const f of statusPaths(line)) add(f);
          }
        }
        summary.changedFiles = files;
        const statLines = [stat.stdout.trim()];
        for (const f of untracked) {
          let added = 0;
          try {
            const full = path.join(run.worktreePath, f);
            const st = fs.statSync(full);
            if (st.isFile() && st.size < 2 * 1024 * 1024) {
              const text = fs.readFileSync(full, "utf8");
              added = text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0;
            }
          } catch { /* binary or unreadable */ }
          summary.insertions += added;
          statLines.push(" " + f + " | " + added + " + (untracked)");
        }
        summary.diffStat = statLines.filter(Boolean).join("\n");
        for (const line of numstat.stdout.split("\n")) {
          if (!line.trim()) continue;
          const [added, deleted] = line.split("\t");
          if (added === "-" || deleted === "-") continue;
          summary.insertions += Number(added) || 0;
          summary.deletions += Number(deleted) || 0;
        }
        summary.base = base === "HEAD" ? "HEAD" : base.slice(0, 12);
        summary.capturedAt = new Date().toISOString();
      } catch (e) {
        summary.note = [summary.note, "diff failed: " + String(e.message || e).slice(0, 180)].filter(Boolean).join(" · ");
      }
    } else if (run.worktreePath) {
      // Worktree was removed after the run: keep the last captured diff.
      if (run.diffSummary && typeof run.diffSummary === "object") return run.diffSummary;
      summary.note = [summary.note, "worktree removed; diff was not captured"].filter(Boolean).join(" · ");
    } else if (run.diffSummary && typeof run.diffSummary === "object") {
      return run.diffSummary;
    }
    run.diffSummary = summary;
    return summary;
  }

  async function isGitRepo(repoPath) {
    try {
      const found = await git(repoPath, ["rev-parse", "--is-inside-work-tree"]);
      return found.stdout.trim() === "true";
    } catch {
      return false;
    }
  }

  async function refExists(repoPath, ref) {
  try {
    const sha = String((await git(repoPath, ["rev-parse", "--verify", "--quiet", ref + "^{commit}"])).stdout || "").trim();
    return Boolean(sha);
  } catch {
    return false;
  }
}

// Pick the commit a new worktree starts from. Fetch the base branch first and prefer the
// fresh origin/<base> so workers never analyze a stale local checkout (the hub clone's local
// main can lag behind origin). Only remote-tracking refs are updated: no checkout, reset or
// branch move touches the user's working tree. Offline or no remote: fall back to the local ref.
async function resolveFreshBase(repoPath, base) {
  const isSha = /^[0-9a-f]{7,40}$/i.test(base);
  let branch = base;
  if (base === "HEAD") {
    branch = "";
    try {
      const sym = String((await git(repoPath, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])).stdout || "").trim();
      branch = sym.replace(/^refs\/remotes\/origin\//, "");
    } catch { /* origin/HEAD not set */ }
    if (!branch) {
      try { branch = String((await git(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout || "").trim(); } catch { branch = ""; }
      if (branch === "HEAD") branch = "";
    }
    if (!branch) {
      for (const c of ["main", "master"]) {
        if (await refExists(repoPath, "origin/" + c) || await refExists(repoPath, c)) { branch = c; break; }
      }
    }
  }
  const remoteBranch = branch.startsWith("origin/") ? branch.slice("origin/".length) : branch;
  const fetchable = remoteBranch && !isSha && /^[A-Za-z0-9._\/-]+$/.test(remoteBranch);
  let fetched = false;
  try {
    if (fetchable) await git(repoPath, ["fetch", "--quiet", "origin", "+refs/heads/" + remoteBranch + ":refs/remotes/origin/" + remoteBranch]);
    else await git(repoPath, ["fetch", "--quiet", "--prune", "origin"]);
    fetched = true;
  } catch {
    // Explicit refspec fails for tags or when the branch only exists locally; try a plain fetch.
    try {
      if (fetchable) { await git(repoPath, ["fetch", "--quiet", "origin", remoteBranch]); fetched = true; }
    } catch { /* offline or local-only ref */ }
  }
  if (fetched && remoteBranch && !isSha && await refExists(repoPath, "origin/" + remoteBranch)) {
    return { ref: "origin/" + remoteBranch, fetched: true };
  }
  if (base !== "HEAD" && await refExists(repoPath, base)) return { ref: base, fetched };
  if (branch && branch !== base && await refExists(repoPath, branch)) return { ref: branch, fetched };
  return { ref: "HEAD", fetched };
}

async function prepareWorkspace(agent, runId) {
    const repoPath = path.resolve(String(agent.repoPath || ""));
    if (!fs.existsSync(repoPath)) fail(400, "repo path does not exist: " + agent.repoPath);
    let isDir = false;
    try { isDir = fs.statSync(repoPath).isDirectory(); } catch { isDir = false; }
    if (!isDir) fail(400, "repo path is not a directory");
    if (!(await isGitRepo(repoPath))) {
      return { cwd: repoPath, worktreePath: null, branch: null, note: "repoPath is not a git repository; running in place" };
    }
    const short = String(runId).replace(/[^a-z0-9]/gi, "").slice(-8).toLowerCase() || "run";
    const branch = "swarm/" + slug(agent.name || agent.id) + "-" + short;
    const worktreePath = path.join(repoPath, ".swarm-worktrees", String(runId).replace(/[^a-z0-9_-]/gi, ""));
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    const base = safeRef(agent.baseBranch) || "HEAD";
  const fresh = await resolveFreshBase(repoPath, base);
  const startPoint = fresh.ref;
  try {
    await git(repoPath, ["worktree", "add", "-b", branch, worktreePath, startPoint]);
    } catch (e) {
      if (!fs.existsSync(worktreePath)) {
        try { await git(repoPath, ["worktree", "add", worktreePath, branch]); }
        catch (e2) { fail(500, "git worktree failed: " + String(e2.message || e.message || e).slice(0, 300)); }
      }
    }
    return { cwd: worktreePath, worktreePath, branch, note: "base " + startPoint + (fresh.fetched ? "" : " (fetch failed, local ref)") };
  }

  function settle(run, status, error, code) {
    if (run._settled) return;
    run._settled = true;
    if (run._counted) {
      try { releaseRun(run._nodeId || "local", run.id); } catch { /* slot release is best-effort */ }
      run._counted = false;
    }
    remoteRuns.delete(run.id);
    if (!run.result && run._assistantText) run.result = run._assistantText.slice(0, 100000);
    children.delete(run.id);
    if (run.status !== "cancelled") {
      run.status = status;
      run.error = error || null;
    }
    run.exitCode = code == null ? run.exitCode ?? null : code;
    run.finishedAt = run.finishedAt || nowIso();
    run.liveness = "finished";
    if (run.startedAt) run.elapsedMs = Math.max(0, Date.now() - new Date(run.startedAt).getTime());
    pushActivity({
      actorType: "agent",
      actorId: run.agentId,
      action: "heartbeat." + run.status,
      entityType: "heartbeat_run",
      entityId: run.id,
      agentId: run.agentId,
      runId: run.id,
      details: { issue: run.issueIdentifier || null, exitCode: run.exitCode, error: run.error },
    });
    captureDiff(run).finally(flush);
  }

  function waitExit(child, ms) {
    if (!child || child.exitCode != null || child.signalCode != null) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      child.once("exit", () => { clearTimeout(timer); resolve(true); });
    });
  }

  async function killGroup(child) {
    if (!child?.pid) return;
    const pid = child.pid;
    try { process.kill(-pid, "SIGTERM"); }
    catch { try { child.kill("SIGTERM"); } catch { /* already gone */ } }
    const exited = await waitExit(child, KILL_MS);
    if (!exited) {
      try { process.kill(-pid, "SIGKILL"); }
      catch { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
      await waitExit(child, 2000);
    }
  }

  async function spawnRun(run, agent, cwd) {
    const clis = await detectClis();
    const invocation = buildInvocation(agent, run.prompt, cwd, clis, run.model);
    const childEnv = buildAgentEnv({
      baseEnv: process.env,
      projectEnv: run._projectEnv || null,
      runEnv: {
        SWARM_RUN_ID: run.id,
        SWARM_MISSION_ID: run.missionId || "",
        SWARM_PROJECT_ID: run.projectId || "",
      },
    });
    let child;
    try {
      child = spawn(invocation.bin, invocation.args, {
        cwd,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv,
      });
    } catch (e) {
      settle(run, "failed", e.message || "failed to spawn", null);
      throw e;
    }
    children.set(run.id, child);
    const out = makeSplitter(run, "stdout");
    const err = makeSplitter(run, "stderr");
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (e) => {
      out.end();
      err.end();
      settle(run, "failed", e.message || "spawn error", null);
    });
    child.on("exit", (code, signal) => {
      out.end();
      err.end();
      if (run._cancel || run.status === "cancelled") settle(run, "cancelled", run.error || "cancelled", code);
      else if (code === 0 && !signal) settle(run, "succeeded", null, code);
      else settle(run, "failed", signal ? "exited on " + signal : "exit " + code, code);
    });
    if (run._cancel || run.status === "cancelled") {
      await killGroup(child);
      return;
    }
    // A fast CLI can exit before this line. Leave the settled status alone.
    if (run._settled) return;
    run.status = "running";
    run.liveness = "running";
    run.startedAt = run.startedAt || nowIso();
    run.lastOutputAt = run.startedAt;
    flush();
  }

  function remoteStartMessage(run, agent, opts, nodeId) {
    const extra = {};
    const sourceOpts = opts && typeof opts === "object" ? opts : {};
    for (const [key, value] of Object.entries(sourceOpts)) {
      if (REMOTE_SKIP.has(key) || value === undefined) continue;
      try { extra[key] = JSON.parse(JSON.stringify(value)); }
      catch { /* leave out values that are not JSON */ }
    }
    const linkedIssue = sourceOpts.issue || null;
    return {
      ...extra,
      type: "run.start",
      runId: run.id,
      targetNode: nodeId,
      requestedTarget: sourceOpts.targetNode == null || String(sourceOpts.targetNode).trim() === "" ? "auto" : String(sourceOpts.targetNode),
      agent: {
        id: agent.id,
        name: agent.name,
        role: agent.role || "",
        cli: agent.cli,
        customCommand: agent.customCommand || "",
        repoPath: run.repoPath || agent.repoPath,
        baseBranch: run.baseBranch || agent.baseBranch || null,
        model: agent.model || null,
        systemPrompt: agent.systemPrompt || "",
        enabled: agent.enabled !== false,
      },
      prompt: run.prompt,
      instruction: run.instruction || null,
      issue: linkedIssue ? {
        id: linkedIssue.id,
        identifier: linkedIssue.identifier || null,
        title: linkedIssue.title || "",
        description: linkedIssue.description || "",
        projectId: linkedIssue.projectId || null,
      } : null,
      issueId: linkedIssue?.id || sourceOpts.issueId || null,
      source: run.source || sourceOpts.source || "on_demand",
      model: run.model || null,
      modelTier: run.modelTier || sourceOpts.modelTier || null,
      repoPath: run.repoPath || agent.repoPath || null,
      baseBranch: run.baseBranch || agent.baseBranch || null,
      missionId: run.missionId || null,
      projectId: run.projectId || null,
      agentEnv: run._projectEnv || null,
      reuse: sourceOpts.reuse ? {
        worktreePath: sourceOpts.reuse.worktreePath || null,
        branch: sourceOpts.reuse.branch || null,
        note: sourceOpts.reuse.note || null,
      } : null,
    };
  }

  async function startRun(agent, opts = {}) {
    const issue = opts.issue === undefined ? null : opts.issue;
    const issueId = opts.issueId === undefined ? null : opts.issueId;
    const prompt = opts.prompt === undefined ? null : opts.prompt;
    const source = opts.source === undefined ? "on_demand" : opts.source;
    const reuse = opts.reuse === undefined ? null : opts.reuse;
    const model = opts.model === undefined ? null : opts.model;
    const modelTier = opts.modelTier === undefined ? null : opts.modelTier;
    if (!agent.enabled) fail(409, "agent is disabled");
    if (agent.paused) fail(409, "agent is paused");
    if (agent.cli === "custom" && !commandExecAllowed()) fail(403, "command execution is disabled");
    const linked = issue || (issueId ? state.issues.find((i) => i.id === issueId) || null : null);
    const effectiveProjectId = opts.projectId || linked?.projectId || "proj-local";
    const effectiveRepoPath = (opts.repoPath && String(opts.repoPath).trim()) || agent.repoPath || null;
    const effectiveBaseBranch = (opts.baseBranch && String(opts.baseBranch).trim()) || agent.baseBranch || null;
    const projectEnv = resolveProjectEnv(effectiveProjectId, opts.projectEnv);
    const run = {
      id: nid("run_"),
      agentId: agent.id,
      issueId: linked?.id || null,
      projectId: effectiveProjectId,
      missionId: opts.missionId || null,
      repoPath: effectiveRepoPath,
      baseBranch: effectiveBaseBranch,
      _projectEnv: projectEnv,
      issueIdentifier: linked?.identifier || null,
      issueTitle: linked?.title || null,
      status: "starting",
      source,
      startedAt: nowIso(),
      finishedAt: null,
      createdAt: nowIso(),
      lastOutputAt: null,
      error: null,
      exitCode: null,
      liveness: "starting",
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      costCents: 0,
      result: null,
      model: model || agent.model || null,
      modelTier: modelTier || null,
      cli: agent.cli,
      branch: null,
      worktreePath: null,
      cwd: null,
      note: null,
      prompt: null,
      targetNode: null,
      requestedTargetNode: null,
      diffSummary: null,
      prUrl: null,
      elapsedMs: null,
      _seq: 0,
      _settled: false,
      _cancel: false,
    };
    state.runs.unshift(run);
    if (state.runs.length > 500) {
      const keep = [];
      let finished = 0;
      for (const row of state.runs) {
        if (ACTIVE.has(row.status) || row === run) keep.push(row);
        else if (finished < 400) { keep.push(row); finished++; }
      }
      state.runs = keep;
    }
    flush();
    // Supervisor turns stay on the hub. Every other caller honors targetNode (default auto).
    const requestedTarget = source === "mission_supervisor"
      ? "local"
      : (opts.targetNode == null || String(opts.targetNode).trim() === "" ? "auto" : String(opts.targetNode).trim());
    run.requestedTargetNode = requestedTarget;
    run.targetNode = requestedTarget;
    const decision = selectTarget(requestedTarget, projectAllowedNodes(run.projectId));
    if (decision.error) rejectTarget(run, decision);
    run.targetNode = decision.nodeId;
    run._nodeId = decision.nodeId;
    reserveRun(decision.nodeId, run.id);
    run._counted = true;

    const armRun = () => {
      // instruction is the user text only. prompt is what the CLI receives, rebuilt on retry.
      run.instruction = prompt ? String(prompt).slice(0, 100000) : null;
      run.prompt = buildPrompt(agent, linked, run.instruction);
      if (linked && ["todo", "backlog", "blocked"].includes(linked.status)) {
        linked.status = "in_progress";
        linked.startedAt = linked.startedAt || nowIso();
        linked.updatedAt = nowIso();
      }
      pushActivity({
        action: source === "steer" ? "issue.steered" : "agent.woke",
        entityType: "agent",
        entityId: agent.id,
        agentId: agent.id,
        runId: run.id,
        details: { branch: run.branch, worktreePath: run.worktreePath, note: run.note, issue: run.issueIdentifier },
      });
    };

    if (decision.mode === "remote") {
      run.worktreePath = null;
      run.branch = null;
      run.cwd = null;
      run.note = "remote:" + decision.nodeId;
      armRun();
      if (run._cancel) {
        settle(run, "cancelled", "cancelled", null);
        return controlResult(run);
      }
      const runner = new RemoteNodeRunner({
        run,
        nodeId: decision.nodeId,
        bindRun,
        sendToNode,
        emit,
        noteUsage,
        settle,
        flush,
      });
      remoteRuns.set(run.id, runner);
      try {
        runner.start(remoteStartMessage(run, agent, { ...opts, issue: linked, source }, decision.nodeId));
      } catch (e) {
        if (!run._settled) settle(run, "failed", e.message || "node_offline", null);
        throw e;
      }
      if (!run._settled) {
        run.status = "running";
        run.liveness = "running";
        run.startedAt = run.startedAt || nowIso();
        run.lastOutputAt = run.startedAt;
        flush();
      }
      return controlResult(run);
    }

    let workspace;
    try {
      if (reuse?.worktreePath && fs.existsSync(reuse.worktreePath)) {
        workspace = { cwd: reuse.worktreePath, worktreePath: reuse.worktreePath, branch: reuse.branch || null, note: reuse.note || null };
      } else if (source === "mission_supervisor") {
        // Supervisor turns only read the prompt and answer with JSON: run in an empty
        // scratch dir instead of a repo worktree so there is nothing to explore or branch.
        const scratch = path.join(dataDir(), "supervisor-scratch", String(run.id).replace(/[^a-z0-9_-]/gi, ""));
        fs.mkdirSync(scratch, { recursive: true });
        workspace = { cwd: scratch, worktreePath: null, branch: null, note: "supervisor turn (scratch dir, no repo worktree)" };
      } else workspace = await prepareWorkspace({ ...agent, repoPath: effectiveRepoPath, baseBranch: effectiveBaseBranch }, run.id);
    } catch (e) {
      settle(run, "failed", e.message || "workspace failed", null);
      throw e;
    }
    run.worktreePath = workspace.worktreePath;
    run.branch = workspace.branch;
    run.cwd = workspace.cwd;
    run.note = workspace.note;
    armRun();
    if (run._cancel) {
      settle(run, "cancelled", "cancelled", null);
      return controlResult(run);
    }
    try { await new LocalRunner({ spawnRun }).start(run, agent, workspace.cwd); }
    catch (e) {
      if (!run._settled) settle(run, "failed", e.message || "spawn failed", null);
      throw e;
    }
    return controlResult(run);
  }

  function controlResult(run) {
    return {
      agentId: run.agentId,
      runId: run.id,
      status: run.status,
      worktreePath: run.worktreePath || null,
      branch: run.branch || null,
      note: run.note || null,
    };
  }

  function publicIssue(issue) {
    return {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      description: issue.description || "",
      status: issue.status,
      priority: issue.priority,
      projectId: issue.projectId,
      parentId: issue.parentId || null,
      assigneeAgentId: issue.assigneeAgentId || null,
      startedAt: issue.startedAt || null,
      completedAt: issue.completedAt || null,
      createdAt: issue.createdAt,
      updatedAt: issue.updatedAt,
    };
  }

  function publicRun(run, opts = {}) {
    const elapsed = run.elapsedMs != null
      ? run.elapsedMs
      : (run.startedAt ? Math.max(0, (run.finishedAt ? new Date(run.finishedAt).getTime() : Date.now()) - new Date(run.startedAt).getTime()) : null);
    const withTails = Boolean(opts.detail || ACTIVE.has(run.status) || run._tailsReady);
    if (withTails) ensureTails(run);
    let prUrl = run.prUrl || null;
    if (!prUrl && withTails) {
      const found = detectPrUrl(run.note, run.result, run._stderrTail, run._stdoutTail);
      if (found) {
        prUrl = found;
        if (run.prUrl !== found) {
          run.prUrl = found;
          scheduleSave();
        }
      }
    }
    return {
      id: run.id,
      agentId: run.agentId,
      issueId: run.issueId,
      projectId: run.projectId,
      issueIdentifier: run.issueIdentifier,
      issueTitle: run.issueTitle,
      status: run.status,
      source: run.source,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      createdAt: run.createdAt,
      lastOutputAt: run.lastOutputAt,
      error: run.error,
      exitCode: run.exitCode,
      liveness: run.liveness,
      inputTokens: Math.round(run.inputTokens || 0),
      outputTokens: Math.round(run.outputTokens || 0),
      cachedInputTokens: Math.round(run.cachedInputTokens || 0),
      billableTokens: Math.round((run.inputTokens || 0) + (run.outputTokens || 0)),
      tokens: Math.round((run.inputTokens || 0) + (run.outputTokens || 0)),
      totalTokens: Math.round((run.inputTokens || 0) + (run.cachedInputTokens || 0) + (run.outputTokens || 0)),
      costCents: Math.round((run.costCents || 0) * 100) / 100,
      result: run.result || run._assistantText || null,
      model: run.model || null,
      cli: run.cli || null,
      branch: run.branch || null,
      worktreePath: run.worktreePath || null,
      targetNode: run.targetNode || null,
      note: run.note || null,
      diffSummary: run.diffSummary || null,
      diffStat: diffStatOf(run.diffSummary),
      stdoutTail: withTails ? (run._stdoutTail || "") : "",
      stderrTail: withTails ? (run._stderrTail || "") : "",
      prUrl,
      elapsedMs: elapsed,
    };
  }

  async function wakeAgent(agentId, opts = {}) {
    const agent = mustAgent(agentId);
    const active = state.runs.find((r) => r.agentId === agentId && ACTIVE.has(r.status));
    if (active && !opts.forceNew) return controlResult(active);
    let issue = null;
    if (opts.issueId) issue = mustIssue(opts.issueId);
    else issue = state.issues.find((i) => i.assigneeAgentId === agentId && !["done", "cancelled"].includes(i.status)) || null;
    return startRun(agent, { issue, prompt: opts.prompt || null, source: opts.source || "on_demand" });
  }

  async function pauseAgent(agentId) {
    const agent = mustAgent(agentId);
    agent.paused = true;
    agent.pauseReason = "Paused from Swarm dashboard";
    agent.pausedAt = nowIso();
    agent.updatedAt = agent.pausedAt;
    saveAgents();
    const active = state.runs.filter((r) => r.agentId === agentId && ACTIVE.has(r.status));
    for (const run of active) await stopRun(run.id);
    pushActivity({ action: "agent.paused", entityType: "agent", entityId: agentId, agentId });
    flush();
    return { agentId, status: "paused" };
  }

  async function resumeAgent(agentId) {
    const agent = mustAgent(agentId);
    agent.paused = false;
    agent.pauseReason = null;
    agent.pausedAt = null;
    agent.updatedAt = nowIso();
    saveAgents();
    pushActivity({ action: "agent.resumed", entityType: "agent", entityId: agentId, agentId });
    flush();
    return { agentId, status: "idle" };
  }

  async function stopRun(runId) {
    const run = mustRun(runId);
    if (!ACTIVE.has(run.status)) return { runId, status: run.status };
    run._cancel = true;
    run.status = "cancelled";
    run.error = run.error || "cancelled";
    run.finishedAt = nowIso();
    run.liveness = "finished";
    const remote = remoteRuns.get(runId);
    if (remote) {
      try { remote.cancel(); } catch { /* the socket may already be gone */ }
      settle(run, "cancelled", "cancelled", null);
    } else {
      const child = children.get(runId);
      if (child) await killGroup(child);
      else settle(run, "cancelled", "cancelled", null);
    }
    pushActivity({ action: "run.cancelled", entityType: "heartbeat_run", entityId: runId, agentId: run.agentId, runId });
    flush();
    return { runId, status: "cancelled" };
  }

  function resolveReuseAndTarget(prev) {
    if (!prev) return { reuse: null, targetNode: "auto" };
    const assigned = prev._nodeId || prev.targetNode || "local";
    const requested = prev.requestedTargetNode || prev.targetNode || "auto";
    if (assigned && assigned !== "local") {
      // Remote run: do not probe the hub filesystem for the worker's worktree.
      if (prev.worktreePath && isNodeOnline(assigned)) {
        return { reuse: prev, targetNode: assigned };
      }
      return { reuse: null, targetNode: requested === "auto" ? "auto" : requested };
    }
    const reuse = prev.worktreePath && fs.existsSync(prev.worktreePath) ? prev : null;
    return { reuse, targetNode: requested };
  }

  async function retryRun(runId) {
    const prev = mustRun(runId);
    if (ACTIVE.has(prev.status)) fail(409, "run is still active");
    const agent = mustAgent(prev.agentId);
    const issue = prev.issueId ? state.issues.find((i) => i.id === prev.issueId) || null : null;
    const { reuse, targetNode } = resolveReuseAndTarget(prev);
    const woke = await startRun(agent, { issue, prompt: prev.instruction || null, source: "retry", reuse, model: prev.model || null, targetNode, repoPath: prev.repoPath || null, baseBranch: prev.baseBranch || null, projectId: prev.projectId || null, missionId: prev.missionId || null });
    pushActivity({ action: "run.retried", entityType: "heartbeat_run", entityId: woke.runId, agentId: agent.id, runId: woke.runId });
    flush();
    return woke;
  }

  async function steerAgent(agentId, message, opts = {}) {
    const text = String(message || "").trim();
    if (!text) fail(400, "Empty steer message");
    if (text.length > 8000) fail(400, "steer message is too long");
    let id = agentId || null;
    let issue = null;
    if (opts.issueId) {
      issue = mustIssue(opts.issueId);
      addComment(issue.id, text, "Board");
      if (!id) id = issue.assigneeAgentId || null;
    }
    if (!id) fail(400, "no agent to steer");
    const agent = mustAgent(id);
    // Steer the run of this issue. The agent's newest run may belong to another mission.
    const latest = opts.issueId
      ? (state.runs.filter((r) => r.issueId === opts.issueId)
          .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))[0] || null)
      : newestRun(id);
    let prompt = text;
    if (latest && ACTIVE.has(latest.status)) {
      prompt = (latest.instruction ? latest.instruction + "\n\nFollow-up instruction:\n" : "") + text;
      await stopRun(latest.id);
    }
    const { reuse, targetNode } = resolveReuseAndTarget(latest);
    const woke = await startRun(agent, {
      issue: issue || (latest?.issueId ? state.issues.find((i) => i.id === latest.issueId) || null : null),
      prompt,
      source: "steer",
      reuse,
      targetNode,
    });
    flush();
    return woke;
  }

  async function createTask(payload = {}) {
    const title = String(payload.title || "").trim();
    if (!title) fail(400, "title required");
    if (title.length > 300) fail(400, "title too long");
    // Structural cap: drops whole lines from the least important sections with an "N omitted" marker.
    let description = capDescription(payload.description || "");
    const auditMarker = "FULL AUDIT REPORT (the server stores this full report as the mission result on completion):";
    const rawDescription = String(payload.description || "");
    const auditAt = payload.source === "mission_supervisor" ? rawDescription.indexOf(auditMarker) : -1;
    if (auditAt >= 0 && rawDescription !== description) {
      description = capDescription(rawDescription.slice(0, auditAt).trimEnd()) + String.fromCharCode(10, 10) + rawDescription.slice(auditAt);
    }
    const priority = payload.priority || "medium";
    const status = payload.status || "todo";
    if (!PRIOS.includes(priority)) fail(400, "bad priority");
    if (!STATUSES.includes(status)) fail(400, "bad status");
    const assigneeAgentId = payload.assigneeAgentId ? String(payload.assigneeAgentId) : null;
    const assignee = assigneeAgentId ? mustAgent(assigneeAgentId) : null;
    const wake = Boolean(payload.wake);
    if (wake && assignee && assignee.enabled === false) fail(409, "agent is disabled");
    if (wake && assignee && assignee.paused) fail(409, "agent is paused");
    state.seq.issue = (state.seq.issue || 0) + 1;
    const n = state.seq.issue;
    const now = nowIso();
    const issue = {
      id: "iss_" + crypto.randomBytes(4).toString("hex"),
      identifier: "LOCAL-" + n,
      title,
      description,
      status,
      priority,
      projectId: payload.projectId || "proj-local",
      parentId: null,
      assigneeAgentId,
      startedAt: status === "in_progress" ? now : null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    state.issues.unshift(issue);
    state.issues = capIssueList(state.issues);
    pushActivity({
      action: "issue.created",
      entityType: "issue",
      entityId: issue.id,
      agentId: assigneeAgentId,
      details: { identifier: issue.identifier },
    });
    flush();
    let runId = null;
    let branch = null;
    let worktreePath = null;
    if (wake && assignee) {
      const reuse = payload.reuseWorktreePath
        ? { worktreePath: String(payload.reuseWorktreePath), branch: payload.reuseBranch ? String(payload.reuseBranch) : null }
        : null;
      const woke = await startRun(assignee, {
        issue,
        prompt: payload.prompt || null,
        source: payload.source || "on_demand",
        reuse,
        repoPath: payload.repoPath || null,
        baseBranch: payload.baseBranch || null,
        projectId: payload.projectId || null,
        projectEnv: payload.projectEnv || null,
        missionId: payload.missionId || null,
        model: payload.model || null,
        modelTier: payload.modelTier || null,
        targetNode: payload.targetNode,
      });
      runId = woke.runId;
      const r = state.runs.find((x) => x.id === runId);
      branch = r?.branch || null;
      worktreePath = r?.worktreePath || null;
    }
    return { ...publicIssue(issue), runId, branch, worktreePath };
  }

  async function approve(id, opts = {}) {
    const approval = state.approvals.find((a) => a.id === id);
    if (!approval) fail(404, "approval not found");
    if (approval.status !== "pending") fail(409, "approval is not pending");
    approval.status = "approved";
    approval.decisionNote = opts.decisionNote || opts.note || "Approved from Swarm dashboard";
    pushActivity({ action: "approval.approved", entityType: "approval", entityId: id, agentId: approval.agentId });
    flush();
    return { id, status: "approved" };
  }

  async function reject(id, opts = {}) {
    const approval = state.approvals.find((a) => a.id === id);
    if (!approval) fail(404, "approval not found");
    if (approval.status !== "pending") fail(409, "approval is not pending");
    approval.status = "rejected";
    approval.decisionNote = opts.decisionNote || opts.note || "Rejected from Swarm dashboard";
    pushActivity({ action: "approval.rejected", entityType: "approval", entityId: id, agentId: approval.agentId });
    flush();
    return { id, status: "rejected", decisionNote: approval.decisionNote };
  }

  function deleteIssue(issueId) {
    loadState();
    const issue = state.issues.find((x) => x.id === issueId);
    if (!issue) fail(404, "issue not found");
    if (issue.status === "in_progress") fail(409, "cannot delete an in-progress issue");
    const active = state.runs.some((r) => r.issueId === issueId && ["running", "queued", "starting"].includes(r.status));
    if (active) fail(409, "cannot delete an issue with an active run");
    state.issues = state.issues.filter((x) => x.id !== issueId);
    saveState();
    return { id: issueId };
  }

  async function closeIssue(id, status = "cancelled") {
    const issue = mustIssue(id);
    if (!["done", "cancelled"].includes(issue.status)) {
      issue.status = status === "done" ? "done" : "cancelled";
      issue.completedAt = nowIso();
      issue.updatedAt = issue.completedAt;
      pushActivity({ action: "issue." + issue.status, entityType: "issue", entityId: id, agentId: issue.assigneeAgentId });
      flush();
    }
    return publicIssue(issue);
  }

  async function approveIssue(id, body = {}) {
    const issue = mustIssue(id);
    const note = body.note || "Approved from Swarm dashboard";
    issue.status = "done";
    issue.completedAt = nowIso();
    issue.updatedAt = issue.completedAt;
    addComment(issue.id, "✅ " + note, "Board");
    pushActivity({ action: "issue.approved", entityType: "issue", entityId: id, agentId: issue.assigneeAgentId });
    flush();
    return publicIssue(issue);
  }

  function createAgent(body) {
    const now = nowIso();
    const clean = cleanAgent(body, null);
    const agent = {
      id: nid("agt_"),
      ...clean,
      paused: false,
      pauseReason: null,
      pausedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    agents.push(agent);
    saveAgents();
    pushActivity({ action: "agent.created", entityType: "agent", entityId: agent.id, agentId: agent.id, details: { name: agent.name, cli: agent.cli } });
    flush();
    return publicAgentRecord(agent);
  }

  function updateAgent(id, patch) {
    const agent = mustAgent(id);
    const clean = cleanAgent({ ...agent, ...patch }, agent);
    Object.assign(agent, clean, { updatedAt: nowIso() });
    saveAgents();
    flush();
    return publicAgentRecord(agent);
  }

  async function deleteAgent(id) {
    mustAgent(id);
    const active = state.runs.filter((r) => r.agentId === id && ACTIVE.has(r.status));
    for (const run of active) await stopRun(run.id);
    agents = agents.filter((a) => a.id !== id);
    saveAgents();
    pushActivity({ action: "agent.deleted", entityType: "agent", entityId: id, agentId: id });
    flush();
    return { id };
  }

  function listAgents() {
    return agents.map(publicAgentRecord);
  }

  async function getRunLog(runId, opts = {}) {
    const since = opts?.sinceSeq;
    const rows = bufferFor(runId);
    if (since == null) return rows.slice();
    return rows.filter((row) => row.seq > since);
  }

  async function attachLiveDiff(run) {
    const nodeId = run._nodeId || null;
    const remote = Boolean(nodeId && nodeId !== "local");
    if (remote && isNodeOnline(nodeId) && ACTIVE.has(run.status)) {
      const now = Date.now();
      if (!run._diffAskAt || now - run._diffAskAt > 5000) {
        run._diffAskAt = now;
        const msg = await askRunDiff(nodeId, run.id);
        if (msg?.diffSummary && typeof msg.diffSummary === "object") {
          run.diffSummary = msg.diffSummary;
          run._diffFromWorker = true;
          if (msg.branch) run.branch = String(msg.branch).slice(0, 200);
          if (msg.worktreePath) run.worktreePath = String(msg.worktreePath).slice(0, 500);
        }
        if (typeof msg?.prUrl === "string") {
          const found = detectPrUrl(msg.prUrl);
          if (found) run.prUrl = found;
        }
      }
    } else if (!remote && run.worktreePath && fs.existsSync(run.worktreePath)) {
      await captureDiff(run);
      if (!run.prUrl) {
        const now = Date.now();
        if (!run._ghAt || now - run._ghAt > 15000) {
          run._ghAt = now;
          const fromGh = await ghPrUrl(run.worktreePath);
          if (fromGh) run.prUrl = fromGh;
        }
      }
    } else if (!run.diffSummary) {
      await captureDiff(run);
    }
    ensureTails(run);
    if (!run.prUrl) {
      const found = detectPrUrl(run.note, run.result, run._stderrTail, run._stdoutTail);
      if (found) run.prUrl = found;
    }
  }

  function detailPayload(run) {
    const view = publicRun(run, { detail: true });
    return {
      ...view,
      runId: run.id,
    };
  }

  async function getRunDetail(runId) {
    const run = mustRun(runId);
    await attachLiveDiff(run);
    scheduleSave();
    return detailPayload(run);
  }

  async function getTaskDetail(rawId) {
    const resolved = resolveTask({ runs: state.runs, issues: state.issues }, rawId);
    if (resolved.error) fail(resolved.status || 400, resolved.error);
    return getRunDetail(resolved.run.id);
  }

  function getRunPreview(ids) {
    const want = new Set((ids || []).filter(Boolean).map(String));
    const out = new Map();
    if (!want.size) return out;
    for (const run of state.runs) {
      if (!want.has(run.id)) continue;
      out.set(run.id, publicRun(run, { detail: true }));
    }
    return out;
  }

  async function getRunDiff(runId) {
    const run = mustRun(runId);
    await attachLiveDiff(run);
    scheduleSave();
    return {
      runId: run.id,
      status: run.status,
      branch: run.branch || run.diffSummary?.branch || null,
      worktreePath: run.worktreePath || run.diffSummary?.worktreePath || null,
      note: run.note || run.diffSummary?.note || null,
      diffSummary: run.diffSummary || null,
      diffStat: diffStatOf(run.diffSummary),
      stdoutTail: run._stdoutTail || "",
      stderrTail: run._stderrTail || "",
      prUrl: run.prUrl || null,
    };
  }

  function getComments(issueId) {
    return (state.comments[issueId] || []).map((c) => ({
      id: c.id, body: c.body, authorType: c.authorType || "user", author: c.author || "Board", createdAt: c.createdAt,
    }));
  }

  function activeRunIds() {
    return new Set(state.runs.filter((r) => ACTIVE.has(r.status)).map((r) => String(r.id)));
  }

  // Retention: trim stored results of finished local runs older than cutoffMs.
  function pruneOldOutputs(cutoffMs) {
    let n = 0;
    for (const r of state.runs) {
      if (ACTIVE.has(r.status) || r.outputsPrunedAt) continue;
      const end = Date.parse(r.finishedAt || r.startedAt || r.createdAt || "");
      if (!Number.isFinite(end) || end >= cutoffMs) continue;
      if (typeof r.result === "string" && r.result.length > 2000) r.result = r.result.slice(0, 2000) + "\n" + "[output pruned by retention]";
      r.outputsPrunedAt = new Date().toISOString();
      n++;
    }
    if (n) flush();
    return n;
  }

  function peekRuns() {
    return state.runs.map(publicRun);
  }

  function history(hours = 24) {
    const now = Date.now();
    const from = now - hours * 3600000;
    const runs = state.runs.map(publicRun).filter((run) => {
      const start = new Date(run.startedAt || run.createdAt || 0).getTime();
      const end = new Date(run.finishedAt || run.lastOutputAt || now).getTime();
      return end >= from && start <= now + 1000;
    }).map((run) => ({
      id: run.id, agentId: run.agentId, issueId: run.issueId, issueIdentifier: run.issueIdentifier,
      status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt, lastOutputAt: run.lastOutputAt,
    }));
    const costs = [];
    for (const run of state.runs) {
      const at = run.finishedAt || run.lastOutputAt || run.startedAt;
      if (!at || new Date(at).getTime() < from) continue;
      costs.push({
        agentId: run.agentId,
        at,
        costCents: run.costCents || 0,
        tokens: Math.round((run.inputTokens || 0) + (run.cachedInputTokens || 0) + (run.outputTokens || 0)),
      });
    }
    return {
      hours,
      from: new Date(from).toISOString(),
      to: new Date(now).toISOString(),
      generatedAt: new Date(now).toISOString(),
      runs,
      handoffs: [],
      costs,
    };
  }

  async function getSnapshot() {
    const runs = state.runs.map(publicRun).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const issues = state.issues.map(publicIssue);
    const visible = agents.filter((a) => a.enabled !== false);
    const events = runs.map((run) => ({
      agentId: run.agentId,
      agentName: agents.find((a) => a.id === run.agentId)?.name || null,
      model: run.model,
      inputTokens: run.inputTokens || 0,
      outputTokens: run.outputTokens || 0,
      cachedInputTokens: run.cachedInputTokens || 0,
      tokens: (run.inputTokens || 0) + (run.cachedInputTokens || 0) + (run.outputTokens || 0),
      costCents: run.costCents || 0,
      at: run.finishedAt || run.lastOutputAt || run.startedAt || run.createdAt,
      runId: run.id,
    }));
    const agentRows = visible.map((agent) => {
      const mine = runs.filter((run) => run.agentId === agent.id);
      const activeRun = mine.find((run) => ACTIVE.has(run.status));
      const lastRun = mine[0] || null;
      const currentIssue = (activeRun?.issueId && issues.find((i) => i.id === activeRun.issueId))
        || issues.find((i) => i.assigneeAgentId === agent.id && ["in_progress", "in_review"].includes(i.status))
        || issues.find((i) => i.assigneeAgentId === agent.id && ["todo", "backlog", "blocked"].includes(i.status))
        || null;
      const spend = mine.reduce((sum, run) => ({
        input: sum.input + (run.inputTokens || 0),
        output: sum.output + (run.outputTokens || 0),
        cached: sum.cached + (run.cachedInputTokens || 0),
        cents: sum.cents + (run.costCents || 0),
      }), { input: 0, output: 0, cached: 0, cents: 0 });
      const rawStatus = agent.paused ? "paused" : "idle";
      return {
        id: agent.id,
        name: agent.name,
        role: agent.role || "agent",
        title: agent.role || agent.cli,
        icon: null,
        status: activeRun && !agent.paused ? "running" : rawStatus,
        rawStatus,
        reportsTo: null,
        capabilities: [agent.cli, agent.role].filter(Boolean).join(", "),
        adapterType: "local:" + agent.cli,
        model: agent.model || lastRun?.model || null,
        cwd: activeRun?.worktreePath || agent.repoPath || null,
        pauseReason: agent.pauseReason || null,
        pausedAt: agent.pausedAt || null,
        errorReason: !activeRun && lastRun?.status === "failed" ? lastRun.error : null,
        lastHeartbeatAt: activeRun?.lastOutputAt || lastRun?.finishedAt || agent.updatedAt || null,
        tokens: { input: Math.round(spend.input), output: Math.round(spend.output), cached: Math.round(spend.cached) },
        costCents: Math.round(spend.cents),
        budgetCents: agent.monthlyBudgetUsd != null ? Math.round(Number(agent.monthlyBudgetUsd) * 100) : null,
        activeRunId: activeRun?.id || null,
        activeRunStartedAt: activeRun?.startedAt || activeRun?.createdAt || null,
        lastRunId: lastRun?.id || null,
        lastRunStatus: lastRun?.status || null,
        currentIssue: currentIssue ? { id: currentIssue.id, identifier: currentIssue.identifier, title: currentIssue.title, status: currentIssue.status, projectId: currentIssue.projectId } : null,
        projectIds: ["proj-local"],
        runsTotal: mine.length,
        updatedAt: agent.updatedAt || null,
        cli: agent.cli,
        repoPath: agent.repoPath,
        enabled: agent.enabled !== false,
      };
    });
    const hints = {};
    for (const agent of visible) {
      if (agent.dailyBudgetUsd != null || agent.monthlyBudgetUsd != null) {
        hints[agent.id] = { dailyUsd: agent.dailyBudgetUsd ?? null, monthlyUsd: agent.monthlyBudgetUsd ?? null };
      }
    }
    const analytics = buildAnalytics(events, { dailyBudgetUsd: DAILY_BUDGET_USD });
    for (const row of analytics.byAgent) {
      row.name = agentRows.find((a) => a.id === row.agentId)?.name || row.name || row.agentId;
    }
    try { attachBudgets(agentRows, events, { hints }); } catch (e) { console.warn("local budgets: " + (e.message || e)); }
    annotateStuck(runs, agentRows);
    const activity = state.activity.map((row) => ({
      id: row.id, actorType: row.actorType, actorId: row.actorId, action: row.action, entityType: row.entityType,
      entityId: row.entityId, agentId: row.agentId, runId: row.runId, details: row.details, createdAt: row.createdAt,
    }));
    let handoffs = [];
    try { handoffs = deriveHandoffs({ activity, issues, agents: agentRows, relations: [] }); } catch { handoffs = []; }
    const approvals = state.approvals.filter((a) => a.status === "pending").map((a) => ({
      id: a.id, type: a.type, status: a.status, agentId: a.agentId, payload: a.payload, createdAt: a.createdAt,
    }));
    const attention = buildAttention({ approvals, runs, issues, agents: agentRows });
    const activeRuns = runs.filter((run) => ACTIVE.has(run.status)).length;
    const dayAgo = Date.now() - 86400000;
    const workspaces = [];
    for (const agent of visible) {
      if (!agent.repoPath || workspaces.some((row) => row.repoUrl === agent.repoPath)) continue;
      workspaces.push({ id: "ws-" + slug(agent.id), name: agent.name, repoUrl: agent.repoPath, ref: agent.baseBranch || "HEAD" });
    }
    return {
      mode: activeRuns > 0 ? "live" : "idle",
      demo: false,
      source: "local",
      generatedAt: nowIso(),
      paperclipUrl: null,
      controlEnabled: true,
      authRequired: Boolean(DASHBOARD_PASSWORD),
      dailyBudgetUsd: analytics.dailyBudgetUsd,
      company: { id: "local", name: "Local Runner", prefix: "LOCAL" },
      projects: [{
        id: "proj-local",
        name: "Local",
        description: "CLI agents on this machine.",
        status: "active",
        color: "#ff5500",
        leadAgentId: agentRows[0]?.id || null,
        pausedAt: null,
        workspaces,
      }],
      agents: agentRows,
      issues,
      relations: [],
      handoffs,
      runs,
      activity,
      approvals,
      attention,
      analytics,
      kpis: {
        agents: agentRows.length,
        running: agentRows.filter((a) => a.status === "running").length,
        paused: agentRows.filter((a) => a.rawStatus === "paused").length,
        errors: agentRows.filter((a) => a.rawStatus === "error" || a.errorReason).length,
        activeRuns,
        runs24h: runs.filter((run) => new Date(run.createdAt).getTime() > dayAgo).length,
        issuesOpen: issues.filter((issue) => !["done", "cancelled"].includes(issue.status)).length,
        issuesDone: issues.filter((issue) => issue.status === "done").length,
        tokens: agentRows.reduce((sum, agent) => sum + agent.tokens.input + agent.tokens.cached + agent.tokens.output, 0),
        costCents: agentRows.reduce((sum, agent) => sum + agent.costCents, 0),
        pendingApprovals: approvals.length,
      },
    };
  }

  function isAvailable() {
    if (SWARM_LOCAL_ENABLED) return true;
    return agents.some((agent) => agent && agent.enabled !== false && agent.repoPath);
  }

  function getCapabilities() {
    return {
      control: true,
      liveLogs: true,
      worktrees: true,
      pause: true,
      steer: true,
      approvals: true,
      tasks: true,
      cli: true,
      budgets: true,
    };
  }

  loadAgents();
  loadState();

  return createAdapter({
    id: "local",
    label: "Local CLI",
    isAvailable,
    getSnapshot,
    getRunLog,
    setProjects,
    wakeAgent,
    pauseAgent,
    resumeAgent,
    stopRun,
    retryRun,
    steerAgent,
    createTask,
    approve,
    reject,
    getCapabilities,
    detectClis,
    listAgents,
    createAgent,
    updateAgent,
    deleteAgent,
    getRunDiff,
    getRunDetail,
    getTaskDetail,
    getRunPreview,
    getComments,
    approveIssue,
    closeIssue,
    deleteIssue,
    peekRuns,
    history,
    pruneOldOutputs,
    activeRunIds,
  });
}

#!/usr/bin/env node
// Outbound swarm-worker daemon. One process per remote machine. It dials the
// hub at SWARM_URL, authenticates with SWARM_WORKER_TOKEN, and runs each
// dispatched CLI in its own git worktree. The token is never printed.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { detectClis, discoverRepos, hostFacts, hostMetrics } from "../server/store/node-inventory.js";
import { buildAgentEnv } from "../server/store/agent-env.js";
import { commandExecAllowed } from "../server/security/control-plane.js";

const HEARTBEAT_MS = 10000;
const BUFFER_MAX = 200;
const BUFFER_MS = 15000;
const KILL_MS = 5000;

const jobs = new Map();
const pendingCancels = new Set();
const finishing = new Set();
let ws = null;
let registered = false;
let nodeId = "";
let nodeSecret = "";
let inventory = { clis: [], repos: [], at: 0 };
let heartbeatTimer = null;
let reconnectTimer = null;
let attempt = 0;
let shuttingDown = false;
let buffer = [];

function redact(text) {
  const secret = process.env.SWARM_WORKER_TOKEN || "";
  let out = String(text ?? "");
  if (secret) out = out.split(secret).join("[redacted]");
  if (nodeSecret) out = out.split(nodeSecret).join("[redacted]");
  return out;
}

function nodeSecretFile() {
  const explicit = process.env.SWARM_WORKER_SECRET_FILE;
  if (explicit) return explicit;
  return path.join(os.homedir(), ".config", "swarm-dashboard", "worker-secrets.json");
}

function hubSecretKey(id) {
  let hub = String(process.env.SWARM_URL || "");
  try { hub = normalizeWsUrl(hub); } catch { /* keep the raw url; it is not logged */ }
  return hub + "\n" + String(id || "");
}

function readStoredSecret(id) {
  try {
    const raw = JSON.parse(fs.readFileSync(nodeSecretFile(), "utf8"));
    const value = raw && raw.secrets && raw.secrets[hubSecretKey(id)];
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

function writeStoredSecret(id, secret) {
  if (!id || !secret) return;
  const file = nodeSecretFile();
  let data = { secrets: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.secrets && typeof parsed.secrets === "object") data = parsed;
  } catch { /* a missing file is the first registration */ }
  if (!data.secrets || typeof data.secrets !== "object") data.secrets = {};
  data.secrets[hubSecretKey(id)] = secret;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  } catch (err) {
    logErr("swarm-worker: could not store node secret (" + (err?.code || "error") + ")");
  }
}

function log(text) {
  console.log(redact(text));
}

function logErr(text) {
  console.error(redact(text));
}

function sanitizeId(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
}

function slug(value) {
  const out = String(value || "agent").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  return out || "agent";
}

function maxSlots() {
  const n = Number(process.env.SWARM_WORKER_MAX_SLOTS);
  if (Number.isFinite(n) && n >= 1) return Math.min(256, Math.floor(n));
  return Math.max(1, hostFacts().cpus || 1);
}

function tags() {
  return String(process.env.SWARM_WORKER_TAGS || "")
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean)
    .slice(0, 12);
}

function normalizeWsUrl(raw) {
  const url = new URL(raw);
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new Error("unsupported protocol");
  if (!url.pathname || url.pathname === "/") url.pathname = "/ws/worker";
  url.search = "";
  url.hash = "";
  url.username = "";
  url.password = "";
  return url.toString();
}

function safeLogUrl(raw) {
  try { return normalizeWsUrl(raw); }
  catch { return "(invalid url)"; }
}

function childEnv(projectEnv = null, runEnv = null) {
  return buildAgentEnv({ baseEnv: process.env, projectEnv, runEnv });
}

function pruneBuffer() {
  const cutoff = Date.now() - BUFFER_MS;
  while (buffer.length && buffer[0].at < cutoff) buffer.shift();
  if (buffer.length > BUFFER_MAX) buffer.splice(0, buffer.length - BUFFER_MAX);
}

function sendRaw(socket, obj) {
  if (!socket || socket.readyState !== 1) return false;
  try {
    socket.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

function sendOrBuffer(obj) {
  const text = JSON.stringify(obj);
  if (registered && ws && ws.readyState === 1) {
    try {
      ws.send(text);
      return;
    } catch { /* buffer the frame */ }
  }
  buffer.push({ text, at: Date.now() });
  pruneBuffer();
}

function flushBuffer() {
  pruneBuffer();
  if (!registered || !ws || ws.readyState !== 1) return;
  const pending = buffer.splice(0, buffer.length);
  for (const item of pending) {
    try { ws.send(item.text); }
    catch {
      buffer.unshift(item);
      break;
    }
  }
}

async function currentInventory(force = false) {
  if (!force && inventory.at && Date.now() - inventory.at < 30000) return inventory;
  try {
    const [clis, repos] = await Promise.all([
      detectClis().catch(() => []),
      discoverRepos().catch(() => []),
    ]);
    inventory = { clis: Array.isArray(clis) ? clis : [], repos: Array.isArray(repos) ? repos : [], at: Date.now() };
  } catch {
    inventory = { clis: [], repos: [], at: Date.now() };
  }
  return inventory;
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

async function sendHeartbeat() {
  if (!registered) return;
  const snap = await currentInventory(false);
  const metrics = hostMetrics();
  sendOrBuffer({
    type: "heartbeat",
    id: nodeId,
    activeRuns: jobs.size,
    maxSlots: maxSlots(),
    clis: snap.clis,
    repos: snap.repos,
    reposAt: snap.at || Date.now(),
    cpuPercent: metrics.cpuPercent,
    loadAvg: metrics.loadAvg,
    memUsedGb: metrics.memUsedGb,
    memTotalGb: metrics.memTotalGb,
  });
}

function startHeartbeat() {
  stopHeartbeat();
  sendHeartbeat().catch(() => {});
  heartbeatTimer = setInterval(() => { sendHeartbeat().catch(() => {}); }, HEARTBEAT_MS);
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer) return;
  const delay = Math.min(30000, 1000 * (2 ** Math.min(attempt, 5)));
  attempt += 1;
  log("swarm-worker reconnecting in " + delay + "ms");
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

async function sendRegister(socket) {
  const facts = hostFacts();
  const snap = await currentInventory(true);
  const metrics = hostMetrics();
  if (socket !== ws || socket.readyState !== 1) return;
  const preferred = sanitizeId(process.env.SWARM_WORKER_ID || facts.hostname) || "worker";
  const requestId = nodeId || preferred;
  if (!nodeSecret) nodeSecret = readStoredSecret(requestId);
  sendRaw(socket, {
    type: "register",
    node: {
      id: requestId,
      ...(nodeSecret ? { nodeSecret } : {}),
      name: String(process.env.SWARM_WORKER_NAME || facts.hostname).slice(0, 80),
      hostname: facts.hostname,
      os: facts.os,
      cpus: facts.cpus,
      memGb: facts.memGb,
      clis: snap.clis,
      repos: snap.repos,
      maxSlots: maxSlots(),
      tags: tags(),
      cpuPercent: metrics.cpuPercent,
      loadAvg: metrics.loadAvg,
      memUsedGb: metrics.memUsedGb,
      memTotalGb: metrics.memTotalGb,
    },
  });
}

function connect() {
  if (shuttingDown) return;
  const rawUrl = process.env.SWARM_URL || "";
  let url;
  try { url = normalizeWsUrl(rawUrl); }
  catch {
    logErr("swarm-worker: SWARM_URL must be an http(s) or ws(s) URL");
    process.exit(1);
  }
  log("swarm-worker connecting to " + safeLogUrl(url));
  const socket = new WebSocket(url, {
    headers: { Authorization: "Bearer " + (process.env.SWARM_WORKER_TOKEN || "") },
  });
  ws = socket;
  registered = false;
  socket.on("open", () => { sendRegister(socket).catch((err) => logErr("swarm-worker register failed: " + (err?.message || err))); });
  socket.on("message", (raw) => handleHub(socket, raw));
  socket.on("close", () => {
    if (ws === socket) {
      ws = null;
      registered = false;
      stopHeartbeat();
    }
    if (!shuttingDown) scheduleReconnect();
  });
  socket.on("error", () => { /* close schedules reconnect; do not log the error object */ });
}

function handleHub(socket, raw) {
  let msg;
  try { msg = JSON.parse(raw.toString()); } catch { return; }
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "register.ok") {
    nodeId = String(msg.id || nodeId);
    if (typeof msg.nodeSecret === "string" && msg.nodeSecret) {
      nodeSecret = msg.nodeSecret;
      writeStoredSecret(nodeId, nodeSecret);
    }
    registered = true;
    attempt = 0;
    flushBuffer();
    startHeartbeat();
    log("swarm-worker registered as " + nodeId);
    return;
  }
  if (msg.type === "register.error") {
    logErr("swarm-worker registration rejected: " + redact(msg.error || "rejected"));
    return;
  }
  if (msg.type === "run.start") {
    startJob(msg).catch((err) => {
      const runId = msg.runId ? String(msg.runId) : "";
      if (!runId) return;
      sendOrBuffer({
        type: "run.done",
        runId,
        exitCode: null,
        diffSummary: null,
        branch: null,
        error: redact(err?.message || err).slice(0, 500),
      });
    });
    return;
  }
  if (msg.type === "run.cancel") cancelJob(msg.runId ? String(msg.runId) : "");
  if (msg.type === "repos.refresh") {
    currentInventory(true).then((snap) => {
      sendOrBuffer({ type: "repos", id: nodeId, repos: snap.repos, reposAt: snap.at || Date.now() });
    }).catch(() => {
      sendOrBuffer({ type: "repos", id: nodeId, repos: [], reposAt: Date.now() });
    });
    return;
  }
  if (msg.type === "run.diff") {
    const runId = msg.runId ? String(msg.runId) : "";
    reportRunDiff(runId).catch(() => {
      sendOrBuffer({ type: "run.diff.result", runId, diffSummary: null, branch: null, prUrl: null });
    });
  }
}

function tokenize(input) {
  const source = String(input || "").trim();
  const out = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (ch === "\\" && i + 1 < source.length) { cur += source[++i]; continue; }
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ""; }
      continue;
    }
    cur += ch;
  }
  if (quote) throw new Error("unclosed quote in custom command");
  if (cur) out.push(cur);
  return out;
}

function cliMap(list) {
  const out = {};
  for (const item of list || []) if (item?.id) out[item.id] = item;
  return out;
}

function buildInvocation(agent, prompt, clis) {
  const model = String(agent.model || "").trim();
  if (model.startsWith("-")) throw new Error("bad model");
  const cli = String(agent.cli || "").trim();
  const binFor = (name) => clis?.[name]?.path || name;
  if (cli === "grok") {
    const format = clis?.grok?.outputFormat || "stream-json";
    const args = ["-p", prompt, "--always-approve", "--output-format", format];
    if (model) args.push("-m", model);
    return { bin: binFor("grok"), args };
  }
  if (cli === "claude") {
    const args = ["-p", prompt, "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions"];
    if (model) args.push("--model", model);
    return { bin: binFor("claude"), args };
  }
  if (cli === "codex") {
    const args = ["exec"];
    if (model) args.push("-m", model);
    args.push(prompt);
    return { bin: binFor("codex"), args };
  }
  if (cli === "custom") {
    if (!commandExecAllowed(process.env, { worker: true })) throw new Error("command execution is disabled");
    const raw = String(agent.customCommand || "");
    const hasPrompt = raw.includes("{{prompt}}");
    const cwd = agent.cwd || "";
    const tokens = tokenize(raw).map((token) => token
      .replaceAll("{{prompt}}", prompt)
      .replaceAll("{{cwd}}", cwd)
      .replaceAll("{{model}}", model));
    if (!tokens.length) throw new Error("custom command is empty");
    if (!hasPrompt) tokens.push(prompt);
    if (!tokens[0] || tokens[0].startsWith("-")) throw new Error("custom command must start with a program");
    return { bin: tokens[0], args: tokens.slice(1) };
  }
  throw new Error("unsupported cli");
}

const PR_URL_RE = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/i;

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile("git", args, {
      cwd,
      timeout: 20000,
      maxBuffer: 4 * 1024 * 1024,
      env: childEnv(msg.agentEnv || null, {
        SWARM_RUN_ID: runId,
        SWARM_MISSION_ID: msg.missionId || "",
        SWARM_PROJECT_ID: msg.projectId || "",
      }),
    }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message || "git failed").trim().slice(0, 300)));
      else resolve(String(stdout || ""));
    });
  });
}

function ghPr(cwd) {
  return new Promise((resolve) => {
    if (!cwd || !fs.existsSync(cwd)) return resolve(null);
    execFile("gh", ["pr", "view", "--json", "url", "-q", ".url"], {
      cwd,
      timeout: 2000,
      maxBuffer: 64 * 1024,
      env: { ...childEnv(), GH_PROMPT_DISABLED: "1" },
    }, (err, stdout) => {
      if (err) return resolve(null);
      const match = String(stdout || "").match(PR_URL_RE);
      resolve(match ? match[0] : null);
    });
  });
}

function safeRef(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  if (text.startsWith("-") || text.includes("..") || !/^[A-Za-z0-9._/-]{1,120}$/.test(text)) return null;
  return text;
}

function resolveRepo(repoPath, repos) {
  const raw = String(repoPath || "").trim();
  if (raw) {
    try {
      if (fs.existsSync(raw) && fs.statSync(raw).isDirectory()) return path.resolve(raw);
    } catch { /* fall through to discovered repos */ }
  }
  const base = raw ? path.basename(raw) : "";
  const hit = (repos || []).find((repo) => repo && (repo.name === base || path.basename(repo.path || "") === base));
  if (hit?.path && fs.existsSync(hit.path)) return hit.path;
  return null;
}

async function refExists(repoPath, ref) {
  try {
    const sha = String((await git(repoPath, ["rev-parse", "--verify", "--quiet", ref + "^{commit}"]))).trim();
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
      const sym = String((await git(repoPath, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]))).trim();
      branch = sym.replace(/^refs\/remotes\/origin\//, "");
    } catch { /* origin/HEAD not set */ }
    if (!branch) {
      try { branch = String((await git(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]))).trim(); } catch { branch = ""; }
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
  if (!fs.existsSync(repoPath)) throw new Error("repo path does not exist: " + agent.repoPath);
  let isDir = false;
  try { isDir = fs.statSync(repoPath).isDirectory(); } catch { isDir = false; }
  if (!isDir) throw new Error("repo path is not a directory");
  let inside = false;
  try { inside = (await git(repoPath, ["rev-parse", "--is-inside-work-tree"])).trim() === "true"; }
  catch { inside = false; }
  if (!inside) {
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
  } catch (err) {
    if (!fs.existsSync(worktreePath)) {
      try { await git(repoPath, ["worktree", "add", worktreePath, branch]); }
      catch (err2) {
        throw new Error("git worktree failed: " + String(err2.message || err.message || err).slice(0, 300));
      }
    }
  }
  return { cwd: worktreePath, worktreePath, branch, note: "base " + startPoint + (fresh.fetched ? "" : " (fetch failed, local ref)") };
}

async function resolveCwd(msg, repos) {
  const reusePath = msg.reuse?.worktreePath;
  if (reusePath && fs.existsSync(reusePath)) {
    return {
      cwd: reusePath,
      worktreePath: reusePath,
      branch: msg.reuse?.branch || null,
      note: msg.reuse?.note || null,
    };
  }
  if (msg.source === "mission_supervisor") {
    const scratch = path.join(os.tmpdir(), "swarm-worker-scratch", String(msg.runId || "run").replace(/[^a-z0-9_-]/gi, ""));
    fs.mkdirSync(scratch, { recursive: true });
    return { cwd: scratch, worktreePath: null, branch: null, note: "supervisor scratch" };
  }
  const requestedRepo = msg.repoPath || msg.agent?.repoPath;
  const repoPath = resolveRepo(requestedRepo, repos);
  if (!repoPath) throw new Error("repo not found on worker: " + (requestedRepo || "(none)"));
  const baseBranch = msg.baseBranch || msg.agent?.baseBranch || null;
  return prepareWorkspace({ ...msg.agent, repoPath, baseBranch }, msg.runId);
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

async function diffBaseRef(cwd) {
  for (const ref of ["origin/HEAD", "origin/main", "origin/master", "main", "master"]) {
    try {
      const sha = String(await git(cwd, ["merge-base", "HEAD", ref])).trim();
      if (sha) return sha;
    } catch { /* try the next candidate */ }
  }
  return "HEAD";
}

// Same rule as the hub: diff from the branch point so committed work counts,
// plus untracked files from git status.
async function captureDiff(job) {
  const summary = {
    branch: job.branch || null,
    worktreePath: job.worktreePath || null,
    changedFiles: [],
    diffStat: "",
    insertions: 0,
    deletions: 0,
    note: job.note || null,
  };
  if (job.worktreePath && fs.existsSync(job.worktreePath)) {
    try {
      const base = await diffBaseRef(job.worktreePath);
      const [status, stat, numstat, names] = await Promise.all([
        git(job.worktreePath, ["status", "--short", "--untracked-files=all"]),
        git(job.worktreePath, ["diff", "--stat", base]),
        git(job.worktreePath, ["diff", "--numstat", base]),
        git(job.worktreePath, ["diff", "--name-only", base]),
      ]);
      const files = [];
      const seen = new Set();
      const add = (f) => { const k = String(f || "").trim(); if (k && !seen.has(k)) { seen.add(k); files.push(k); } };
      for (const f of String(names || "").split("\n")) add(f);
      const untracked = [];
      for (const line of String(status || "").split("\n")) {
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
      const statLines = [String(stat || "").trim()];
      for (const f of untracked) {
        let added = 0;
        try {
          const full = path.join(job.worktreePath, f);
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
      for (const line of String(numstat || "").split("\n")) {
        if (!line.trim()) continue;
        const [added, deleted] = line.split("\t");
        if (added === "-" || deleted === "-") continue;
        summary.insertions += Number(added) || 0;
        summary.deletions += Number(deleted) || 0;
      }
      summary.base = base === "HEAD" ? "HEAD" : base.slice(0, 12);
      summary.capturedAt = new Date().toISOString();
    } catch (err) {
      summary.note = [summary.note, "diff failed: " + String(err.message || err).slice(0, 180)].filter(Boolean).join(" · ");
    }
  } else if (job.worktreePath && job.diffSummary && typeof job.diffSummary === "object") {
    return job.diffSummary;
  }
  return summary;
}

function makeSplitter(onLine) {
  let carry = "";
  return {
    push(chunk) {
      carry += chunk;
      let idx;
      while ((idx = carry.indexOf("\n")) !== -1) {
        const line = carry.slice(0, idx).replace(/\r$/, "");
        carry = carry.slice(idx + 1);
        if (line.trim()) onLine(line);
      }
      if (carry.length >= 256 * 1024) {
        const line = carry;
        carry = "";
        if (line.trim()) onLine(line);
      }
    },
    end() {
      if (carry.trim()) onLine(carry.replace(/\r$/, ""));
      carry = "";
    },
  };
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

function emitLine(runId, stream, line) {
  const text = String(line || "").slice(0, 16000);
  const trimmed = text.trim();
  let parsedUsage = null;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object") parsedUsage = obj;
    } catch { /* the raw line is enough */ }
  }
  sendOrBuffer({ type: "run.log", runId, stream, line: text, ...(parsedUsage ? { hasUsage: true } : {}) });
  if (parsedUsage) sendOrBuffer({ type: "run.usage", runId, usage: parsedUsage });
}

async function reportRunDiff(runId) {
  const job = jobs.get(runId);
  if (!job) {
    sendOrBuffer({ type: "run.diff.result", runId, diffSummary: null, branch: null, prUrl: null });
    return;
  }
  let diffSummary = null;
  try { diffSummary = await captureDiff(job); } catch { diffSummary = null; }
  let prUrl = null;
  try { prUrl = await ghPr(job.cwd || job.worktreePath); } catch { prUrl = null; }
  sendOrBuffer({
    type: "run.diff.result",
    runId,
    diffSummary,
    branch: diffSummary?.branch || job.branch || null,
    worktreePath: diffSummary?.worktreePath || job.worktreePath || null,
    prUrl,
  });
}

function finishJob(job, code, signal) {
  if (job.finished) return job.finishPromise || Promise.resolve();
  job.finished = true;
  jobs.delete(job.runId);
  const p = (async () => {
    let diffSummary = null;
    try { diffSummary = await captureDiff(job); } catch { diffSummary = null; }
    let prUrl = null;
    try { prUrl = await ghPr(job.cwd || job.worktreePath); } catch { prUrl = null; }
    let error = null;
    if (job.cancelled) error = job.error || "cancelled";
    else if (job.error) error = job.error;
    else if (signal) error = "exited on " + signal;
    else if (code != null && code !== 0) error = "exit " + code;
    sendOrBuffer({
      type: "run.done",
      runId: job.runId,
      exitCode: code == null ? null : code,
      diffSummary,
      branch: diffSummary?.branch || job.branch || null,
      worktreePath: diffSummary?.worktreePath || job.worktreePath || null,
      prUrl,
      error,
    });
    sendHeartbeat().catch(() => {});
  })().finally(() => finishing.delete(p));
  finishing.add(p);
  job.finishPromise = p;
  return p;
}

async function startJob(msg) {
  const runId = msg.runId ? String(msg.runId) : "";
  if (!runId) throw new Error("runId required");
  if (jobs.has(runId)) return;
  const agent = msg.agent && typeof msg.agent === "object" ? { ...msg.agent } : {};
  if (msg.model) agent.model = msg.model;
  const prompt = String(msg.prompt || msg.instruction || "").slice(0, 100000);
  const snap = await currentInventory(false);
  const workspace = await resolveCwd(msg, snap.repos);
  if (pendingCancels.has(runId)) {
    pendingCancels.delete(runId);
    sendOrBuffer({ type: "run.done", runId, exitCode: null, diffSummary: null, branch: workspace.branch || null, error: "cancelled" });
    return;
  }
  agent.cwd = workspace.cwd;
  const invocation = buildInvocation(agent, prompt, cliMap(snap.clis));
  const job = {
    runId,
    child: null,
    cwd: workspace.cwd,
    worktreePath: workspace.worktreePath,
    branch: workspace.branch,
    note: workspace.note,
    cancelled: false,
    finished: false,
    error: null,
  };
  let child;
  try {
    child = spawn(invocation.bin, invocation.args, {
      cwd: workspace.cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv(),
    });
  } catch (err) {
    throw new Error(err?.message || "failed to spawn");
  }
  job.child = child;
  jobs.set(runId, job);
  sendOrBuffer({
    type: "run.started",
    runId,
    worktreePath: workspace.worktreePath || null,
    branch: workspace.branch || null,
    cwd: workspace.cwd || null,
  });
  const out = makeSplitter((line) => emitLine(runId, "stdout", line));
  const err = makeSplitter((line) => emitLine(runId, "stderr", line));
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => out.push(chunk));
  child.stderr.on("data", (chunk) => err.push(chunk));
  child.on("error", (error) => {
    out.end();
    err.end();
    job.error = job.error || error.message || "spawn error";
    finishJob(job, null, null);
  });
  child.on("exit", (code, signal) => {
    out.end();
    err.end();
    finishJob(job, code, signal);
  });
  if (pendingCancels.has(runId)) {
    job.cancelled = true;
    job.error = "cancelled";
  }
  if (job.cancelled) await killGroup(child);
  sendHeartbeat().catch(() => {});
}

async function cancelJob(runId) {
  if (!runId) return;
  pendingCancels.add(runId);
  const job = jobs.get(runId);
  if (!job || job.finished) return;
  job.cancelled = true;
  job.error = "cancelled";
  await killGroup(job.child);
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log("swarm-worker stopping (" + signal + ")");
  stopHeartbeat();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const running = [...jobs.values()];
  for (const job of running) {
    job.cancelled = true;
    job.error = "worker shutting down";
    try { await killGroup(job.child); } catch { /* exit handler finishes the job */ }
  }
  if (finishing.size > 0) {
    await Promise.race([
      Promise.allSettled([...finishing]),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  }
  try { ws?.close(); } catch { /* already closed */ }
  setTimeout(() => process.exit(0), 250);
}

function main() {
  if (!process.env.SWARM_URL || !process.env.SWARM_WORKER_TOKEN) {
    logErr("SWARM_URL and SWARM_WORKER_TOKEN are required");
    process.exit(1);
  }
  const facts = hostFacts();
  nodeId = sanitizeId(process.env.SWARM_WORKER_ID || facts.hostname) || "worker";
  process.on("SIGTERM", () => { shutdown("SIGTERM").catch(() => process.exit(0)); });
  process.on("SIGINT", () => { shutdown("SIGINT").catch(() => process.exit(0)); });
  process.on("uncaughtException", (err) => logErr("swarm-worker error: " + (err?.message || "unknown")));
  process.on("unhandledRejection", (err) => logErr("swarm-worker error: " + (err?.message || err || "unknown")));
  connect();
}

main();

// Control plane for Remote Worker Nodes. The built-in hub node id is "local"
// and is always online. Remotes register on /ws/worker. SWARM_WORKER_TOKEN is
// compared here and is never copied into a node record, a response, or a log.
import crypto from "node:crypto";
import { detectClis, discoverRepos, hostFacts, hostMetrics } from "./node-inventory.js";
import { readJson, writeJson } from "./data-dir.js";
import { openDatabase } from "./db.js";

export const HEARTBEAT_TIMEOUT_MS = 30000;
export const DISCONNECT_GRACE_MS = 20000;
const SWEEP_MS = 5000;
const RESERVED_IDS = new Set(["local", "auto"]);

const DRAIN_FILE = "worker-drains.json";

const nodes = new Map();
const inflight = new Map();
const handlers = new Map();
const repoWaiters = new Map();
const diffWaiters = new Map();
const drainSet = new Set();

let hubInventory = { clis: [], repos: [], at: 0 };
let refreshing = null;

const nowIso = () => new Date().toISOString();

export function localMaxSlots() {
  const n = Number(process.env.SWARM_LOCAL_MAX_SLOTS);
  if (Number.isFinite(n) && n >= 1) return Math.min(256, Math.floor(n));
  const facts = hostFacts();
  return Math.max(1, facts.cpus || 1);
}

function asInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function asMem(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(n * 10) / 10;
}

function asGb(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 10) / 10;
}

function asPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.max(0, Math.min(100, n)) * 10) / 10;
}

function normalizeLoadAvg(value) {
  if (!Array.isArray(value) || value.length < 3) return null;
  const nums = value.slice(0, 3).map((n) => Number(n));
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return nums.map((n) => Math.round(n * 100) / 100);
}

// Drains are read lazily, after the sqlite backend is installed. This module is
// statically imported by app.js before openDatabase() runs, so a module-scope
// read would load the stale JSON file instead of the database.
let drainsLoaded = false;

function ensureDrainsLoaded() {
  if (drainsLoaded) return;
  loadDrains();
}

function loadDrains() {
  openDatabase();
  drainsLoaded = true;
  const raw = readJson(DRAIN_FILE, []);
  const ids = Array.isArray(raw) ? raw : (Array.isArray(raw?.ids) ? raw.ids : []);
  drainSet.clear();
  for (const id of ids) {
    const clean = id === "local" ? "local" : sanitizeNodeId(id);
    if (clean && clean !== "auto") drainSet.add(clean);
  }
}

function saveDrains() {
  try { writeJson(DRAIN_FILE, [...drainSet].sort()); }
  catch { /* drain still applies in this process */ }
}

// True when auto-routing must skip this node. A targeted run uses the same
// flag to reject with 409 worker_draining.
export function skipDraining(nodeId) {
  const id = nodeId === "local" ? "local" : sanitizeNodeId(nodeId);
  if (!id || id === "auto") return false;
  ensureDrainsLoaded();
  return drainSet.has(id);
}

function knownNode(id) {
  if (id === "local") return true;
  return nodes.has(id);
}

export function setNodeDraining(rawId, draining) {
  const text = String(rawId || "").trim();
  const id = text.toLowerCase() === "local" ? "local" : sanitizeNodeId(text);
  if (!id || id === "auto" || !knownNode(id)) {
    const e = new Error("worker node not found");
    e.status = 404;
    throw e;
  }
  ensureDrainsLoaded();
  if (draining) drainSet.add(id);
  else drainSet.delete(id);
  saveDrains();
  return { id, draining: drainSet.has(id) };
}

export function sanitizeNodeId(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
}

export function normalizeClis(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item === "string") {
      const id = item.trim();
      if (id) out.push({ id: id.slice(0, 40), available: true, path: null, version: null, outputFormat: null });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const id = String(item.id || "").trim();
    if (!id) continue;
    out.push({
      id: id.slice(0, 40),
      available: item.available !== false,
      path: item.path ? String(item.path).slice(0, 300) : null,
      version: item.version ? String(item.version).slice(0, 160) : null,
      outputFormat: item.outputFormat ? String(item.outputFormat).slice(0, 40) : null,
    });
  }
  return out.slice(0, 20);
}

export function normalizeRepos(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const repoPath = String(item.path || "").slice(0, 500);
    if (!repoPath) continue;
    const base = repoPath.split(/[\\/]/).filter(Boolean).pop() || repoPath;
    out.push({
      name: String(item.name || base).slice(0, 120),
      path: repoPath,
      currentBranch: item.currentBranch ? String(item.currentBranch).slice(0, 120) : null,
    });
  }
  return out.slice(0, 40);
}

function normalizeTags(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const tag of value) {
    const text = String(tag || "").trim().slice(0, 40);
    if (text && !out.includes(text)) out.push(text);
  }
  return out.slice(0, 12);
}

function inflightSet(nodeId) {
  let set = inflight.get(nodeId);
  if (!set) {
    set = new Set();
    inflight.set(nodeId, set);
  }
  return set;
}

export function reserveRun(nodeId, runId) {
  if (!nodeId || !runId) return;
  inflightSet(nodeId).add(String(runId));
}

export function releaseRun(nodeId, runId) {
  inflight.get(nodeId)?.delete(String(runId));
}

function activeCount(nodeId, reported) {
  const pending = inflight.get(nodeId)?.size || 0;
  if (nodeId === "local") return pending;
  return Math.max(Number(reported) || 0, pending);
}

function metricFields(src) {
  const metrics = src && typeof src === "object" ? src : {};
  return {
    cpuPercent: asPercent(metrics.cpuPercent),
    loadAvg: normalizeLoadAvg(metrics.loadAvg),
    memUsedGb: asGb(metrics.memUsedGb),
    memTotalGb: asGb(metrics.memTotalGb),
  };
}

function hubNode() {
  const facts = hostFacts();
  const metrics = hostMetrics();
  return {
    id: "local",
    name: "Local (Hub)",
    hostname: facts.hostname,
    os: facts.os,
    cpus: facts.cpus,
    memGb: facts.memGb,
    status: "online",
    lastHeartbeatAt: nowIso(),
    clis: hubInventory.clis,
    repos: hubInventory.repos,
    maxSlots: localMaxSlots(),
    activeRuns: activeCount("local", 0),
    tags: ["builtin", "hub"],
    cpuPercent: metrics.cpuPercent,
    loadAvg: metrics.loadAvg,
    memUsedGb: metrics.memUsedGb,
    memTotalGb: metrics.memTotalGb,
    draining: skipDraining("local"),
  };
}

function publicRemote(node) {
  return {
    id: node.id,
    name: node.name,
    hostname: node.hostname,
    os: node.os,
    cpus: node.cpus,
    memGb: node.memGb,
    status: node.status === "online" ? "online" : "offline",
    lastHeartbeatAt: node.lastHeartbeatAt,
    clis: Array.isArray(node.clis) ? node.clis : [],
    repos: Array.isArray(node.repos) ? node.repos : [],
    maxSlots: node.maxSlots,
    activeRuns: activeCount(node.id, node.reportedActiveRuns),
    tags: Array.isArray(node.tags) ? node.tags : [],
    cpuPercent: node.cpuPercent ?? null,
    loadAvg: node.loadAvg ?? null,
    memUsedGb: node.memUsedGb ?? null,
    memTotalGb: node.memTotalGb ?? null,
    draining: skipDraining(node.id),
  };
}

export function listNodes() {
  const remotes = [...nodes.values()].map(publicRemote).sort((a, b) => a.id.localeCompare(b.id));
  return [hubNode(), ...remotes];
}

function findBySocket(socket) {
  for (const node of nodes.values()) if (node.socket === socket) return node;
  return null;
}

function hasNodeHandlers(nodeId) {
  for (const handler of handlers.values()) {
    if (handler.nodeId === nodeId) return true;
  }
  return false;
}

function clearDisconnectTimer(node) {
  if (node?.disconnectTimer) {
    clearTimeout(node.disconnectTimer);
    node.disconnectTimer = null;
  }
}

export function isNodeOnline(nodeId) {
  const id = sanitizeNodeId(nodeId);
  if (!id || id === "local") return true;
  const node = nodes.get(id);
  return Boolean(node && node.status === "online" && node.socket && node.socket.readyState === 1);
}

function canReclaimNode(existing, incoming, socket) {
  if (!existing) return true;
  if (!existing.socket || existing.socket === socket || existing.socket.readyState !== 1) return true;
  if (existing.status !== "online") return true;
  const lastAt = Date.parse(existing.lastHeartbeatAt || "");
  if (!Number.isFinite(lastAt) || Date.now() - lastAt > HEARTBEAT_TIMEOUT_MS / 2) return true;
  const incomingHost = String(incoming?.hostname || "").trim().toLowerCase();
  const existingHost = String(existing.hostname || "").trim().toLowerCase();
  if (incomingHost && existingHost && incomingHost === existingHost) return true;
  return false;
}

function idTaken(id, socket, incoming) {
  if (!id || RESERVED_IDS.has(id)) return true;
  const existing = nodes.get(id);
  if (!existing) return false;
  return !canReclaimNode(existing, incoming, socket);
}

function allocateId(requested, socket, incoming) {
  let id = sanitizeNodeId(requested);
  if (idTaken(id, socket, incoming)) {
    do {
      id = "node-" + crypto.randomBytes(4).toString("hex");
    } while (idTaken(id, socket, null));
  }
  return id;
}

function fieldsFromNode(payload) {
  const facts = hostFacts();
  const src = payload && typeof payload === "object" ? payload : {};
  return {
    name: String(src.name || facts.hostname || "worker").trim().slice(0, 80) || "worker",
    hostname: String(src.hostname || facts.hostname).trim().slice(0, 120) || facts.hostname,
    os: String(src.os || facts.os).trim().slice(0, 160) || facts.os,
    cpus: asInt(src.cpus, facts.cpus, 1, 1024),
    memGb: asMem(src.memGb, facts.memGb),
    clis: normalizeClis(src.clis),
    repos: normalizeRepos(src.repos),
    maxSlots: asInt(src.maxSlots, facts.cpus, 1, 256),
    reportedActiveRuns: asInt(src.activeRuns, 0, 0, 100000),
    tags: normalizeTags(src.tags),
    ...metricFields(src),
  };
}

function failNodeRuns(nodeId, error) {
  for (const [runId, handler] of [...handlers.entries()]) {
    if (handler.nodeId !== nodeId) continue;
    handlers.delete(runId);
    try { handler.onDisconnect?.(error); }
    catch { /* the runner records the failure */ }
  }
}

function closeSocket(socket) {
  if (!socket) return;
  try {
    if (socket.readyState === 1) socket.terminate();
  } catch { /* already closing */ }
}

export function sweepHeartbeats(now = Date.now()) {
  for (const node of nodes.values()) {
    if (node.status !== "online") continue;
    const at = Date.parse(node.lastHeartbeatAt || "");
    if (!Number.isFinite(at) || now - at > HEARTBEAT_TIMEOUT_MS) {
      clearDisconnectTimer(node);
      const sock = node.socket;
      node.socket = null;
      node.status = "offline";
      failNodeRuns(node.id, "heartbeat timeout");
      closeSocket(sock);
    }
  }
}

// auto: local while it has a free slot, otherwise the online remote with the
// most free slots. Draining nodes are skipped. When every non-draining node is
// full, local still accepts the run unless local itself is draining. A specific
// unknown or offline id returns { error: "node_offline" }. A specific draining
// id, or auto with nowhere left to run, returns { error: "worker_draining" }.
export function selectTarget(targetNode) {
  const raw = String(targetNode == null ? "" : targetNode).trim();
  const requested = raw === "" ? "auto" : sanitizeNodeId(raw);
  if (requested === "auto") {
    const local = hubNode();
    if (!skipDraining("local") && local.activeRuns < local.maxSlots) return { mode: "local", nodeId: "local" };
    const ranked = [];
    for (const node of nodes.values()) {
      if (skipDraining(node.id)) continue;
      if (node.status !== "online" || !node.socket || node.socket.readyState !== 1) continue;
      const view = publicRemote(node);
      const free = view.maxSlots - view.activeRuns;
      if (free > 0) ranked.push({ id: node.id, free });
    }
    ranked.sort((a, b) => b.free - a.free || a.id.localeCompare(b.id));
    if (ranked.length) return { mode: "remote", nodeId: ranked[0].id };
    if (!skipDraining("local")) return { mode: "local", nodeId: "local" };
    return { error: "worker_draining" };
  }
  if (requested === "local") {
    if (skipDraining("local")) return { error: "worker_draining" };
    return { mode: "local", nodeId: "local" };
  }
  const node = nodes.get(requested);
  if (!node || node.status !== "online" || !node.socket || node.socket.readyState !== 1) {
    return { error: "node_offline" };
  }
  if (skipDraining(node.id)) return { error: "worker_draining" };
  return { mode: "remote", nodeId: node.id };
}

export function sendToNode(nodeId, message) {
  const node = nodes.get(nodeId);
  if (!node?.socket || node.socket.readyState !== 1) return false;
  try {
    node.socket.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

export function bindRun(runId, handler) {
  if (!runId || !handler) return () => {};
  const id = String(runId);
  handlers.set(id, handler);
  return () => {
    if (handlers.get(id) === handler) handlers.delete(id);
  };
}

function send(ws, message) {
  if (!ws || ws.readyState !== 1) return;
  try { ws.send(JSON.stringify(message)); } catch { /* the worker reconnects */ }
}

function onRegister(ws, msg) {
  if (!msg.node || typeof msg.node !== "object" || Array.isArray(msg.node)) {
    send(ws, { type: "register.error", error: "node required" });
    return;
  }
  const id = allocateId(msg.node.id, ws, msg.node);
  const prev = nodes.get(id);
  if (prev) clearDisconnectTimer(prev);
  if (prev?.socket && prev.socket !== ws) {
    const old = prev.socket;
    prev.socket = null;
    // Reconnect of the same node replaces the stale/zombie socket while keeping
    // live run handlers attached so buffered run.log / run.done frames flush cleanly.
    closeSocket(old);
  }
  const node = {
    ...fieldsFromNode(msg.node),
    id,
    socket: ws,
    status: "online",
    lastHeartbeatAt: nowIso(),
    disconnectTimer: null,
  };
  nodes.set(id, node);
  send(ws, { type: "register.ok", id });
}

function applyMetrics(node, msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.cpuPercent != null) node.cpuPercent = asPercent(msg.cpuPercent);
  if (msg.loadAvg != null) node.loadAvg = normalizeLoadAvg(msg.loadAvg);
  if (msg.memUsedGb != null) node.memUsedGb = asGb(msg.memUsedGb);
  if (msg.memTotalGb != null) node.memTotalGb = asGb(msg.memTotalGb);
}

function applyRepos(node, repos, at) {
  if (repos == null) return;
  const stamp = Number(at);
  const when = Number.isFinite(stamp) ? stamp : Date.now();
  if (node.reposAt && when < node.reposAt) return;
  node.repos = normalizeRepos(repos);
  node.reposAt = when;
}

function resolveRepoWaiters(nodeId, repos) {
  const list = repoWaiters.get(nodeId);
  if (!list) return;
  repoWaiters.delete(nodeId);
  for (const fn of list) {
    try { fn(repos); } catch { /* the HTTP handler already timed out */ }
  }
}

function onHeartbeat(ws, msg) {
  const node = findBySocket(ws);
  if (!node) return;
  node.lastHeartbeatAt = nowIso();
  node.status = "online";
  if (msg.activeRuns != null) node.reportedActiveRuns = asInt(msg.activeRuns, node.reportedActiveRuns || 0, 0, 100000);
  if (msg.maxSlots != null) node.maxSlots = asInt(msg.maxSlots, node.maxSlots, 1, 256);
  if (msg.clis != null) node.clis = normalizeClis(msg.clis);
  applyRepos(node, msg.repos, msg.reposAt);
  applyMetrics(node, msg);
}

function onRepos(ws, msg) {
  const node = findBySocket(ws);
  if (!node) return;
  applyRepos(node, msg.repos, msg.reposAt);
  resolveRepoWaiters(node.id, node.repos);
}

function onDiffResult(msg) {
  const runId = msg.runId ? String(msg.runId) : "";
  if (!runId) return;
  const list = diffWaiters.get(runId);
  if (!list) return;
  for (const fn of [...list]) {
    try { fn(msg); } catch { /* the caller already moved on */ }
  }
}

function onRunMessage(msg) {
  const runId = msg.runId ? String(msg.runId) : "";
  if (!runId) return;
  const handler = handlers.get(runId);
  if (!handler) return;
  if (msg.type === "run.started") handler.onStarted?.(msg);
  else if (msg.type === "run.log") handler.onLog?.(msg);
  else if (msg.type === "run.usage") handler.onUsage?.(msg);
  else if (msg.type === "run.done") {
    handlers.delete(runId);
    handler.onDone?.(msg);
  }
}

export function acceptWorkerConnection(ws) {
  ws.on("error", () => { /* never log: the error can echo a URL that carries a token */ });
  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "register") onRegister(ws, msg);
    else if (msg.type === "heartbeat") onHeartbeat(ws, msg);
    else if (msg.type === "repos") onRepos(ws, msg);
    else if (msg.type === "run.diff.result") onDiffResult(msg);
    else if (msg.type === "run.started" || msg.type === "run.log" || msg.type === "run.usage" || msg.type === "run.done") onRunMessage(msg);
  });
  ws.on("close", () => {
    const node = findBySocket(ws);
    if (!node) return;
    node.socket = null;
    node.status = "offline";
    clearDisconnectTimer(node);
    if (!hasNodeHandlers(node.id)) return;
    // Give the worker a grace window to reconnect and flush its buffered frames.
    node.disconnectTimer = setTimeout(() => {
      node.disconnectTimer = null;
      if (node.socket && node.socket.readyState === 1) return;
      failNodeRuns(node.id, "worker disconnected");
    }, DISCONNECT_GRACE_MS);
    node.disconnectTimer.unref?.();
  });
}

export function presentedWorkerToken(req, url) {
  const header = req?.headers?.authorization || "";
  if (typeof header === "string" && header.length > 7 && header.slice(0, 7).toLowerCase() === "bearer ") {
    return header.slice(7).trim();
  }
  if (process.env.SWARM_ALLOW_WORKER_QUERY_TOKEN === "1") {
    const query = url?.searchParams?.get("token");
    return query ? String(query) : "";
  }
  return "";
}

export function workerAuthorized(req, url) {
  const expected = process.env.SWARM_WORKER_TOKEN || "";
  if (!expected) return false;
  const presented = presentedWorkerToken(req, url);
  if (!presented) return false;
  const left = Buffer.from(presented);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function handleWorkerUpgrade(req, socket, head, url, wss) {
  if (!url || url.pathname !== "/ws/worker") return false;
  if (!workerAuthorized(req, url)) {
    try { socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); } catch { /* already closed */ }
    socket.destroy();
    return true;
  }
  wss.handleUpgrade(req, socket, head, (client) => acceptWorkerConnection(client));
  return true;
}

export function connectCommandFor(req) {
  const proto = req?.protocol === "https" ? "wss" : "ws";
  const host = String(req?.get?.("host") || "localhost").replace(/[\r\n\s]/g, "") || "localhost";
  return "SWARM_URL=" + proto + "://" + host + "/ws/worker SWARM_WORKER_TOKEN=$SWARM_WORKER_TOKEN SWARM_REPOS_DIR=~/repos node worker/index.js";
}

export function refreshHubInventory(force = false) {
  if (!force && hubInventory.at && Date.now() - hubInventory.at < 30000) return Promise.resolve(hubInventory);
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const [clis, repos] = await Promise.all([
        detectClis().catch(() => []),
        discoverRepos().catch(() => []),
      ]);
      hubInventory = {
        clis: Array.isArray(clis) ? clis : [],
        repos: Array.isArray(repos) ? repos : [],
        at: Date.now(),
      };
    } catch {
      hubInventory = { clis: [], repos: [], at: Date.now() };
    } finally {
      refreshing = null;
    }
    return hubInventory;
  })();
  return refreshing;
}

export function removeNode(rawId) {
  const id = String(rawId || "").trim();
  if (!id || RESERVED_IDS.has(id)) {
    const e = new Error("built-in Local (Hub) node cannot be removed");
    e.status = 409;
    throw e;
  }
  const node = nodes.get(id);
  if (!node) {
    const e = new Error("worker node not found");
    e.status = 404;
    throw e;
  }
  if (node.status === "online" || activeCount(id, node.activeRuns) > 0) {
    const e = new Error("cannot remove an online or busy worker node");
    e.status = 409;
    throw e;
  }
  clearDisconnectTimer(node);
  nodes.delete(id);
  inflight.delete(id);
  ensureDrainsLoaded();
  if (drainSet.delete(id)) saveDrains();
  return { id };
}

function nodeIdOf(rawId) {
  const text = String(rawId || "").trim();
  if (!text) return "";
  if (text.toLowerCase() === "local") return "local";
  return sanitizeNodeId(text);
}

export function refreshNodeRepos(rawId) {
  const id = nodeIdOf(rawId);
  if (!id || id === "auto" || !knownNode(id)) {
    const e = new Error("worker node not found");
    e.status = 404;
    throw e;
  }
  if (id === "local") {
    return refreshHubInventory(true).then((inv) => ({ id, repos: normalizeRepos(inv?.repos) }));
  }
  const node = nodes.get(id);
  if (!node?.socket || node.socket.readyState !== 1) {
    const e = new Error("node_offline");
    e.status = 409;
    throw e;
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, repos) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const list = repoWaiters.get(id);
      if (list) {
        const idx = list.indexOf(onReposMsg);
        if (idx >= 0) list.splice(idx, 1);
        if (!list.length) repoWaiters.delete(id);
      }
      if (err) reject(err);
      else resolve({ id, repos: Array.isArray(repos) ? repos : [] });
    };
    const onReposMsg = (repos) => finish(null, repos);
    const timer = setTimeout(() => {
      const e = new Error("repos_refresh_timeout");
      e.status = 504;
      finish(e);
    }, 8000);
    const list = repoWaiters.get(id) || [];
    list.push(onReposMsg);
    repoWaiters.set(id, list);
    if (!sendToNode(id, { type: "repos.refresh" })) {
      const e = new Error("node_offline");
      e.status = 409;
      finish(e);
    }
  });
}

// Ask a connected worker for a live git diff of one run. Resolves null on timeout.
export function askRunDiff(nodeId, runId, timeoutMs = 2500) {
  const id = nodeId ? String(nodeId) : "";
  const rid = runId ? String(runId) : "";
  if (!id || !rid) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (msg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const list = diffWaiters.get(rid);
      if (list) {
        const idx = list.indexOf(onMsg);
        if (idx >= 0) list.splice(idx, 1);
        if (!list.length) diffWaiters.delete(rid);
      }
      resolve(msg || null);
    };
    const onMsg = (msg) => finish(msg);
    const timer = setTimeout(() => finish(null), timeoutMs);
    const list = diffWaiters.get(rid) || [];
    list.push(onMsg);
    diffWaiters.set(rid, list);
    if (!sendToNode(id, { type: "run.diff", runId: rid })) finish(null);
  });
}

export async function inventoryForList() {
  if (!hubInventory.at) await refreshHubInventory().catch(() => {});
  else refreshHubInventory().catch(() => {});
}


const sweepTimer = setInterval(() => sweepHeartbeats(), SWEEP_MS);
sweepTimer.unref?.();

// HTTP server, WebSocket fan-out, and the poll loop.
// server/index.js loads this module after the shell guard is installed.
import { resolveListen, resolveTrustProxy } from "./security/control-plane.js";
import express from "express";
import { compression } from "./security/compression.js";
import { slimState } from "./store/slim-state.js";
import { serializedSnapshot, stateMessage } from "./store/snapshot-json.js";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { appendSyncEvent, readSyncSince, syncHead } from "./store/sync-log.js";
import { PORT, POLL_MS, DASHBOARD_PASSWORD } from "./config.js";
import { pool, PAPERCLIP_API_KEY } from "./adapters/paperclip.js";
import { createDemoStore } from "./adapters/demo.js";
import { initRegistry, getActiveAdapter, getRegistry } from "./adapters/registry.js";
import { createTelegram } from "./adapters/telegram.js";
import { createMemory } from "./store/memory.js";
import { createRuntime } from "./store/runtime.js";
import { createControl } from "./routes/control.js";
import { mountRoutes } from "./routes/index.js";
import { snapshotTransaction } from "./routes/snapshot-sync.js";
import { createPlaybooks } from "./store/playbooks.js";
import { createMissions } from "./store/missions.js";
import { createMemoryScopes } from "./store/memory-scopes.js";
import { createMemoryRetro } from "./store/memory-retro.js";
import { createCheckSuggestions } from "./store/check-suggestions.js";
import { createTopologies } from "./store/topologies.js";
import { createRoles } from "./store/roles.js";
import { createProjects } from "./store/projects.js";
import { createTriggers } from "./store/triggers.js";
import { authed } from "./routes/auth.js";
import { createBudgetEnforcer } from "./store/budget-enforce.js";
import { handleWorkerUpgrade, refreshHubInventory, listNodes, setNodeDraining } from "./store/workers.js";
import { effectiveCompanyDailyBudget } from "./store/budgets.js";
import { DAILY_BUDGET_USD } from "./config.js";
import { openDatabase } from "./store/db.js";
import { startRetention } from "./store/retention.js";
import { createStabilityAlerts } from "./runtime/stability-alerts.js";

const listenPlan = resolveListen();
if (listenPlan.refuse) {
  console.error(listenPlan.reason);
  process.exit(1);
}

try {
  openDatabase();
} catch (err) {
  console.error(err && err.message ? err.message : err);
  process.exit(1);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const memory = createMemory();
const demoStore = createDemoStore();
initRegistry({ demoStore, memory });
const runtime = createRuntime(memory, demoStore);
const playbooks = createPlaybooks({ memory, refresh: (b) => runtime.refresh(b) });
runtime.setPlaybooks(playbooks);
const memoryScopes = createMemoryScopes();
const topologies = createTopologies();
const roles = createRoles({ memoryScopes });
roles.migrate({ topologies, localCli: getRegistry().local, memoryScopes });
const projects = createProjects({ memoryScopes, topologies });
getRegistry().local?.setProjects?.(projects);
const memoryRetro = createMemoryRetro({ memoryScopes, projects });
const checkSuggestions = createCheckSuggestions({ memoryScopes, projects });
const missions = createMissions({ memory, refresh: (b) => runtime.refresh(b), topologies, memoryScopes, memoryRetro, projects, checkSuggestions, roles });
projects.setMissions(missions);
playbooks.setMissions?.(missions);
playbooks.setProjects?.(projects);
playbooks.setMemoryScopes?.(memoryScopes);
memoryScopes.setMissions(missions);
memory.listCommentNodes = listNodes;
const triggers = createTriggers({ memory, missions, playbooks, projects });
missions.setTriggers?.(triggers);
playbooks.setTriggers?.(triggers);
runtime.setMissions(missions);
runtime.setCheckSuggestions(checkSuggestions);
runtime.setTriggers(triggers);
triggers.setApprovalHooks({ onChange: () => { runtime.refresh(true).catch(() => {}); } });
runtime.setEnforcer(createBudgetEnforcer({ memory, demoStore, refresh: (b) => runtime.refresh(b) }));
const control = createControl({ memory, demoStore, refresh: (broadcast) => runtime.refresh(broadcast) });

const app = express();
app.disable("x-powered-by");
app.use(compression());
app.set("trust proxy", resolveTrustProxy());
const jsonParser = express.json({ limit: "256kb" });
// Artifact uploads (multipart / base64 up to the artifact cap) read their own raw body.
app.use((req, res, next) => {
  if (req.method === "POST" && /^\/api\/missions\/[^/]+\/artifacts\/?$/.test(req.path)) return next();
  if (req.method === "POST" && /^\/api\/hooks\/[^/]+\/?$/.test(req.path)) return next();
  return jsonParser(req, res, next);
});
// Record successful API mutations that have no broadcast of their own
// (projects, memory, artifacts, worker nodes, topologies, budgets, approvals).
const MUTATION_ENTITIES = [
  [/^\/api\/missions\/[^/]+\/artifacts/, "artifact"],
  [/^\/api\/missions/, "mission"],
  [/^\/api\/projects/, "project"],
  [/^\/api\/memory-scopes\/retro/, "approval"],
  [/^\/api\/memory-checks/, "approval"],
  [/^\/api\/memory/, "memory"],
  [/^\/api\/workers/, "workers"],
  [/^\/api\/topologies/, "topology"],
  [/^\/api\/roles/, "role"],
  [/^\/api\/budgets/, "budget"],
  [/^\/api\/playbooks/, "playbook"],
  [/^\/api\/playbook-runs/, "playbook_run"],
  [/^\/api\/pipelines?/, "pipeline"],
  [/^\/api\/onboarding/, "onboarding"],
  [/^\/api\/telegram\/(?!webhook)/, "telegram"],
];
app.use("/api", (req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
  const full = "/api" + req.path;
  const hit = MUTATION_ENTITIES.find(([rx]) => rx.test(full));
  if (!hit) return next();
  res.on("finish", () => {
    if (res.statusCode >= 400) return;
    // Missions and playbook runs already journal their own broadcasts.
    if (hit[1] === "mission" && !full.includes("/artifacts")) return;
    if (hit[1] === "playbook_run" || hit[1] === "playbook") return;
    try {
      const ev = appendSyncEvent({ type: "changed", entity: hit[1], entityId: null, data: { method: req.method } });
      const s = JSON.stringify({ ...ev, type: "sync", eventType: ev.type });
      for (const c of wss.clients) if (c.readyState === 1) c.send(s);
    } catch (e) {
      console.warn("sync log: " + (e?.message || e));
    }
  });
  next();
});

mountRoutes(app, { memory, demoStore, runtime, control, playbooks, missions, memoryScopes, memoryRetro, topologies, roles, projects, triggers, checkSuggestions });
// The removed /healthz must not fall through to the SPA (which would answer 200 with HTML).
app.all(/^\/healthz\/?$/i, (_req, res) => res.status(404).type("text/plain").send("Not found"));
const dist = path.join(__dirname, "..", "web", "dist");
app.use(express.static(dist, { index: "index.html", maxAge: "1h" }));
app.get(/^(?!\/(api|ws)).*/, (_req, res) => res.sendFile(path.join(dist, "index.html")));

const server = http.createServer(app);
// Dashboard sockets carry the slim snapshot; compress large frames (state) per message.
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: { threshold: 1024, zlibDeflateOptions: { level: 6 }, serverNoContextTakeover: true, clientNoContextTakeover: true } });
const workerWss = new WebSocketServer({ noServer: true });
memory.wss = wss;

// Journal a state change that has no broadcast of its own and notify clients.
function journalChange(entity) {
  try {
    const ev = appendSyncEvent({ type: "changed", entity, entityId: null, data: null });
    const s = JSON.stringify({ ...ev, type: "sync", eventType: ev.type });
    for (const c of wss.clients) if (c.readyState === 1) c.send(s);
  } catch (e) {
    console.warn("sync log: " + (e?.message || e));
  }
}

// Map a broadcast to the sync-log entity it describes. Log lines are streamed
// only (they are not state snapshots), so they are not journaled.
function syncDescriptor(msg) {
  const t = msg?.type;
  if (t === "mission") return { entity: "mission", entityId: msg.mission?.id || null, data: msg.mission ? { status: msg.mission.status || null } : null };
  if (t === "mission_deleted") return { entity: "mission", entityId: msg.id || null, data: { deleted: true } };
  if (t === "missions_cleared") return { entity: "mission", entityId: null, data: { cleared: true, removed: msg.removed ?? null } };
  if (t === "playbook_run") return { entity: "playbook_run", entityId: msg.run?.id || null, data: null };
  if (t === "playbook_run_deleted") return { entity: "playbook_run", entityId: msg.id || null, data: { deleted: true } };
  if (t === "playbook_runs_cleared") return { entity: "playbook_run", entityId: null, data: { cleared: true } };
  if (t === "playbooks") return { entity: "playbook", entityId: null, data: null };
  if (t === "trigger") return { entity: "trigger", entityId: msg.trigger?.id || null, data: null };
  if (t === "trigger_deleted") return { entity: "trigger", entityId: msg.id || null, data: { deleted: true } };
  if (t === "trigger_run") return { entity: "trigger", entityId: msg.run?.triggerId || null, data: { runId: msg.run?.id || null } };
  if (t === "triggers_settings") return { entity: "trigger", entityId: null, data: { paused: Boolean(msg.paused) } };
  if (t === "state") return { entity: "state", entityId: null, data: null };
  if (t === "workers") return { entity: "workers", entityId: null, data: null };
  if (typeof t === "string" && /^(project|memory|artifact|approval|pipeline|topology|budget)/.test(t)) return { entity: t.split("_")[0], entityId: msg.id || null, data: null };
  return null;
}

function sendAll(msg) {
  const stateSource = msg && msg.type === "state" && msg.state ? msg.state : null;
  const cached = stateSource && memory.snapshotCache?.state === stateSource;
  if (stateSource && !cached) msg = { ...msg, state: slimState(stateSource) };
  let out = msg;
  if (msg && msg.type !== "logs" && msg.seq == null) {
    const d = syncDescriptor(msg);
    if (d) {
      try {
        const ev = appendSyncEvent({ type: msg.type, ...d });
        out = { ...msg, seq: ev.seq };
      } catch (e) {
        console.warn("sync log: " + (e?.message || e));
      }
    }
  }
  const s = cached ? stateMessage(memory, out, stateSource) : JSON.stringify(out);
  for (const c of wss.clients) if (c.readyState === 1) c.send(s);
}
memory.sendAll = sendAll;

// Worker nodes change outside HTTP broadcasts (connect, heartbeat timeout,
// drain). Journal a workers event when the node list actually changes.
let nodesSig = null;
setInterval(() => {
  try {
    // Ignore volatile metrics (heartbeat time, CPU, load, memory): only
    // structural changes (nodes, status, runs, repos, CLIs, draining) count.
    const nodes = listNodes().map((n) => ({
      id: n.id, status: n.status, activeRuns: n.activeRuns, draining: n.draining, maxSlots: n.maxSlots,
      repos: n.repos, clis: (n.clis || []).map((c) => c.id + ":" + c.available), name: n.name, tags: n.tags,
    }));
    const sig = JSON.stringify(nodes);
    if (nodesSig == null) { nodesSig = sig; return; }
    if (sig === nodesSig) return;
    nodesSig = sig;
    const ev = appendSyncEvent({ type: "workers", entity: "workers", entityId: null, data: null });
    const s = JSON.stringify({ ...ev, type: "sync", eventType: ev.type });
    for (const c of wss.clients) if (c.readyState === 1) c.send(s);
  } catch { /* ignore */ }
}, 5000).unref();

server.on("upgrade", (req, socket, head) => {
  let url;
  try { url = new URL(req.url || "/", "http://127.0.0.1"); }
  catch { socket.destroy(); return; }
  if (handleWorkerUpgrade(req, socket, head, url, workerWss)) return;
  if (url.pathname !== "/ws") return socket.destroy();
  if (!authed(req)) { socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});

wss.on("connection", async (ws) => {
  if (!memory.state) await runtime.refresh(false);
  const initial = snapshotTransaction(() => ({ seq: syncHead(), json: serializedSnapshot(memory, memory.state, true).json }));
  try { ws.send(JSON.stringify({ type: "sync_hello", seq: initial.seq })); } catch {}
  ws.send('{"type":"state","state":' + initial.json + ',"syncSeq":' + JSON.stringify(initial.seq) + '}');
  ws.isAlive = true;
  ws.sub = null;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg && msg.type === "subscribe") ws.sub = { agentId: msg.agentId ? String(msg.agentId) : null };
  });
});

setInterval(() => {
  for (const c of wss.clients) {
    if (!c.isAlive) { c.terminate(); continue; }
    c.isAlive = false;
    c.ping();
  }
}, 30000).unref();
setInterval(() => runtime.refresh(true), POLL_MS);

memory.telegram = createTelegram({
  onManagedChange: () => journalChange("telegram"),
  getState: () => memory.state,
  exec: (action, arg) => control.executeExternal(action, arg),
  playbooks,
  missions,
  projects,
  triggers,
  nodes: { list: listNodes, setDraining: setNodeDraining },
  budgets: { effective: () => effectiveCompanyDailyBudget(DAILY_BUDGET_USD) },
});
memory.telegram.start();
// Check suggestions from repeated review rejections appear in the Telegram Approvals screen.
if (memory.telegram.registerApprovalSource && memory.telegram.sourceButton) {
  const sb = memory.telegram.sourceButton;
  memory.telegram.registerApprovalSource({
    id: "checksug",
    label: "☑️ Check suggestions",
    list: () => checkSuggestions.list({ status: "pending" }).map((x) => ({
      id: x.id,
      title: "→ " + (x.targetScopeName || x.targetScopeId) + " · " + x.reasonLabel,
      detail: x.text,
    })),
    actions: (it) => [sb("checksug", "a", "✅ Add check", it.id), sb("checksug", "r", "❌ Reject", it.id)],
    onAction: (action, id) => {
      if (action === "a") { checkSuggestions.accept(id, { actor: "telegram" }); return "Check added"; }
      if (action === "r") { checkSuggestions.reject(id, { actor: "telegram" }); return "Rejected"; }
      return null;
    },
  });
}

// Trigger runs waiting for approval appear in the Telegram Approvals screen and get a card with Approve / Reject.
if (memory.telegram.registerApprovalSource && memory.telegram.sourceButton) {
  const sb = memory.telegram.sourceButton;
  memory.telegram.registerApprovalSource({
    id: "trgapproval",
    label: "Trigger approvals",
    list: () => triggers.listPendingApprovals().map((r) => ({
      id: r.triggerId + ":" + r.id,
      title: r.triggerName + (r.title ? " · " + r.title : ""),
      detail: r.summary,
    })),
    actions: (it) => [sb("trgapproval", "a", "✅ Approve", it.id), sb("trgapproval", "r", "❌ Reject", it.id)],
    onAction: (action, id) => {
      const cut = String(id).indexOf(":");
      const triggerId = String(id).slice(0, cut);
      const runId = String(id).slice(cut + 1);
      if (action === "a") { triggers.approveRun(triggerId, runId, { actor: "telegram" }); return "Approved"; }
      if (action === "r") { triggers.rejectRun(triggerId, runId, { actor: "telegram" }); return "Rejected"; }
      return null;
    },
  });
}
triggers.setApprovalHooks({
  notifier: {
    pending: (trigger, run) => { memory.telegram.onTriggerApproval?.(trigger, run)?.catch?.(() => {}); },
  },
});

// Retro proposals from Memory v1 appear in the Telegram Approvals screen.
if (memory.telegram.registerApprovalSource && memory.telegram.sourceButton) {
  const sb = memory.telegram.sourceButton;
  memory.telegram.registerApprovalSource({
    id: "retro",
    label: "Retro proposals",
    list: () => memoryRetro.list({ status: "pending" }).map((p) => ({
      id: p.id,
      title: p.op + " · " + (p.targetScopeName || p.targetScopeId) + (p.key ? " · " + p.key : ""),
      detail: p.text,
    })),
    actions: (it) => [sb("retro", "a", "✅ Apply", it.id), sb("retro", "r", "❌ Reject", it.id)],
    onAction: (action, id) => {
      if (action === "a") { memoryRetro.approve(id, { actor: "telegram" }); return "Applied"; }
      if (action === "r") { memoryRetro.reject(id, { actor: "telegram" }); return "Rejected"; }
      return null;
    },
  });
}

server.listen(PORT, listenPlan.host, () => console.log("swarm-dashboard listening on " + listenPlan.host + ":" + PORT + " (db=" + Boolean(pool) + ", control=" + Boolean(PAPERCLIP_API_KEY) + ", auth=" + Boolean(DASHBOARD_PASSWORD) + ", adapter=" + getActiveAdapter().id + ", workers=" + Boolean(process.env.SWARM_WORKER_TOKEN) + ")"));
refreshHubInventory().catch(() => {});
runtime.refresh(false);
playbooks.boot();
missions.boot();
triggers.boot();
startRetention({ missions, playbooks, local: getRegistry().local });
createStabilityAlerts({ telegram: memory.telegram, missions, playbooks, local: getRegistry().local, triggers }).start();

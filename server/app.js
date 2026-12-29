// HTTP server, WebSocket fan-out, and the poll loop.
// server/index.js loads this module after the shell guard is installed.
import { resolveListen } from "./security/control-plane.js";
import express from "express";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { PORT, POLL_MS, DASHBOARD_PASSWORD } from "./config.js";
import { pool, PAPERCLIP_API_KEY } from "./adapters/paperclip.js";
import { createDemoStore } from "./adapters/demo.js";
import { initRegistry, getActiveAdapter, getRegistry } from "./adapters/registry.js";
import { createTelegram } from "./adapters/telegram.js";
import { createMemory } from "./store/memory.js";
import { createRuntime } from "./store/runtime.js";
import { createControl } from "./routes/control.js";
import { mountRoutes } from "./routes/index.js";
import { createPlaybooks } from "./store/playbooks.js";
import { createMissions } from "./store/missions.js";
import { createMemoryScopes } from "./store/memory-scopes.js";
import { createMemoryRetro } from "./store/memory-retro.js";
import { createTopologies } from "./store/topologies.js";
import { createProjects } from "./store/projects.js";
import { authed } from "./routes/auth.js";
import { createBudgetEnforcer } from "./store/budget-enforce.js";
import { handleWorkerUpgrade, refreshHubInventory, listNodes, setNodeDraining } from "./store/workers.js";
import { effectiveCompanyDailyBudget } from "./store/budgets.js";
import { DAILY_BUDGET_USD } from "./config.js";
import { openDatabase } from "./store/db.js";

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
const projects = createProjects({ memoryScopes, topologies });
getRegistry().local?.setProjects?.(projects);
const memoryRetro = createMemoryRetro({ memoryScopes, projects });
const missions = createMissions({ memory, refresh: (b) => runtime.refresh(b), topologies, memoryScopes, memoryRetro, projects });
projects.setMissions(missions);
playbooks.setMissions?.(missions);
playbooks.setProjects?.(projects);
memoryScopes.setMissions(missions);
runtime.setMissions(missions);
runtime.setEnforcer(createBudgetEnforcer({ memory, demoStore, refresh: (b) => runtime.refresh(b) }));
const control = createControl({ memory, demoStore, refresh: (broadcast) => runtime.refresh(broadcast) });

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
const jsonParser = express.json({ limit: "256kb" });
// Artifact uploads (multipart / base64 up to the artifact cap) read their own raw body.
app.use((req, res, next) => {
  if (req.method === "POST" && /^\/api\/missions\/[^/]+\/artifacts\/?$/.test(req.path)) return next();
  return jsonParser(req, res, next);
});
mountRoutes(app, { memory, demoStore, runtime, control, playbooks, missions, memoryScopes, memoryRetro, topologies, projects });

const dist = path.join(__dirname, "..", "web", "dist");
app.use(express.static(dist, { index: "index.html", maxAge: "1h" }));
app.get(/^(?!\/(api|ws|healthz)).*/, (_req, res) => res.sendFile(path.join(dist, "index.html")));

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
const workerWss = new WebSocketServer({ noServer: true });
memory.wss = wss;

function sendAll(msg) {
  const s = JSON.stringify(msg);
  for (const c of wss.clients) if (c.readyState === 1) c.send(s);
}
memory.sendAll = sendAll;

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
  ws.send(JSON.stringify({ type: "state", state: memory.state }));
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
  getState: () => memory.state,
  exec: (action, arg) => control.executeExternal(action, arg),
  playbooks,
  missions,
  projects,
  nodes: { list: listNodes, setDraining: setNodeDraining },
  budgets: { effective: () => effectiveCompanyDailyBudget(DAILY_BUDGET_USD) },
});
memory.telegram.start();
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

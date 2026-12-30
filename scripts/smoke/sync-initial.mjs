#!/usr/bin/env node
// Initial sync: the client starts at the cursor carried by its REST snapshots
// and catches up the changes committed before the first WebSocket hello.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on("error", reject);
  });
}

async function startServer(dir) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, "server", "index.js")], {
    cwd: root,
    env: { ...process.env, SWARM_DATA_DIR: dir, DASHBOARD_PASSWORD: "smoke-pass", PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "test", SWARM_ADAPTER: "local", SWARM_SYNC_RETENTION: "100" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) throw new Error("server exited " + child.exitCode + ": " + log);
    try { if ((await fetch("http://127.0.0.1:" + port + "/api/health")).ok) return { child, port }; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill("SIGKILL");
  throw new Error("server did not become healthy: " + log);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-sync-initial-"));
const realFetch = globalThis.fetch;
let server;
let ws;
try {
  server = await startServer(tmp);
  const base = "http://127.0.0.1:" + server.port;
  const login = await realFetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "smoke-pass" }) });
  assert.equal(login.status, 200);
  const cookie = String(login.headers.get("set-cookie") || "").split(";")[0];
  const post = async (p, body) => {
    const r = await realFetch(base + p, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.ok(r.ok, p + " -> " + r.status);
    return r.json();
  };
  const get = async (p) => {
    const r = await realFetch(base + p, { headers: { cookie } });
    assert.equal(r.status, 200, p);
    return { seq: r.headers.get("x-sync-seq"), body: await r.json() };
  };

  // Earlier history must not be replayed on page load.
  const created = await post("/api/projects", { name: "initial sync project" });
  const projectId = created.project.id;

  const requests = [];
  globalThis.fetch = async (p, opts = {}) => {
    requests.push(String(p));
    return realFetch(new URL(p, base), { ...opts, headers: { ...opts.headers, cookie } });
  };

  let holdWorkers = null;
  const delayFetch = globalThis.fetch;
  globalThis.fetch = async (p, opts) => {
    const r = await delayFetch(p, opts);
    if (p === "/api/workers" && holdWorkers) await holdWorkers.promise;
    return r;
  };

  const client = await import("../../web/src/sync.js");
  const { api } = await import("../../web/src/api.js");
  const { onWsMessage } = await import("../../web/src/wsBus.js");
  const received = [];
  onWsMessage((m) => received.push(m));
  const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
  const eventRequests = () => requests.filter((p) => p.startsWith("/api/events"));

  const snapshot = await get("/api/projects");
  assert.notEqual(snapshot.seq, null, "snapshot carries X-Sync-Seq");
  const S = Number(snapshot.seq);
  assert.ok(S > 0, "history exists before the snapshot");

  for (const p of ["/api/state?slim=1", "/api/missions?includeArchived=1", "/api/playbooks", "/api/playbook-runs", "/api/projects", "/api/workers", "/api/topologies", "/api/memory-scopes"]) {
    const snap = await get(p);
    assert.equal(snap.seq, String(S), p + " carries the current sync head");
  }

  // The initial WebSocket state carries the same cursor.
  const { default: WebSocket } = await import("ws");
  ws = new WebSocket(base.replace("http", "ws") + "/ws", { headers: { cookie } });
  const wsMessages = await new Promise((resolve, reject) => {
    const list = [];
    ws.on("error", reject);
    ws.on("message", (raw) => {
      list.push(JSON.parse(String(raw)));
      if (list.some((m) => m.type === "state")) resolve(list);
    });
  });
  assert.equal(wsMessages[0].type, "sync_hello");
  assert.equal(wsMessages.find((m) => m.type === "state").syncSeq, S);
  ws.close();
  ws = null;

  // Hold one snapshot response to verify that hello waits for in-flight initial snapshots.
  let release;
  holdWorkers = { promise: new Promise((r) => { release = r; }) };
  const workers = api("/api/workers");
  await api("/api/projects");

  const update = await realFetch(base + "/api/projects/" + encodeURIComponent(projectId), {
    method: "PUT", headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ name: "changed before hello" }),
  });
  assert.equal(update.status, 200);
  const changed = await get("/api/projects");
  const head = Number(changed.seq);
  assert.ok(head > S, "change advanced the sync head");
  await api("/api/playbooks"); // a newer snapshot must not move the cursor past S

  client.noteWsMessage({ type: "sync_hello", seq: head });
  await tick();
  assert.deepEqual(eventRequests(), [], "hello waits for the pending initial snapshot");
  release();
  holdWorkers = null;
  await workers;
  await tick(150);

  assert.deepEqual(eventRequests(), ["/api/events?since=" + S], "one catch-up starts at the oldest snapshot");
  const replayed = received.filter((m) => m.type === "sync_replay");
  assert.ok(replayed.some((m) => m.entity === "project" && m.event.seq > S), "change before hello is replayed");
  assert.ok(replayed.every((m) => m.event.seq > S), "history before the snapshot is not replayed");
  assert.equal(client.getLastSeq(), head);

  // A snapshot that arrives after a newer live event causes that event to be redelivered.
  received.length = 0;
  const original = globalThis.fetch;
  let releaseLate;
  const lateGate = new Promise((r) => { releaseLate = r; });
  let captured;
  const capturedPromise = new Promise((r) => { captured = r; });
  globalThis.fetch = async (p, opts) => {
    const r = await original(p, opts);
    if (p === "/api/projects") { captured(); await lateGate; }
    return r;
  };
  const late = api("/api/projects");
  await capturedPromise;
  await post("/api/projects", { name: "changed while fetching" });
  const after = await get("/api/events?since=" + head);
  for (const ev of after.body.events) client.noteWsMessage({ ...ev, type: "sync", eventType: ev.type });
  releaseLate();
  await late;
  await tick();
  assert.ok(received.some((m) => m.type === "sync_replay" && m.entity === "project"), "late stale snapshot is invalidated");
  globalThis.fetch = original;

  // Retention reset is still forwarded to views.
  received.length = 0;
  globalThis.fetch = async (p, opts) => {
    if (String(p).startsWith("/api/events")) {
      return new Response(JSON.stringify({ reset: true, seq: head + 10, events: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return original(p, opts);
  };
  client.noteWsMessage({ type: "sync_hello", seq: head + 10 });
  await client.catchUp();
  assert.ok(received.some((m) => m.type === "sync_reset" && m.seq === head + 10), "reset is handled");

  // A fresh client whose hello arrives before any snapshot waits for that snapshot.
  const early = await import("../../web/src/sync.js?early-hello");
  globalThis.fetch = original;
  const current = Number((await get("/api/projects")).seq);
  const before = eventRequests().length;
  early.noteWsMessage({ type: "sync_hello", seq: current });
  early.noteWsMessage({ type: "state", state: {}, syncSeq: current });
  early.noteWsMessage({ type: "sync", seq: current + 1, entity: "project" });
  assert.equal(early.getLastSeq(), 0, "live event does not initialize the cursor before catch-up");
  await tick(150);
  assert.deepEqual(eventRequests().slice(before), ["/api/events?since=" + current], "WebSocket snapshot also initializes catch-up");

  const waiting = await import("../../web/src/sync.js?waiting-hello");
  const beforeWaiting = eventRequests().length;
  waiting.noteWsMessage({ type: "sync_hello", seq: current });
  await tick();
  assert.equal(eventRequests().length, beforeWaiting, "hello without a snapshot waits");
  await api("/api/state?slim=1");
  await tick(150);
  assert.deepEqual(eventRequests().slice(beforeWaiting), ["/api/events?since=" + current], "waiting hello catches up from the REST snapshot");

  console.log("sync-initial smoke: ok");
} finally {
  globalThis.fetch = realFetch;
  if (ws) ws.close();
  if (server) server.child.kill("SIGTERM");
  fs.rmSync(tmp, { recursive: true, force: true });
}

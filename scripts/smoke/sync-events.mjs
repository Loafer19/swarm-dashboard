#!/usr/bin/env node
// Sync log: seq is monotonic, GET /api/events?since=N returns missed events in
// order, and a `since` older than retention answers reset.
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
    env: { ...process.env, SWARM_DATA_DIR: dir, DASHBOARD_PASSWORD: "smoke-pass", PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "test", SWARM_ADAPTER: "local", SWARM_SYNC_RETENTION: "5" },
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-sync-events-"));
let server;
try {
  server = await startServer(tmp);
  const base = "http://127.0.0.1:" + server.port;
  const login = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "smoke-pass" }) });
  assert.equal(login.status, 200);
  const cookie = String(login.headers.get("set-cookie") || "").split(";")[0];
  const get = async (p) => { const r = await fetch(base + p, { headers: { cookie } }); return { status: r.status, body: await r.json() }; };
  const post = async (p, body) => { const r = await fetch(base + p, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

  assert.equal((await fetch(base + "/api/events?since=0")).status, 401, "events require auth");
  const head0 = (await get("/api/events")).body.seq;

  // Changes while a client is "offline".
  for (let i = 0; i < 3; i++) assert.equal((await post("/api/projects", { name: "sync " + i })).status, 200);
  const created = await post("/api/missions", { goal: "sync smoke mission", title: "sync smoke" });
  assert.ok(created.status === 200 || created.status === 201, "mission created " + created.status);
  const mid = created.body.mission.id;
  await post("/api/missions/" + mid + "/stop", {});

  const all = await get("/api/events?since=" + head0);
  assert.equal(all.status, 200);
  assert.equal(all.body.reset, false);
  const seqs = all.body.events.map((e) => e.seq);
  assert.ok(seqs.length >= 4, "events recorded: " + seqs.length);
  for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1], "seq strictly increasing");
  for (let i = 1; i < seqs.length; i++) assert.equal(seqs[i], seqs[i - 1] + 1, "seq has no holes");
  assert.ok(all.body.events.some((e) => e.entity === "project"), "project mutation journaled");
  assert.ok(all.body.events.some((e) => e.entity === "mission" && e.entityId === mid), "mission broadcast journaled");

  // Catch-up from the middle returns only later events, in order.
  const midSeq = seqs[1];
  const later = await get("/api/events?since=" + midSeq);
  assert.deepEqual(later.body.events.map((e) => e.seq), seqs.filter((s) => s > midSeq));
  const none = await get("/api/events?since=" + seqs[seqs.length - 1]);
  assert.deepEqual(none.body.events, []);
  assert.equal(none.body.reset, false);

  // Push past retention (5): enough project changes.
  for (let i = 0; i < 12; i++) await post("/api/projects", { name: "retention " + i });
  const old = await get("/api/events?since=0");
  assert.equal(old.body.reset, true, "since older than retention resets");
  assert.ok(old.body.seq > 5);
  const recent = await get("/api/events?since=" + (old.body.seq - 2));
  assert.equal(recent.body.reset, false, "recent since still replays");
  const ahead = await get("/api/events?since=" + (old.body.seq + 100));
  assert.equal(ahead.body.reset, true, "since ahead of head resets");
  console.log("sync-events smoke: ok (" + seqs.length + " events, head " + old.body.seq + ")");
} finally {
  if (server) server.child.kill("SIGTERM");
  fs.rmSync(tmp, { recursive: true, force: true });
}

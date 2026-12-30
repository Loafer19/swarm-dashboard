#!/usr/bin/env node
// Snapshot caching must preserve every live change and serialize only what changed.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { createMemory } from "../../server/store/memory.js";
import { recordSnapshot, serializedSnapshot } from "../../server/store/snapshot-json.js";
import { slimState } from "../../server/store/slim-state.js";

if (process.argv[2] === "recovery") {
  const { createRuntime } = await import("../../server/store/runtime.js");
  const { initRegistry } = await import("../../server/adapters/registry.js");
  const { stateMessage } = await import("../../server/store/snapshot-json.js");
  const mem = createMemory();
  let failed = false;
  let tick = 0;
  const adapter = {
    id: "local", label: "Local", isAvailable: () => true, getCapabilities: () => ({}),
    getSnapshot() {
      if (failed) throw new Error("adapter offline");
      return { generatedAt: String(++tick), source: "local", mode: "idle", issues: [], runs: [], agents: [] };
    },
    getRunLog: async () => [],
  };
  initRegistry({ memory: mem, demoStore: {} }).local = adapter;
  const sent = [];
  mem.sendAll = (m) => { if (m.type === "state") sent.push(JSON.parse(stateMessage(mem, m, m.state)).state); };
  const runtime = createRuntime(mem, {});

  await runtime.refresh();
  assert.equal(sent.length, 1);
  const initial = sent[0];
  await runtime.refresh();
  assert.equal(sent.length, 1, "unchanged snapshot is not broadcast");

  for (const silent of [false, true]) {
    sent.length = 0;
    failed = true;
    await runtime.refresh();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].error, "adapter offline");
    assert.equal(serializedSnapshot(mem, mem.state, true).etag, null);
    failed = false;
    if (silent) {
      await runtime.refresh(false);
      assert.equal(sent.length, 1, "silent refresh does not broadcast");
    }
    await runtime.refresh();
    assert.equal(sent.length, 2, "recovery to the pre-error snapshot is broadcast");
    assert.equal(sent[1].error, undefined);
    assert.equal(sent[1].dbError, undefined);
    assert.equal(mem.lastError, null);
    assert.deepEqual({ ...sent[1], generatedAt: null }, { ...initial, generatedAt: null });
    await runtime.refresh();
    assert.equal(sent.length, 2, "deduplication resumes after recovery");
  }
  console.log("snapshot recovery smoke ok");
  process.exit(0);
}

{
  const mem = createMemory();
  const shared = { title: "first" };
  const state = (generatedAt = "t1") => ({
    generatedAt,
    issues: [{ id: "i1", title: "Issue", description: "details" }],
    runs: [{ id: "r1", status: "running", result: "output", stdoutTail: "tail" }],
    shared,
    absent: undefined,
    nested: [null, undefined, NaN],
    date: new Date("2026-01-01T00:00:00Z"),
  });
  const verify = (s) => {
    assert.deepEqual(JSON.parse(serializedSnapshot(mem, s).json), JSON.parse(JSON.stringify(s)));
    assert.deepEqual(JSON.parse(serializedSnapshot(mem, s, true).json), JSON.parse(JSON.stringify(slimState(s))));
  };
  let s = state();
  assert.equal(recordSnapshot(mem, s), true);
  verify(s);
  const hash = mem.stateHash;
  s = state("t2");
  assert.equal(recordSnapshot(mem, s), false, "generatedAt alone is not a change");
  assert.equal(mem.stateHash, hash);
  verify(s);

  shared.title = "changed in place";
  s = state("t3");
  assert.equal(recordSnapshot(mem, s), true, "in-place mutation is detected");
  verify(s);

  s = state("t4");
  s.issues[0].description = "new details";
  assert.equal(recordSnapshot(mem, s), true, "full-only fields are detected");
  verify(s);

  s = state("t5");
  s.issues[0].description = "new details";
  s.runs.push({ id: "r2", status: "queued" });
  assert.equal(recordSnapshot(mem, s), true);
  verify(s);

  s = { ...s, generatedAt: "t6", runs: [], extra: false };
  assert.equal(recordSnapshot(mem, s), true);
  verify(s);
  s = { ...s };
  delete s.extra;
  assert.equal(recordSnapshot(mem, s), true);
  verify(s);

  const error = { mode: "error", error: "offline" };
  assert.deepEqual(JSON.parse(serializedSnapshot(mem, error, true).json), { ...error, slim: true });
  assert.equal(serializedSnapshot(mem, error, true).etag, null);
}


{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-recovery-"));
  try {
    const env = {
      ...process.env, SWARM_DATA_DIR: dir, SWARM_ADAPTER: "local", SWARM_FORCE_DEMO: "0",
      TELEGRAM_BOT_TOKEN: "", SWARM_ALERTS_ENABLED: "0",
    };
    delete env.DATABASE_URL;
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "recovery"], { env, encoding: "utf8", timeout: 30000 });
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    assert.equal(r.status, 0, "snapshot recovery smoke failed" + (r.error ? ": " + r.error.message : ""));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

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
    env: { ...process.env, SWARM_DATA_DIR: dir, DASHBOARD_PASSWORD: "smoke-pass", PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "test", SWARM_ADAPTER: "demo", SWARM_FORCE_DEMO: "1", TELEGRAM_BOT_TOKEN: "", SWARM_ALERTS_ENABLED: "0", POLL_MS: "300" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) throw new Error("server exited " + child.exitCode + ": " + log);
    try { if ((await fetch("http://127.0.0.1:" + port + "/api/health")).ok) return { child, port }; } catch { /* not yet */ }
  }
  child.kill("SIGKILL");
  throw new Error("server did not start: " + log);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-snapshot-"));
let server, ws;
try {
  server = await startServer(tmp);
  const base = "http://127.0.0.1:" + server.port;
  const login = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "smoke-pass" }) });
  assert.equal(login.status, 200);
  const cookie = String(login.headers.get("set-cookie") || "").split(";")[0];
  const get = (p, headers = {}) => fetch(base + p, { headers: { cookie, ...headers } });

  assert.equal((await fetch(base + "/api/state?slim=1")).status, 401);
  const full = await get("/api/state");
  const slim = await get("/api/state?slim=1");
  assert.equal(full.status, 200);
  assert.match(full.headers.get("content-type") || "", /application\/json/);
  assert.ok(slim.headers.get("x-sync-seq") != null);
  const fullBody = await full.json();
  const slimBody = await slim.json();
  assert.equal(fullBody.slim, undefined);
  assert.equal(slimBody.slim, true);
  assert.ok(fullBody.issues.length > 0);
  assert.equal(slimBody.runs[0].stdoutTail, undefined);

  const etag = slim.headers.get("etag");
  assert.ok(etag);
  let unchanged = false;
  for (let i = 0; i < 10 && !unchanged; i++) {
    const current = await get("/api/state?slim=1");
    await current.text();
    const conditional = await get("/api/state?slim=1", { "X-Swarm-State": current.headers.get("etag") });
    const body = await conditional.text();
    if (conditional.status === 304) {
      assert.equal(body, "");
      assert.ok(conditional.headers.get("x-sync-seq") != null);
      unchanged = true;
    } else assert.equal(conditional.status, 200);
  }
  assert.equal(unchanged, true, "unchanged conditional poll returns 304");

  const stale = await get("/api/state?slim=1", { "X-Swarm-State": '"stale"' });
  assert.equal(stale.status, 200);

  const messages = [];
  ws = new WebSocket(base.replace("http", "ws") + "/ws", { headers: { cookie } });
  ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
  const until = async (fn) => {
    const end = Date.now() + 10000;
    while (Date.now() < end) {
      const v = messages.find(fn);
      if (v) return v;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error("timed out waiting for live state");
  };
  const initial = await until((m) => m.type === "state");
  assert.equal(initial.state.slim, true);
  assert.equal(typeof initial.syncSeq, "number");

  const agent = initial.state.agents.find((a) => a.status === "idle") || initial.state.agents[0];
  const paused = await fetch(base + "/api/control/agents/" + encodeURIComponent(agent.id) + "/pause", { method: "POST", headers: { cookie } });
  assert.equal(paused.status, 200);
  const live = await until((m) => m.type === "state" && m !== initial && m.state.agents.some((a) => a.id === agent.id && a.status === "paused"));
  assert.equal(live.state.slim, true);
  const after = await get("/api/state?slim=1", { "X-Swarm-State": etag });
  assert.equal(after.status, 200);
  assert.equal((await after.json()).agents.find((a) => a.id === agent.id).status, "paused");
  console.log("snapshot-cache smoke ok");
} finally {
  ws?.close();
  server?.child.kill("SIGTERM");
  fs.rmSync(tmp, { recursive: true, force: true });
}

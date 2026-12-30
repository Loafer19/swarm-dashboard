// Lightweight smoke test: a worker connects to /ws/worker, registers, shows up
// on GET /api/workers, and can run one command in an isolated git worktree.
import { spawn, execFile } from "node:child_process";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";
import { LocalRunner, RemoteNodeRunner } from "../adapters/localCli.js";
import { mountWorkers } from "../routes/workers.js";
import {
  HEARTBEAT_TIMEOUT_MS,
  bindRun,
  handleWorkerUpgrade,
  listNodes,
  releaseRun,
  reserveRun,
  selectTarget,
  sendToNode,
  sweepHeartbeats,
} from "../store/workers.js";

const TOKEN = "swarm-test-token-9f3c2a7b";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function redact(text) {
  return String(text ?? "").split(TOKEN).join("[redacted]");
}

function assert(cond, message) {
  if (!cond) throw new Error(message || "assertion failed");
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function exec(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, stdout, stderr) => {
      if (err) reject(new Error(redact(stderr || err.message)));
      else resolve(String(stdout || ""));
    });
  });
}

async function waitFor(fn, ms = 8000) {
  const start = Date.now();
  let last = "timeout";
  while (Date.now() - start < ms) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      last = err?.message || String(err);
    }
    await delay(80);
  }
  throw new Error(redact(last));
}

function testRunners() {
  let spawned = null;
  const local = new LocalRunner({
    spawnRun: async (...args) => { spawned = args; },
  });
  return local.start("run", "agent", "/tmp/cwd").then(() => {
    assert(spawned[0] === "run" && spawned[1] === "agent" && spawned[2] === "/tmp/cwd", "LocalRunner did not delegate to spawnRun");
  }).then(() => {
    const sent = [];
    const events = [];
    const run = { id: "run_1", status: "running", _settled: false, _cancel: false, branch: null, diffSummary: null };
    let handler = null;
    const runner = new RemoteNodeRunner({
      run,
      nodeId: "node-a",
      bindRun: (_id, bound) => { handler = bound; return () => {}; },
      sendToNode: (_id, msg) => { sent.push(msg); return true; },
      emit: (_run, stream, line) => events.push(["log", stream, line]),
      noteUsage: (_run, usage) => events.push(["usage", usage]),
      settle: (row, status, error, code) => {
        row._settled = true;
        row.status = row.status === "cancelled" ? row.status : status;
        row.error = error;
        row.exitCode = code;
        events.push(["settle", status, error, code]);
      },
    });
    runner.start({ type: "run.start", runId: "run_1", targetNode: "node-a", prompt: "ship it", agent: { cli: "grok" } });
    assert(sent[0].type === "run.start" && sent[0].runId === "run_1" && sent[0].targetNode === "node-a" && sent[0].prompt === "ship it", "run.start dropped fields");
    handler.onLog({ stream: "stderr", line: "warn" });
    handler.onUsage({ usage: { usage: { input_tokens: 4, output_tokens: 1 } } });
    handler.onDone({ exitCode: 0, branch: "swarm/tester-abcd", diffSummary: { changedFiles: ["a.js"], branch: "swarm/tester-abcd" }, error: null });
    assert(events[0][0] === "log" && events[0][1] === "stderr" && events[0][2] === "warn", "run.log did not reach emit");
    assert(events[1][0] === "usage" && events[1][1].usage.input_tokens === 4, "run.usage did not reach noteUsage");
    assert(run.status === "succeeded" && run.branch === "swarm/tester-abcd" && run._diffFromWorker === true, "run.done did not settle");
    assert(runner.cancel() === true && sent[1].type === "run.cancel" && sent[1].runId === "run_1", "cancel did not send run.cancel");

    const dropped = { id: "run_2", status: "running", _settled: false, _cancel: false };
    let droppedSettle = null;
    const offline = new RemoteNodeRunner({
      run: dropped,
      nodeId: "gone",
      bindRun: () => () => {},
      sendToNode: () => false,
      emit: () => {},
      noteUsage: () => {},
      settle: (row, status, error) => { row._settled = true; droppedSettle = { status, error }; },
    });
    let threw = null;
    try { offline.start({ type: "run.start", runId: "run_2" }); }
    catch (err) { threw = err; }
    assert(threw && threw.message === "node_offline" && droppedSettle.error === "node_offline", "offline dispatch did not settle node_offline");

    const disconnected = { id: "run_3", status: "running", _settled: false, _cancel: false };
    let disconnectHandler = null;
    let disconnectSettle = null;
    const remote = new RemoteNodeRunner({
      run: disconnected,
      nodeId: "node-b",
      bindRun: (_id, bound) => { disconnectHandler = bound; return () => {}; },
      sendToNode: () => true,
      emit: () => {},
      noteUsage: () => {},
      settle: (row, status, error) => { row._settled = true; disconnectSettle = { status, error }; },
    });
    remote.start({ type: "run.start", runId: "run_3", targetNode: "node-b" });
    disconnectHandler.onDisconnect("worker disconnected");
    assert(disconnectSettle.status === "failed" && disconnectSettle.error === "worker disconnected", "disconnect did not settle");
  });
}

function openWorker({ port, token, query = false, node }) {
  return new Promise((resolve, reject) => {
    const headers = {};
    let url = "ws://127.0.0.1:" + port + "/ws/worker";
    if (query) url += "?token=" + encodeURIComponent(token || "");
    else if (token) headers.Authorization = "Bearer " + token;
    const socket = new WebSocket(url, { headers });
    let settled = false;
    const timer = setTimeout(() => {
      socket.terminate();
      finish(new Error("worker socket timeout"));
    }, 5000);
    function finish(err, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    }
    socket.once("unexpected-response", (_req, res) => {
      const status = res.statusCode;
      res.resume();
      finish(Object.assign(new Error("http " + status), { status }));
    });
    socket.on("error", (err) => {
      if (/401/.test(String(err?.message || ""))) finish(Object.assign(err, { status: 401 }));
    });
    socket.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === "register.ok" || msg.type === "register.error") finish(null, { socket, msg });
    });
    socket.on("open", () => {
      socket.send(JSON.stringify({
        type: "register",
        node: node || { id: "raw-node", name: "Raw", maxSlots: 2 },
      }));
    });
  });
}

function getJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: "127.0.0.1", port, path: pathname }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(body) }); }
        catch { reject(new Error("bad json " + redact(body).slice(0, 180))); }
      });
    });
    req.on("error", reject);
  });
}

async function expectRejected(fn) {
  try {
    await fn();
  } catch (err) {
    assert(err.status === 401 || /401/.test(String(err.message || "")), "expected 401, got " + redact(err.message || err));
    return;
  }
  throw new Error("connection was accepted");
}

async function main() {
  await testRunners();
  assert(selectTarget("auto").nodeId === "local", "auto should use the hub when it has a free slot");
  assert(selectTarget("local").mode === "local", "local target should stay on the hub");
  assert(selectTarget("missing-node").error === "node_offline", "unknown node should be node_offline");

  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "swarm-worker-"));
  const repo = path.join(temp, "widget");
  await fs.mkdir(repo);
  process.env.SWARM_REPOS_DIR = temp;
  process.env.SWARM_WORKER_TOKEN = TOKEN;
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "swarm",
    GIT_AUTHOR_EMAIL: "swarm@example.com",
    GIT_COMMITTER_NAME: "swarm",
    GIT_COMMITTER_EMAIL: "swarm@example.com",
  };
  await exec("git", ["init", "-b", "main"], { cwd: repo });
  await fs.writeFile(path.join(repo, "README.md"), "smoke\n");
  await exec("git", ["-c", "user.email=swarm@example.com", "-c", "user.name=swarm", "add", "README.md"], { cwd: repo, env: gitEnv });
  await exec("git", ["-c", "user.email=swarm@example.com", "-c", "user.name=swarm", "commit", "-m", "init"], { cwd: repo, env: gitEnv });

  const app = express();
  mountWorkers(app);
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    let url;
    try { url = new URL(req.url || "/", "http://127.0.0.1"); }
    catch { socket.destroy(); return; }
    if (!handleWorkerUpgrade(req, socket, head, url, wss)) socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const sockets = [];
  let child = null;
  let output = "";

  try {
    await expectRejected(() => openWorker({ port, token: "wrong-token", node: { id: "nope", name: "Nope" } }));
    await expectRejected(() => openWorker({ port, node: { id: "nope", name: "Nope" } }));
    const saved = process.env.SWARM_WORKER_TOKEN;
    delete process.env.SWARM_WORKER_TOKEN;
    try {
      await expectRejected(() => openWorker({ port, token: saved, node: { id: "nope", name: "Nope" } }));
    } finally {
      process.env.SWARM_WORKER_TOKEN = saved;
    }

    const claimed = await openWorker({
      port,
      token: TOKEN,
      node: { id: "local", name: "Not the hub", maxSlots: 1, tags: ["nope"] },
    });
    sockets.push(claimed.socket);
    assert(claimed.msg.type === "register.ok" && claimed.msg.id !== "local", "reserved local id was accepted");

    await expectRejected(() => openWorker({
      port,
      token: TOKEN,
      query: true,
      node: { id: "query-nope", name: "Query Nope" },
    }));

    const viaQuery = await openWorker({
      port,
      token: TOKEN,
      query: false,
      node: { id: "slot-a", name: "Slot A", maxSlots: 2, activeRuns: 0, tags: ["bench"] },
    });
    sockets.push(viaQuery.socket);
    assert(viaQuery.msg.id === "slot-a", "unique id was not kept");

    const collision = await openWorker({
      port,
      token: TOKEN,
      node: { id: "slot-a", name: "Slot B", maxSlots: 5, activeRuns: 0 },
    });
    sockets.push(collision.socket);
    assert(collision.msg.type === "register.ok" && collision.msg.id !== "slot-a", "colliding id was not reassigned");

    viaQuery.socket.send(JSON.stringify({
      type: "heartbeat",
      id: viaQuery.msg.id,
      activeRuns: 1,
      maxSlots: 3,
      clis: [{ id: "grok", available: true, path: "/usr/bin/grok", version: "grok test" }],
      repos: [{ name: "widget", path: repo, currentBranch: "main" }],
    }));
    const listed = await waitFor(async () => {
      const res = await getJson(port, "/api/workers");
      assert(JSON.stringify(Object.keys(res.json).sort()) === JSON.stringify(["connectCommand", "nodes"]), "response keys");
      const local = res.json.nodes.find((node) => node.id === "local");
      assert(local && local.name === "Local (Hub)" && local.status === "online", "hub node missing");
      assert(JSON.stringify(local.tags) === JSON.stringify(["builtin", "hub"]), "hub tags");
      for (const key of ["id", "name", "hostname", "os", "cpus", "memGb", "status", "lastHeartbeatAt", "clis", "repos", "maxSlots", "activeRuns", "tags"]) {
        assert(Object.prototype.hasOwnProperty.call(local, key), "hub missing " + key);
      }
      const command = "SWARM_URL=ws://127.0.0.1:" + port + "/ws/worker SWARM_WORKER_TOKEN=$SWARM_WORKER_TOKEN SWARM_REPOS_DIR=~/repos node worker/index.js";
      assert(res.json.connectCommand === command, "connect command " + res.json.connectCommand);
      assert(!JSON.stringify(res.json).includes(TOKEN), "token leaked in /api/workers");
      const slot = res.json.nodes.find((node) => node.id === "slot-a");
      if (!slot || slot.activeRuns !== 1 || slot.maxSlots !== 3) return null;
      assert(slot.clis[0].id === "grok" && slot.repos[0].currentBranch === "main", "heartbeat inventory was not applied");
      assert(slot.status === "online", "heartbeat node should be online");
      return res.json;
    });
    assert(listed.nodes.some((node) => node.id === collision.msg.id), "reassigned node missing from the registry");

    process.env.SWARM_LOCAL_MAX_SLOTS = "1";
    reserveRun("local", "hold-local");
    assert(selectTarget("auto").nodeId === collision.msg.id, "auto should pick the remote with the most free slots");
    collision.socket.send(JSON.stringify({ type: "heartbeat", id: collision.msg.id, activeRuns: 5, maxSlots: 5 }));
    await waitFor(() => {
      const node = listNodes().find((item) => item.id === collision.msg.id);
      return node && node.activeRuns >= 5 ? node : null;
    });
    assert(selectTarget("auto").nodeId === "slot-a", "auto should fall through to the remote that still has room");
    releaseRun("local", "hold-local");
    delete process.env.SWARM_LOCAL_MAX_SLOTS;

    let timedOut = null;
    bindRun("sweep-run", {
      nodeId: "slot-a",
      onDisconnect: (error) => { timedOut = error; },
    });
    sweepHeartbeats(Date.now() + HEARTBEAT_TIMEOUT_MS + 1000);
    assert(timedOut === "heartbeat timeout", "stale heartbeat did not settle the run");
    const afterSweep = listNodes();
    const stale = afterSweep.find((node) => node.id === "slot-a");
    assert(stale && stale.status === "offline", "stale node should stay in the registry as offline");
    assert(afterSweep.some((node) => node.id === "local" && node.status === "online"), "hub stays online");

    child = spawn(process.execPath, ["worker/index.js"], {
      cwd: root,
      env: {
        ...process.env,
        SWARM_URL: "ws://127.0.0.1:" + port + "/ws/worker",
        SWARM_WORKER_TOKEN: TOKEN,
        SWARM_REPOS_DIR: temp,
        SWARM_WORKER_ID: "omarchy-1",
        SWARM_WORKER_NAME: "Omarchy 1",
        SWARM_WORKER_TAGS: "linux,omarchy",
        SWARM_WORKER_MAX_SLOTS: "4",
        SWARM_ALLOW_COMMAND_EXEC: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (buf) => { output += buf.toString(); });
    child.stderr.on("data", (buf) => { output += buf.toString(); });
    const daemon = await waitFor(async () => {
      const res = await getJson(port, "/api/workers");
      return res.json.nodes.find((node) => node.id === "omarchy-1" && node.status === "online") || null;
    }, 10000);
    assert(daemon.name === "Omarchy 1", "daemon name");
    assert(daemon.tags.includes("linux") && daemon.tags.includes("omarchy"), "daemon tags");
    assert(!output.includes(TOKEN), "worker logs included the token");

    const logs = [];
    const usages = [];
    const done = new Promise((resolve) => {
      bindRun("run-smoke", {
        nodeId: "omarchy-1",
        onLog: (msg) => logs.push(msg),
        onUsage: (msg) => usages.push(msg),
        onDone: (msg) => resolve(msg),
        onDisconnect: (error) => resolve({ exitCode: null, error: error || "worker disconnected" }),
      });
    });
    const script = "console.log('hello-from-worker'); console.log(JSON.stringify({type:'result',usage:{input_tokens:2,output_tokens:3}}));";
    const sent = sendToNode("omarchy-1", {
      type: "run.start",
      runId: "run-smoke",
      targetNode: "omarchy-1",
      source: "on_demand",
      prompt: "say hello",
      model: null,
      modelTier: "balanced",
      agent: {
        id: "agt_test",
        name: "Tester",
        role: "coder",
        cli: "custom",
        customCommand: process.execPath + " -e " + JSON.stringify(script),
        repoPath: repo,
        baseBranch: "main",
        model: null,
        systemPrompt: "",
      },
    });
    assert(sent, "run.start was not delivered to the daemon");
    const result = await Promise.race([
      done,
      delay(20000).then(() => { throw new Error("remote run timed out\n" + redact(output).slice(-1000)); }),
    ]);
    assert(result.exitCode === 0 && !result.error, "remote run failed: " + redact(result.error || result.exitCode));
    assert(logs.some((row) => row.stream === "stdout" && String(row.line).includes("hello-from-worker")), "stdout was not streamed");
    assert(usages.length >= 1, "usage was not streamed");
    assert(typeof result.branch === "string" && result.branch.startsWith("swarm/"), "missing worktree branch");
    assert(result.diffSummary && Array.isArray(result.diffSummary.changedFiles), "missing diff summary");

    process.env.SWARM_LOCAL_MAX_SLOTS = "1";
    reserveRun("local", "hold-local-2");
    assert(selectTarget("auto").nodeId === "omarchy-1", "auto should spill to the connected daemon");
    assert(selectTarget("omarchy-1").mode === "remote", "explicit node id should select that daemon");
    releaseRun("local", "hold-local-2");
    delete process.env.SWARM_LOCAL_MAX_SLOTS;

    child.kill("SIGTERM");
    const offline = await waitFor(async () => {
      const res = await getJson(port, "/api/workers");
      const node = res.json.nodes.find((item) => item.id === "omarchy-1");
      return node && node.status === "offline" ? node : null;
    }, 8000);
    assert(offline.id === "omarchy-1", "offline daemon was dropped");
    assert(selectTarget("omarchy-1").error === "node_offline", "offline daemon should settle node_offline");
    process.env.SWARM_LOCAL_MAX_SLOTS = "1";
    reserveRun("local", "hold-local-3");
    assert(selectTarget("auto").nodeId === "local", "a full hub with no free remote should still run locally");
    releaseRun("local", "hold-local-3");
    delete process.env.SWARM_LOCAL_MAX_SLOTS;
    assert(!output.includes(TOKEN), "worker logs included the token");
    console.log("worker smoke ok");
  } finally {
    for (const socket of sockets) {
      try { socket.terminate(); } catch { /* already closed */ }
    }
    if (child && child.exitCode == null && !child.killed) {
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
    }
    await new Promise((resolve) => {
      for (const client of wss.clients) {
        try { client.terminate(); } catch { /* already closed */ }
      }
      server.close(() => resolve());
      setTimeout(resolve, 500);
    });
    await fs.rm(temp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(redact(err?.stack || err));
  process.exit(1);
});

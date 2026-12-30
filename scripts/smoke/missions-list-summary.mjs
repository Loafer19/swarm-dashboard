#!/usr/bin/env node
// GET /api/missions returns a lightweight summary projection (no blackboard,
// worker outputs/log tails, decisions, mailbox, supervisor output). The full
// mission stays on GET /api/missions/:id, and ?full=1 keeps the old list payload.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BIG = "x".repeat(20000);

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
    env: { ...process.env, SWARM_DATA_DIR: dir, DASHBOARD_PASSWORD: "smoke-pass", PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "test", SWARM_ADAPTER: "local" },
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

async function login(port) {
  const res = await fetch("http://127.0.0.1:" + port + "/api/login", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "smoke-pass" }),
  });
  assert.equal(res.status, 200, "login");
  return String(res.headers.get("set-cookie") || "").split(";")[0];
}

async function getText(port, cookie, url) {
  const res = await fetch("http://127.0.0.1:" + port + url, { headers: { cookie } });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

function mission(id, archived) {
  return {
    id, title: "Mission " + id, goal: "Goal " + id, status: "done", adapterMode: "local",
    maxCycles: 4, cycle: 2, costUsd: 0.5, tokens: 100, cachedTokens: 50, prUrl: "https://github.com/o/r/pull/1",
    createdAt: "2026-12-01T00:00:00.000Z", startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "2026-12-01T01:00:00.000Z",
    summary: "Summary " + id, result: "Result " + id,
    lastSupervisorOutput: "supervisor " + BIG,
    blackboard: { decisions: [{ id: "d1", text: "bb " + BIG }], contracts: [], findings: [], lockedFiles: [], fileLocks: [] },
    decisions: [{ cycle: 1, summary: "decision " + BIG }],
    mailbox: [{ id: "mb1", text: "mail " + BIG }],
    cycleMetrics: [{ cycle: 1, note: "metric " + BIG }],
    workers: [{ id: "wrk_" + id, runId: "run_" + id, status: "succeeded", role: "coder", agentName: "Backend", branch: "swarm/x", prUrl: "https://github.com/o/r/pull/2", output: "output " + BIG }],
    ...(archived ? { archived: true, archivedAt: "2026-12-02T00:00:00.000Z" } : {}),
  };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-list-summary-"));
const dir = path.join(tmp, "data");
fs.mkdirSync(dir);
fs.writeFileSync(path.join(dir, "missions.json"), JSON.stringify([mission("msn_a"), mission("msn_b")]));
fs.writeFileSync(path.join(dir, "missions-archive.jsonl"), JSON.stringify(mission("msn_old", true)) + "\n");

let server;
try {
  server = await startServer(dir);
  const cookie = await login(server.port);
  const list = await getText(server.port, cookie, "/api/missions?includeArchived=1");
  assert.equal(list.status, 200);
  assert.equal(list.body.missions.length, 3);
  for (const m of list.body.missions) {
    for (const heavy of ["blackboard", "decisions", "mailbox", "cycleMetrics", "lastSupervisorOutput"]) {
      assert.equal(m[heavy], undefined, "list mission must not include " + heavy);
    }
    assert.equal(m.summaryView, true);
    for (const k of ["id", "title", "status", "archived", "cycle", "maxCycles", "prUrl", "tokens", "resultExcerpt", "workers", "workerCount"]) {
      assert.ok(k in m, "list mission keeps " + k);
    }
    assert.equal(m.workerCount, 1);
    assert.equal(m.workers[0].runId, "run_" + m.id);
    assert.equal(m.workers[0].output, undefined, "list worker must not include output");
    assert.equal(m.workers[0].stdoutTail, undefined, "list worker must not include stdoutTail");
  }
  assert.ok(list.body.missions.some((m) => m.id === "msn_old" && m.archived === true), "archived mission listed");
  assert.ok(list.text.length < 20000, "list payload stays small, got " + list.text.length);
  assert.ok(!list.text.includes(BIG.slice(0, 100)), "no heavy payload text in list");

  const full = await getText(server.port, cookie, "/api/missions?includeArchived=1&full=1");
  assert.equal(full.status, 200);
  const fullA = full.body.missions.find((m) => m.id === "msn_a");
  assert.ok(fullA.blackboard && Array.isArray(fullA.decisions), "?full=1 keeps the full list payload");
  assert.ok(fullA.workers[0].output.includes(BIG.slice(0, 100)));

  const detail = await getText(server.port, cookie, "/api/missions/msn_a");
  assert.equal(detail.status, 200);
  assert.ok(detail.body.mission.blackboard, "detail keeps blackboard");
  assert.ok(detail.body.mission.workers[0].output.includes(BIG.slice(0, 100)), "detail keeps worker output");
  assert.ok(Array.isArray(detail.body.mission.mailbox), "detail keeps mailbox");
  console.log("missions-list-summary: ok (list " + list.text.length + " B, full " + full.text.length + " B)");
} finally {
  if (server) server.child.kill("SIGTERM");
  fs.rmSync(tmp, { recursive: true, force: true });
}

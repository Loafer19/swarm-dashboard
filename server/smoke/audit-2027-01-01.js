// Confirmed server findings from the 2027-01-01 weekly audit.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-audit-"));
process.env.SWARM_DATA_DIR = dir;
delete process.env.DATABASE_URL;

const { acceptWorkerConnection, askRunDiff, bindRun, capDiffSummary, listNodes, sweepHeartbeats, HEARTBEAT_TIMEOUT_MS } = await import("../store/workers.js");
const { createTriggers } = await import("../store/triggers.js");
const { publicUrlIsHttps, sessionCookieHeader } = await import("../security/control-plane.js");
const { createMissions, MISSION_PAGE_DEFAULT } = await import("../store/missions.js");
const { createLocalCliAdapter } = await import("../adapters/localCli.js");
const { openDatabase } = await import("../store/db.js");
const { writeJson } = await import("../store/data-dir.js");
const { initRegistry } = await import("../adapters/registry.js");
const { mountMissions } = await import("../routes/missions.js");
const { runRetention } = await import("../store/retention.js");
const express = (await import("express")).default;

function mockSocket() {
  const handlers = new Map();
  return {
    readyState: 1,
    sent: [],
    on(type, fn) {
      const list = handlers.get(type) || [];
      list.push(fn);
      handlers.set(type, list);
    },
    emit(type, ...args) {
      for (const fn of handlers.get(type) || []) fn(...args);
    },
    send(data) { this.sent.push(JSON.parse(String(data))); },
    terminate() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit("close");
    },
  };
}

function clientClose(socket) {
  socket.readyState = 3;
  socket.emit("close");
}

function accept(socket) {
  acceptWorkerConnection(socket);
  return socket;
}

function register(socket, node) {
  const before = socket.sent.length;
  socket.emit("message", JSON.stringify({ type: "register", node }));
  const ok = socket.sent.slice(before).find((msg) => msg.type === "register.ok");
  assert.ok(ok, "register.ok missing for " + (node.id || "(none)"));
  return ok;
}

function nodeById(id) {
  return listNodes().find((node) => node.id === id) || null;
}

function listen(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

const savedPublicUrl = process.env.SWARM_PUBLIC_URL;
let httpServer = null;

try {
  // 1. A live, recently heartbeated node cannot be taken over by hostname or secret.
  const owner = accept(mockSocket());
  const first = register(owner, { id: "victim", hostname: "shared-host", name: "Owner" });
  assert.equal(first.id, "victim");
  assert.equal(typeof first.nodeSecret, "string");
  assert.equal(first.nodeSecret.length, 64);
  owner.emit("message", JSON.stringify({ type: "heartbeat", activeRuns: 2, maxSlots: 4 }));
  assert.equal(nodeById("victim").name, "Owner");
  assert.equal(nodeById("victim").activeRuns, 2);
  assert.equal(JSON.stringify(listNodes()).includes(first.nodeSecret), false);

  const thief = accept(mockSocket());
  const stolen = register(thief, { id: "victim", hostname: "shared-host", name: "Thief" });
  assert.notEqual(stolen.id, "victim");
  assert.equal(owner.readyState, 1);
  assert.equal(nodeById("victim").name, "Owner");

  const thiefWithSecret = accept(mockSocket());
  const stolenWithSecret = register(thiefWithSecret, {
    id: "victim",
    hostname: "shared-host",
    name: "Thief",
    nodeSecret: first.nodeSecret,
  });
  assert.notEqual(stolenWithSecret.id, "victim");
  assert.equal(owner.readyState, 1);
  assert.equal(nodeById("victim").name, "Owner");

  const again = register(owner, { id: "victim", hostname: "shared-host", name: "Owner" });
  assert.equal(again.id, "victim");
  assert.equal(again.nodeSecret, first.nodeSecret);
  owner.emit("message", JSON.stringify({ type: "heartbeat", activeRuns: 1 }));
  assert.equal(nodeById("victim").activeRuns, 1);

  const logs = [];
  const dones = [];
  bindRun("run-owner", {
    nodeId: "victim",
    onLog: (msg) => logs.push(msg),
    onDone: (msg) => dones.push(msg),
  });
  thief.emit("message", JSON.stringify({ type: "run.log", runId: "run-owner", stream: "stdout", line: "stolen" }));
  thief.emit("message", JSON.stringify({
    type: "run.done",
    runId: "run-owner",
    exitCode: 0,
    diffSummary: { changedFiles: ["secret.js"], blob: "x".repeat(50000), diffStat: "Y".repeat(20000) },
  }));
  assert.equal(logs.length, 0);
  assert.equal(dones.length, 0);
  owner.emit("message", JSON.stringify({ type: "run.log", runId: "run-owner", stream: "stdout", line: "built" }));
  owner.emit("message", JSON.stringify({
    type: "run.done",
    runId: "run-owner",
    exitCode: 0,
    branch: "swarm/owner",
    diffSummary: { changedFiles: ["a.js", 12, ""], blob: "x".repeat(50000), diffStat: "Z".repeat(20000), branch: "swarm/owner" },
  }));
  assert.equal(logs.length, 1);
  assert.equal(logs[0].line, "built");
  assert.equal(dones.length, 1);
  assert.equal(dones[0].exitCode, 0);
  assert.equal(dones[0].diffSummary.diffStat.length, 8000);
  assert.equal("blob" in dones[0].diffSummary, false);
  assert.deepEqual(dones[0].diffSummary.changedFiles, ["a.js"]);
  assert.equal(capDiffSummary(null), null);

  const ghost = accept(mockSocket());
  const ignored = [];
  bindRun("run-ghost", { nodeId: "victim", onDone: (msg) => ignored.push(msg) });
  ghost.emit("message", JSON.stringify({ type: "run.done", runId: "run-ghost", exitCode: 0 }));
  assert.equal(ignored.length, 0);

  // Reconnect after the socket is gone requires the node secret.
  const reclaim = accept(mockSocket());
  const claimed = register(reclaim, { id: "reclaim-me", hostname: "box", name: "Real" });
  clientClose(reclaim);
  assert.equal(nodeById("reclaim-me").status, "offline");
  const other = accept(mockSocket());
  const denied = register(other, { id: "reclaim-me", hostname: "box", name: "Other" });
  assert.notEqual(denied.id, "reclaim-me");
  const weird = accept(mockSocket());
  const weirdReg = register(weird, { id: "reclaim-me", hostname: "box", name: "Weird", nodeSecret: "é".repeat(64) });
  assert.notEqual(weirdReg.id, "reclaim-me");
  const back = accept(mockSocket());
  const restored = register(back, {
    id: "reclaim-me",
    hostname: "box",
    name: "Real",
    nodeSecret: claimed.nodeSecret,
  });
  assert.equal(restored.id, "reclaim-me");
  assert.equal(restored.nodeSecret, claimed.nodeSecret);
  back.emit("message", JSON.stringify({ type: "heartbeat", activeRuns: 0 }));
  assert.equal(nodeById("reclaim-me").status, "online");

  const diffHits = [];
  bindRun("run-diff", { nodeId: "reclaim-me", onLog: (msg) => diffHits.push(msg) });
  const diffPromise = askRunDiff("reclaim-me", "run-diff", 1000);
  other.emit("message", JSON.stringify({
    type: "run.diff.result",
    runId: "run-diff",
    diffSummary: { changedFiles: ["stolen.js"], diffStat: "nope" },
  }));
  back.emit("message", JSON.stringify({
    type: "run.diff.result",
    runId: "run-diff",
    diffSummary: { changedFiles: ["owned.js"], diffStat: "ok", blob: "nope" },
  }));
  const diffMsg = await diffPromise;
  assert.ok(diffMsg, "owner diff result was dropped");
  assert.deepEqual(diffMsg.diffSummary.changedFiles, ["owned.js"]);
  assert.equal("blob" in diffMsg.diffSummary, false);

  const failed = [];
  bindRun("run-fail", { nodeId: "reclaim-me", onDisconnect: (error) => failed.push(error) });
  sweepHeartbeats(Date.now() + HEARTBEAT_TIMEOUT_MS + 1000);
  assert.deepEqual(failed, ["heartbeat timeout"]);
  assert.equal(nodeById("reclaim-me").status, "offline");

  // 3. Webhook secret is returned on create and rotate only.
  const sent = [];
  const missions = {
    list() { return []; },
    create() { return { id: "msn_hook" }; },
  };
  const triggers = createTriggers({ memory: { sendAll(msg) { sent.push(msg); }, state: { agents: [], runs: [] } }, missions });
  const created = triggers.create({
    name: "Hook",
    kind: "webhook",
    target: { type: "mission", missionTemplate: { title: "Review", goal: "Review the hook" } },
  });
  const secret = created.webhook.secret;
  assert.ok(secret && secret.length >= 32);
  assert.equal(triggers.list()[0].webhook.secret, undefined);
  assert.equal(triggers.get(created.id).webhook.secret, undefined);
  const updated = triggers.update(created.id, { name: "Hook renamed" });
  assert.equal(updated.name, "Hook renamed");
  assert.equal(updated.webhook.secret, undefined);
  assert.equal(updated.webhook.rateLimitPerMin, created.webhook.rateLimitPerMin);
  for (const msg of sent) {
    assert.equal(JSON.stringify(msg).includes(secret), false);
  }
  const body = Buffer.from(JSON.stringify({ action: "opened" }));
  const sig = "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
  const fired = triggers.handleWebhook(created.id, { rawBody: body, headers: { "x-hub-signature-256": sig } });
  assert.equal(fired.status, "fired");
  const rotated = triggers.rotateSecret(created.id);
  assert.ok(rotated.webhook.secret && rotated.webhook.secret !== secret);
  assert.equal(JSON.stringify(sent).includes(rotated.webhook.secret), false);
  assert.throws(() => triggers.handleWebhook(created.id, { rawBody: body, headers: { "x-hub-signature-256": sig } }), (err) => err.status === 401);

  // 4. Secure when the public URL is https, including a plain HTTP hop.
  try {
    delete process.env.SWARM_PUBLIC_URL;
    const plain = sessionCookieHeader("abc", { secure: false, protocol: "http", headers: {} }, { maxAge: 60 });
    assert.equal(plain.includes("Secure"), false);
    assert.equal(publicUrlIsHttps(), false);
    process.env.SWARM_PUBLIC_URL = "https://dashboard.example";
    const marked = sessionCookieHeader("abc", { secure: false, protocol: "http", headers: {} }, { maxAge: 60 });
    assert.equal(marked.includes("Secure"), true);
    assert.equal(marked.includes("HttpOnly"), true);
    assert.equal(marked.includes("SameSite=Lax"), true);
    process.env.SWARM_PUBLIC_URL = "http://dashboard.example";
    const clear = sessionCookieHeader("abc", { secure: false, protocol: "http", headers: {} }, { maxAge: 60 });
    assert.equal(clear.includes("Secure"), false);
    const forwarded = sessionCookieHeader("abc", { secure: false, headers: { "x-forwarded-proto": "https" } }, { maxAge: 60 });
    assert.equal(forwarded.includes("Secure"), true);
  } finally {
    if (savedPublicUrl == null) delete process.env.SWARM_PUBLIC_URL;
    else process.env.SWARM_PUBLIC_URL = savedPublicUrl;
  }

  // 5. Mission list is paged and builds the project list once.
  openDatabase();
  const stored = [];
  for (let i = 0; i < 120; i++) {
    stored.push({
      id: "msn_" + String(i).padStart(3, "0"),
      title: "Mission " + i,
      goal: "Goal " + i,
      status: i === 110 ? "running" : "done",
      workers: [],
      createdAt: "2026-12-01T00:00:00.000Z",
      archived: false,
    });
  }
  writeJson("missions.json", stored);
  let projectLists = 0;
  const projects = {
    list() {
      projectLists += 1;
      return [{ id: "proj-1", name: "One", color: "#111111" }];
    },
    inferProjectIdsForMission() { return ["proj-1"]; },
    get(id) { return { id, name: "One", color: "#111111", memoryScopeId: null, repos: [] }; },
  };
  const memory = { sendAll() {}, state: { agents: [], runs: [] }, logCursors: new Map() };
  const engine = createMissions({ memory, refresh() {}, projects });
  const summary = engine.listSummary({ limit: MISSION_PAGE_DEFAULT, offset: 0, withMeta: true });
  assert.equal(summary.missions.length, 100);
  assert.equal(summary.total, 120);
  assert.equal(summary.limit, 100);
  assert.equal(summary.offset, 0);
  assert.equal(summary.activeCount, 1);
  assert.equal(summary.missions.some((m) => m.status === "running"), false);
  assert.equal(projectLists, 1);
  assert.equal(summary.missions[0].summaryView, true);
  assert.equal(summary.missions[0].projects[0].id, "proj-1");
  const rest = engine.listSummary({ limit: 100, offset: 100, withMeta: true });
  assert.equal(rest.missions.length, 20);
  assert.equal(rest.missions.some((m) => m.id === "msn_110" && m.status === "running"), true);
  const internal = engine.list();
  assert.equal(Array.isArray(internal), true);
  assert.equal(internal.length, 120);

  initRegistry({ memory, demoStore: { issues: [], runs: [], agents: [] } });
  const app = express();
  mountMissions(app, engine);
  httpServer = await listen(app);
  const port = httpServer.address().port;
  const listed = await fetch("http://127.0.0.1:" + port + "/api/missions?limit=10");
  const listedBody = await listed.json();
  assert.equal(listed.status, 200);
  assert.equal(listedBody.missions.length, 10);
  assert.equal(listedBody.total, 120);
  assert.equal(listedBody.limit, 10);
  assert.equal(listedBody.offset, 0);
  assert.equal(listedBody.activeCount, 1);
  // Without ?limit the list stays complete, as the dashboard callers expect.
  const unpaged = await fetch("http://127.0.0.1:" + port + "/api/missions");
  const unpagedBody = await unpaged.json();
  assert.equal(unpaged.status, 200);
  assert.equal(unpagedBody.missions.length, 120);
  assert.equal(unpagedBody.total, 120);
  assert.equal(typeof listedBody.archivedCount, "number");
  assert.equal(typeof listedBody.adapterMode, "string");
  assert.equal(typeof listedBody.supervisorApiConfigured, "boolean");
  const missing = await fetch("http://127.0.0.1:" + port + "/api/missions/msn_missing");
  const missingBody = await missing.json();
  assert.equal(missing.status, 404);
  assert.equal(typeof missingBody.error, "string");
  assert.equal("mission" in missingBody, false);

  // Local issues follow the run cap: open issues stay, finished ones are bounded.
  const oldIssues = [];
  for (let i = 0; i < 600; i++) {
    oldIssues.push({
      id: "iss_old_" + i,
      identifier: "LOCAL-" + (i + 1),
      title: "Old " + i,
      status: "done",
      priority: "medium",
      projectId: "proj-local",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
  }
  writeJson("local-state.json", {
    version: 1,
    issues: oldIssues,
    runs: [],
    approvals: [],
    activity: [],
    comments: {},
    seq: { issue: 600, approval: 0, activity: 0, comment: 0 },
  });
  const local = createLocalCliAdapter({ memory });
  const createdIssue = await local.createTask({ title: "Keep me open", status: "todo" });
  const snap = await local.getSnapshot();
  const open = snap.issues.filter((issue) => issue.status === "todo");
  assert.equal(snap.issues.length, 401);
  assert.equal(open.length, 1);
  assert.equal(open[0].id, createdIssue.id);
  assert.equal(snap.issues.filter((issue) => issue.status === "done").length, 400);

  // 6. VACUUM leaves the request path. Deletes still happen here.
  const db = openDatabase();
  const oldTs = new Date(Date.now() - 40 * 86400000).toISOString();
  db.prepare("INSERT INTO trigger_runs (id, trigger_id, ts, status, data) VALUES (?, ?, ?, ?, ?)").run(
    "tr_audit_old", "trg_audit", oldTs, "fired", "{}",
  );
  const retained = runRetention({ vacuum: true });
  assert.equal(retained.vacuum.mode, "child");
  assert.equal(retained.vacuum.started, true);
  assert.equal(retained.vacuum.beforeBytes, undefined);
  assert.ok(retained.triggerRuns >= 1);
  assert.equal(db.prepare("SELECT id FROM trigger_runs WHERE id = ?").get("tr_audit_old"), undefined);
  assert.equal(typeof db.prepare("SELECT COUNT(*) AS n FROM missions").get().n, "number");
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "../store/vacuum-child.js");
  const child = spawn(process.execPath, [script], {
    env: { SWARM_VACUUM_DB: path.join(dir, "swarm.sqlite") },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const childCode = await new Promise((resolve, reject) => {
    let err = "";
    child.stderr.on("data", (buf) => { err += buf.toString(); });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, err }));
  });
  assert.equal(childCode.code, 0, childCode.err);
  assert.equal(typeof db.prepare("SELECT COUNT(*) AS n FROM missions").get().n, "number");

  console.log("audit-2027-01-01: ok");
} finally {
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  if (savedPublicUrl == null) delete process.env.SWARM_PUBLIC_URL;
  else process.env.SWARM_PUBLIC_URL = savedPublicUrl;
}

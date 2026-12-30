#!/usr/bin/env node
// Topology head agent (headNodeId) validation, defaults and fallback, propagation to the mission,
// and role handbooks reaching the supervisor through its head node's role.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { guessHeadNode, resolveHeadNode, presetTopologies } from "../../server/store/topologies.js";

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
    env: { ...process.env, SWARM_DATA_DIR: dir, DASHBOARD_PASSWORD: "smoke-pass", PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "test", SWARM_ADAPTER: "demo", TELEGRAM_BOT_TOKEN: "", TELEGRAM_POLLING: "" },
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

async function stopServer(server) {
  if (!server || server.child.exitCode != null) return;
  server.child.kill("SIGTERM");
  await new Promise((r) => { server.child.once("exit", r); setTimeout(r, 3000); });
  if (server.child.exitCode == null) server.child.kill("SIGKILL");
}

async function client(server) {
  const base = "http://127.0.0.1:" + server.port;
  const login = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "smoke-pass" }) });
  assert.equal(login.status, 200);
  const cookie = String(login.headers.get("set-cookie") || "").split(";")[0];
  return async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null;
    try { json = await r.json(); } catch { /* empty */ }
    return { status: r.status, body: json };
  };
}

// --- pure resolution rules ---
const presets = Object.fromEntries(presetTopologies().map((p) => [p.id, p]));
assert.equal(resolveHeadNode(presets["preset-hub-spoke"]).id, "agent-supervisor");
assert.equal(resolveHeadNode(presets["preset-hierarchy"]).id, "agent-architect");
assert.equal(resolveHeadNode(presets["preset-pipeline-bus"]).id, "agent-planner");
assert.equal(resolveHeadNode(presets["preset-mesh-pair"]).id, "agent-watchdog", "fallback: the agent that directs others");
assert.equal(resolveHeadNode({ ...presets["preset-hierarchy"], headNodeId: "agent-fe-lead" }).id, "agent-fe-lead", "explicit head wins");
assert.equal(resolveHeadNode({ ...presets["preset-hierarchy"], headNodeId: "missing" }).id, "agent-architect", "dangling head falls back");
const peersOnly = { nodes: [{ id: "a", kind: "agent", label: "A", role: "coder" }, { id: "b", kind: "agent", label: "B", role: "reviewer" }], edges: [{ id: "p", from: "a", to: "b", kind: "peer" }] };
assert.equal(resolveHeadNode(peersOnly).id, "a", "no control links: first agent");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-topology-head-"));
let server;
try {
  server = await startServer(tmp);
  const api = await client(server);

  // create stores exactly one head; default when omitted
  let r = await api("POST", "/api/topologies", { name: "Head test", nodes: presets["preset-hierarchy"].nodes, edges: presets["preset-hierarchy"].edges });
  assert.equal(r.status, 201);
  const topoId = r.body.topology.id;
  assert.equal(r.body.topology.headNodeId, "agent-architect");

  r = await api("POST", "/api/topologies", { name: "Bad head", nodes: presets["preset-hierarchy"].nodes, edges: presets["preset-hierarchy"].edges, headNodeId: "mem-project" });
  assert.equal(r.status, 400, "memory node cannot be head");
  r = await api("POST", "/api/topologies", { name: "Bad head 2", nodes: presets["preset-hierarchy"].nodes, edges: presets["preset-hierarchy"].edges, headNodeId: "nope" });
  assert.equal(r.status, 400, "unknown node cannot be head");

  r = await api("PATCH", "/api/topologies/" + topoId, { headNodeId: "agent-be-lead" });
  assert.equal(r.status, 200);
  assert.equal(r.body.topology.headNodeId, "agent-be-lead");
  r = await api("PATCH", "/api/topologies/" + topoId, { headNodeId: "mem-mission" });
  assert.equal(r.status, 400);

  // deleting the head picks a new one
  const nodes = presets["preset-hierarchy"].nodes.filter((n) => n.id !== "agent-be-lead");
  const edges = presets["preset-hierarchy"].edges.filter((e) => e.from !== "agent-be-lead" && e.to !== "agent-be-lead");
  r = await api("PATCH", "/api/topologies/" + topoId, { nodes, edges, headNodeId: "agent-be-lead" });
  assert.equal(r.status, 200);
  assert.equal(r.body.topology.headNodeId, "agent-architect", "deleted head is replaced");

  // clone keeps the head
  r = await api("PATCH", "/api/topologies/" + topoId, { headNodeId: "agent-fe-lead" });
  assert.equal(r.body.topology.headNodeId, "agent-fe-lead");
  r = await api("POST", "/api/topologies/" + topoId + "/clone", {});
  assert.equal(r.body.topology.headNodeId, "agent-fe-lead");

  // mission gets the head node
  r = await api("POST", "/api/missions", { goal: "Check head propagation", topologyId: topoId, adapterMode: "demo" });
  assert.ok(r.status === 200 || r.status === 201, "mission created " + r.status + " " + JSON.stringify(r.body));
  const mission = r.body.mission || r.body;
  assert.equal(mission.supervisorNodeId, "agent-fe-lead");
  const got = await api("GET", "/api/missions/" + mission.id);
  assert.equal((got.body.mission || got.body).supervisorNodeId, "agent-fe-lead");

  // supervisor memory includes the handbook of the head node's role
  const canRead = async (missionId, role, entryId) => {
    const res = await api("GET", "/api/memory-scopes/entries/" + entryId + "?missionId=" + encodeURIComponent(missionId) + "&role=" + role + "&trackUse=0");
    return res.status === 200;
  };
  r = await api("PATCH", "/api/topologies/" + topoId, { headNodeId: "agent-architect" });
  assert.equal(r.body.topology.headNodeId, "agent-architect");
  r = await api("POST", "/api/missions", { goal: "Check supervisor handbook", topologyId: topoId, adapterMode: "demo" });
  const m2 = (r.body.mission || r.body).id;
  assert.equal(await canRead(m2, "supervisor", "mi_arch-split"), true, "supervisor gets Architect Handbook via head role");

  // moving the head to a lead: no lead handbook exists, so the supervisor gets none
  r = await api("PATCH", "/api/topologies/" + topoId, { headNodeId: "agent-fe-lead" });
  r = await api("POST", "/api/missions", { goal: "Check lead head handbook", topologyId: topoId, adapterMode: "demo" });
  const m3 = (r.body.mission || r.body).id;
  assert.equal(await canRead(m3, "supervisor", "mi_arch-split"), false, "lead head has no handbook");

  // handbook / role mapping: exact role match only
  const all = (await api("GET", "/api/memory-scopes")).body.scopes.filter((s) => s.scopeType === "handbook").map((s) => s.role).sort();
  assert.deepEqual(all, ["architect", "coder", "reviewer"]);
  assert.equal(await canRead(m2, "coder", "mi_coder-inspect"), true, "coder gets Coder Handbook");
  assert.equal(await canRead(m2, "reviewer", "mi_rev-states"), true, "reviewer gets Reviewer Handbook");
  for (const role of ["lead", "worker", "qa", "backend", "frontend"]) {
    const books = [];
    for (const entry of ["mi_arch-split", "mi_coder-inspect", "mi_rev-states"]) if (await canRead(m2, role, entry)) books.push(entry);
    assert.deepEqual(books, [], role + " should get no handbook");
  }

  console.log("topology-head smoke ok");
} finally {
  await stopServer(server);
  fs.rmSync(tmp, { recursive: true, force: true });
}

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
import { describeNodeLinks, resolveAgentNode, resolveHeadNode, resolveModelConfig, presetTopologies } from "../../server/store/topologies.js";

import { buildSupervisorMemoryContext, resolveActorScopes } from "../../server/store/memory-context.js";
import { resolveChecks } from "../../server/store/memory-checks.js";
import { DatabaseSync } from "node:sqlite";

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


  // A rejected update must leave the topology completely unchanged.
  const listTopo = async (id) => (await api("GET", "/api/topologies")).body.topologies.find((t) => t.id === id);
  const beforeBad = await listTopo(topoId);
  for (const badHead of ["missing", "mem-project", ["agent-architect"], 42]) {
    const bad = await api("PATCH", "/api/topologies/" + topoId, { name: "Should not apply", nodes: presets["preset-hierarchy"].nodes, edges: [], headNodeId: badHead });
    assert.equal(bad.status, 400, "invalid head rejected: " + JSON.stringify(badHead));
    assert.deepEqual(await listTopo(topoId), beforeBad, "rejected update changes nothing");
  }

  // Editing keeps node fields and the current head; an existing mission keeps its original head.
  const customNodes = structuredClone(presets["preset-hierarchy"].nodes);
  Object.assign(customNodes.find((n) => n.id === "agent-fe-lead"), { agentId: "agt_explicit_head", model: "custom-model", modelTier: "fast" });
  r = await api("POST", "/api/topologies", { name: "Save fields", description: "keep me", nodes: customNodes, edges: presets["preset-hierarchy"].edges, headNodeId: "agent-fe-lead" });
  assert.equal(r.status, 201);
  const fieldsId = r.body.topology.id;
  r = await api("PATCH", "/api/topologies/" + fieldsId, { name: "Save fields renamed" });
  assert.equal(r.body.topology.headNodeId, "agent-fe-lead");
  assert.equal(r.body.topology.description, "keep me");
  assert.deepEqual(r.body.topology.nodes.find((n) => n.id === "agent-fe-lead"), customNodes.find((n) => n.id === "agent-fe-lead"));
  assert.deepEqual(r.body.topology.nodes.find((n) => n.id === "mem-domain-fe"), customNodes.find((n) => n.id === "mem-domain-fe"));

  r = await api("POST", "/api/missions", { goal: "Supervisor reads the selected head", topologyId: fieldsId, adapterMode: "demo" });
  const fieldsMission = r.body.mission || r.body;
  assert.equal(fieldsMission.supervisorNodeId, "agent-fe-lead");
  assert.notEqual(fieldsMission.supervisorAgentId, "agt_explicit_head", "head node does not swap the supervisor agent");
  // Distinct domain memories show which node the supervisor reads.
  r = await api("POST", "/api/memory-scopes", { id: "domain-head-only", name: "Head only", scopeType: "domain", items: [{ id: "mi_head_only", key: "head-only", text: "Only the selected head reads this." }] });
  assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.body));
  r = await api("POST", "/api/memory-scopes", { id: "domain-architect-only", name: "Architect only", scopeType: "domain", items: [{ id: "mi_architect_only", key: "architect-only", text: "Only the architect reads this." }] });
  assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.body));
  const separateNodes = [...customNodes,
    { id: "mem-head-only", kind: "memory", label: "Head only", scopeType: "domain", scopeId: "domain-head-only" },
    { id: "mem-architect-only", kind: "memory", label: "Architect only", scopeType: "domain", scopeId: "domain-architect-only" }];
  const separateEdges = [...presets["preset-hierarchy"].edges,
    { id: "e-head-only", from: "agent-fe-lead", to: "mem-head-only", kind: "memory", access: "RW" },
    { id: "e-architect-only", from: "agent-architect", to: "mem-architect-only", kind: "memory", access: "RW" },
    { id: "peer-fe", from: "agent-fe-lead", to: "agent-be-lead", kind: "peer" }];
  r = await api("PATCH", "/api/topologies/" + fieldsId, { nodes: separateNodes, edges: separateEdges });
  assert.equal(r.status, 200);
  assert.equal(await canRead(fieldsMission.id, "supervisor", "mi_head_only"), true, "supervisor memory tool reads the selected head's memory");
  assert.equal(await canRead(fieldsMission.id, "supervisor", "mi_architect_only"), false, "supervisor memory tool does not read the old guessed node's memory");
  r = await api("POST", "/api/missions/" + fieldsMission.id + "/mailbox", { from: "supervisor", to: "lead", message: "hello lead" });
  assert.ok(!r.body?.denied, "supervisor peer message uses the selected head: " + JSON.stringify(r.body).slice(0, 500));

  r = await api("PATCH", "/api/topologies/" + fieldsId, { headNodeId: "agent-architect" });
  r = await api("GET", "/api/missions/" + fieldsMission.id);
  assert.equal(r.body.mission.supervisorNodeId, "agent-fe-lead", "mission keeps the head chosen at creation");

  // Legacy topologies: presets have no stored head; starting a mission resolves one without rewriting them.
  for (const [legacyId, expected] of [["preset-hierarchy", "agent-architect"], ["preset-mesh-pair", "agent-watchdog"], ["preset-pipeline-bus", "agent-planner"]]) {
    assert.equal((await listTopo(legacyId)).headNodeId, undefined);
    const lm = await api("POST", "/api/missions", { goal: "Legacy topology", topologyId: legacyId, adapterMode: "demo" });
    assert.equal((lm.body.mission || lm.body).supervisorNodeId, expected, legacyId);
    assert.equal((await listTopo(legacyId)).headNodeId, undefined, "reading a legacy topology does not store a head");
  }
  r = await api("POST", "/api/topologies/preset-mesh-pair/clone", {});
  assert.equal(r.body.topology.headNodeId, "agent-watchdog", "clone of a legacy topology stores its effective head");

  // Two generic worker nodes with the same name are distinguished by their parent branches when spawning.
  const twins = structuredClone(presets["preset-hierarchy"]);
  twins.nodes.find((n) => n.id === "agent-be-workers").label = "npc's";
  twins.nodes.find((n) => n.id === "agent-fe-workers").label = "npc's";
  const { resolveSpawnNode } = await import("../../server/store/topologies.js");
  const access = (actor) => describeNodeLinks(twins, resolveSpawnNode(twins, actor).node).memories.map((m) => m.scopeId + ":" + m.access).sort();
  for (const role of ["coder", "reviewer", "qa", "researcher"]) {
    const front = { kind: "worker", role, label: "Frontend login page" };
    assert.equal(resolveSpawnNode(twins, front).node.id, "agent-fe-workers", role + " resolves to the Front worker node");
    assert.equal(resolveModelConfig(twins, { ...front, nodeId: "agent-fe-workers" }).nodeId, "agent-fe-workers");
  }
  assert.deepEqual(access({ kind: "worker", role: "coder", label: "Frontend login page" }), ["domain-ui:R", "mission:RW"], "Front worker gets Front domain memory");
  assert.equal(resolveSpawnNode(twins, { kind: "worker", role: "coder", label: "Improve the app" }).ambiguous.length, 2);
  assert.deepEqual(access({ kind: "worker", role: "coder", label: "Frontend login page", nodeId: "agent-fe-workers" }), ["domain-ui:R", "mission:RW"], "explicit node id selects Front");
  console.log("npc's resolution: Front workers without an explicit node resolve to the Front worker node");

  // Check entries in handbooks are self-checks, not supervisor memory text; duplicate attachment stays single.
  const handbook = { id: "handbook-coder", scopeType: "handbook", role: "coder", items: [
    { id: "h1", key: "step", text: "HANDBOOK-STEP", type: "handbook-step", status: "active" },
    { id: "h2", key: "check", checkId: "check", text: "CHECK-ENTRY", type: "check", status: "active" },
  ] };
  const fakeScopes = {
    list: () => [handbook],
    getHandbooksForRole: (role) => role === "coder" ? [handbook, handbook] : [],
    findMatchingDomainScopes: () => [],
    search: () => ({ results: [] }),
  };
  const resolvedHb = resolveActorScopes({ memoryScopes: fakeScopes, describedMemories: [{ scopeId: handbook.id, scopeType: "project", access: "R" }], role: "coder" });
  assert.equal(resolvedHb.filter((x) => x.scope.id === handbook.id).length, 1, "handbook attached once");
  assert.equal(resolvedHb[0].access, "R");
  const hbContext = buildSupervisorMemoryContext({ memoryScopes: fakeScopes, resolvedScopes: resolvedHb, mission: { title: "", goal: "" }, budgetTokens: 500 });
  assert.equal(hbContext.text.split("HANDBOOK-STEP").length - 1, 1);
  assert.ok(!hbContext.text.includes("CHECK-ENTRY"), "check entries stay out of supervisor memory context");
  assert.ok(hbContext.chars <= 2000);
  assert.ok(resolveChecks({ scopes: [handbook] }).applied.some((c) => c.text === "CHECK-ENTRY"), "check entry remains a self-check");

  // Persist across restart and load a topology written before headNodeId existed.
  await stopServer(server);
  {
    const db = new DatabaseSync(path.join(tmp, "swarm.sqlite"));
    const storedMission = JSON.parse(db.prepare("SELECT data FROM missions WHERE id = ?").get(fieldsMission.id).data);
    assert.equal(storedMission.supervisorNodeId, "agent-fe-lead", "mission head is persisted");
    db.close();
  }
  server = await startServer(tmp);
  const api2 = await client(server);
  r = await api2("GET", "/api/topologies");
  assert.equal(r.body.topologies.find((t) => t.id === fieldsId).headNodeId, "agent-architect");
  r = await api2("GET", "/api/missions/" + fieldsMission.id);
  assert.equal(r.body.mission.supervisorNodeId, "agent-fe-lead");

  console.log("topology-head smoke ok");
} finally {
  await stopServer(server);
  fs.rmSync(tmp, { recursive: true, force: true });
}

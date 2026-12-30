// Smoke test: unified roles registry, idempotent migration, supervisor role validation
// (no silent coder fallback), baseType behaviour, and explicit worker -> topology node assignment.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-roles-smoke-"));
process.env.SWARM_DATA_DIR = tmpDir;

const { openDatabase } = await import("../../server/store/db.js");
openDatabase();

const { createMemoryScopes } = await import("../../server/store/memory-scopes.js");
const { createTopologies, resolveAgentNode, presetTopologies } = await import("../../server/store/topologies.js");
const { createRoles, workerBaseType } = await import("../../server/store/roles.js");
const { createMissions } = await import("../../server/store/missions.js");
const { selfCheckApplies, isReviewerLike } = await import("../../server/store/self-check.js");

const memoryScopes = createMemoryScopes();
const topologies = createTopologies();
const roles = createRoles({ memoryScopes });

// 1. Default built-in roles seeded & handbooks linked
const initial = roles.list();
const ids = new Set(initial.map((r) => r.id));
for (const expected of [
  "coder", "reviewer", "researcher", "qa", "architect", "supervisor",
  "lead", "worker", "backend", "frontend", "planner", "watchdog",
]) {
  assert.ok(ids.has(expected), "missing default role: " + expected);
}
const coder = roles.get("coder");
assert.equal(coder.baseType, "code");
assert.equal(coder.handbookScopeId, "handbook-coder");
assert.ok(coder.handbookStepCount > 0, "coder handbook steps should be counted");
const frontendRole = roles.get("frontend");
assert.equal(frontendRole.inheritedFromRole, "coder");
assert.equal(frontendRole.inheritedCheckCount, coder.ownCheckCount);
assert.equal(frontendRole.checkCount, coder.ownCheckCount);

// 2. CRUD & handbook creation
const sec = roles.create({
  name: "Security Auditor",
  icon: "shield",
  color: "#f472b6",
  baseType: "review",
  modelTier: "reasoning",
  createHandbook: true,
});
assert.equal(sec.id, "security-auditor");
assert.equal(sec.baseType, "review");
assert.equal(sec.handbookScopeId, "handbook-security-auditor");

const secUpdated = roles.update(sec.id, { name: "Sec Audit", modelTier: "balanced" });
assert.equal(secUpdated.name, "Sec Audit");
assert.equal(secUpdated.modelTier, "balanced");

assert.throws(() => roles.remove("coder"), /built-in role cannot be deleted/);

// 3. Idempotent migration of free-text roles across topologies, agents, and handbooks
const customTopo = topologies.create({
  name: "Migration Test Topo",
  nodes: [
    { id: "n-sup", kind: "agent", label: "Supervisor", role: "Supervisor", x: 100, y: 20 },
    { id: "n-be", kind: "agent", label: "Backend Workers", role: "Backend", x: 40, y: 200 },
    { id: "n-fe", kind: "agent", label: "Front - Slave 1", role: "Front Custom", x: 260, y: 200 },
  ],
  edges: [
    { id: "e1", from: "n-sup", to: "n-be", kind: "control" },
    { id: "e2", from: "n-sup", to: "n-fe", kind: "control" },
  ],
});

const fakeAgents = [{ id: "agt_1", name: "Ops Bot", role: "DevOps" }];
const fakeLocalCli = {
  listAgents: () => fakeAgents,
  updateAgent: (id, patch) => {
    const a = fakeAgents.find((x) => x.id === id);
    if (a) Object.assign(a, patch);
  },
};

const mig1 = roles.migrate({ topologies, localCli: fakeLocalCli, memoryScopes });
assert.ok(mig1.addedRoles.includes("front-custom"), "should create front-custom role");
assert.ok(mig1.addedRoles.includes("devops"), "should create devops role");
assert.equal(mig1.normalizedTopologies, 1);
assert.equal(mig1.normalizedAgents, 1);
assert.equal(fakeAgents[0].role, "devops");

const migratedTopo = topologies.get(customTopo.id);
assert.equal(migratedTopo.nodes.find((n) => n.id === "n-be").role, "backend");
assert.equal(migratedTopo.nodes.find((n) => n.id === "n-fe").role, "front-custom");

// Second run must be a complete no-op (idempotent & deploy-overlap safe)
const mig2 = roles.migrate({ topologies, localCli: fakeLocalCli, memoryScopes });
assert.equal(mig2.addedRoles.length, 0);
assert.equal(mig2.normalizedTopologies, 0);
assert.equal(mig2.normalizedAgents, 0);
assert.equal(mig2.normalizedHandbooks, 0);

// 4. Explicit worker -> topology node assignment (fixes the "Front - Slave 1" bug)
const domBe = memoryScopes.create({ id: "dom-be", name: "Backend Domain", scopeType: "domain", fileGlobs: ["server/**"] });
const domFe = memoryScopes.create({ id: "dom-fe", name: "Frontend Domain", scopeType: "domain", fileGlobs: ["web/**"] });
const hbFe = roles.ensureHandbook("frontend");
memoryScopes.appendItem(hbFe.id, { type: "handbook-step", text: "Check 390px mobile layout." });

const treeTopo = topologies.create({
  name: "Hierarchy Bug Repro",
  nodes: [
    { id: "head", kind: "agent", label: "Architect", role: "architect", x: 300, y: 20 },
    { id: "be-slave", kind: "agent", label: "Backend - Slave 1", role: "worker", agentId: "agt-be", x: 80, y: 200 },
    { id: "fe-slave", kind: "agent", label: "Front - Slave 1", role: "worker", agentId: "agt-fe", x: 520, y: 200 },
    { id: "m-be", kind: "memory", label: "Backend Memory", scopeType: "domain", scopeId: domBe.id, x: 80, y: 340 },
    { id: "m-fe", kind: "memory", label: "Frontend Memory", scopeType: "domain", scopeId: domFe.id, x: 520, y: 340 },
  ],
  edges: [
    { id: "c1", from: "head", to: "be-slave", kind: "control" },
    { id: "c2", from: "head", to: "fe-slave", kind: "control" },
    { id: "e-be", from: "be-slave", to: "m-be", kind: "memory", access: "RW" },
    { id: "e-fe", from: "fe-slave", to: "m-fe", kind: "memory", access: "RW" },
  ],
});

// 4a. Agent-bound resolution picks Front - Slave 1, NOT Backend - Slave 1
assert.equal(resolveAgentNode(treeTopo, { kind: "worker", role: "worker", agentId: "agt-fe" })?.id, "fe-slave");
// 4b. Label-disambiguated resolution picks Front - Slave 1 even without agentId
assert.equal(resolveAgentNode(treeTopo, { kind: "worker", role: "worker", label: "Front - Slave 1: fix header" })?.id, "fe-slave");

// 5. Mission supervisor role validation (no silent coder fallback) + baseType + assignWorkerNode
const memory = {
  state: {
    agents: [
      { id: "agt-be", name: "Backend", role: "backend", rawStatus: "idle" },
      { id: "agt-fe", name: "Frontend", role: "frontend", rawStatus: "idle" },
    ],
  },
  sendAll() {},
};
const missions = createMissions({ memory, refresh: () => {}, topologies, memoryScopes, roles });
const msn = missions.create({
  title: "Roles Test Mission",
  goal: "Test role validation and branch memory isolation",
  topologyId: treeTopo.id,
  adapterMode: "demo",
});

// Unknown role must NOT silently become coder
await missions.applyAction(msn.id, { type: "spawn_worker", title: "Bad Role Task", role: "nonexistent-wizard", prompt: "do something" });
const afterBad = missions.get(msn.id);
assert.equal(afterBad.workers.length, 0, "unknown role must not spawn a coder worker");
assert.ok(afterBad.decisions.some((d) => d.action === "invalid_role"), "should record invalid_role decision");

// Valid custom review role behaves as review baseType
await missions.applyAction(msn.id, { type: "spawn_worker", title: "Audit PR", role: "security-auditor", nodeId: "be-slave", prompt: "audit" });
const afterSec = missions.get(msn.id);
assert.equal(afterSec.workers.length, 1);
assert.equal(afterSec.workers[0].role, "security-auditor");
assert.equal(afterSec.workers[0].baseType, "review");
assert.equal(workerBaseType(afterSec.workers[0], roles), "review");
assert.equal(isReviewerLike(afterSec.workers[0]), true);
assert.equal(selfCheckApplies(afterSec.workers[0]), false);

// Spawn frontend worker explicitly pinned to fe-slave
await missions.applyAction(msn.id, {
  type: "spawn_worker",
  title: "Build navbar",
  role: "frontend",
  nodeId: "fe-slave",
  prompt: "update web/src/App.jsx",
});
const afterFe = missions.get(msn.id);
const feWorker = afterFe.workers.find((w) => w.role === "frontend");
assert.ok(feWorker, "frontend worker should be spawned");
assert.equal(feWorker.baseType, "code");
assert.equal(feWorker.topologyNodeId, "fe-slave");
assert.equal(selfCheckApplies(feWorker), true);

const feScopes = missions.allowedScopeIdsForActor(msn.id, {
  kind: "worker",
  role: feWorker.role,
  label: feWorker.title,
  nodeId: feWorker.topologyNodeId,
  agentId: feWorker.agentId,
});
assert.ok(feScopes.includes(domFe.id), "Front - Slave 1 worker must get Frontend Memory");
assert.ok(!feScopes.includes(domBe.id), "Front - Slave 1 worker must NOT get Backend Memory");
assert.ok(feScopes.includes(hbFe.id), "frontend worker must get frontend handbook");

// Reassign worker explicitly via assignWorkerNode
const reassigned = missions.assignWorkerNode(msn.id, feWorker.id, "be-slave");
assert.equal(reassigned.workers.find((w) => w.id === feWorker.id).topologyNodeId, "be-slave");
const beScopes = missions.allowedScopeIdsForActor(msn.id, {
  kind: "worker",
  role: feWorker.role,
  label: feWorker.title,
  nodeId: "be-slave",
});
assert.ok(beScopes.includes(domBe.id), "reassigned worker must now get Backend Memory");
assert.ok(!beScopes.includes(domFe.id), "reassigned worker must no longer get Frontend Memory");

// 6. Regression test (PR #60 review): fallback matchAgent must not hijack node resolution
const singleAgentTopo = topologies.create({
  name: "Single Agent Fallback Topo",
  nodes: [
    { id: "n-be", kind: "agent", label: "Backend", role: "backend", agentId: "agt-only", x: 60, y: 120 },
    { id: "n-fe", kind: "agent", label: "Frontend", role: "frontend", x: 320, y: 120 },
  ],
  edges: [],
});
const singleMem = {
  state: { agents: [{ id: "agt-only", name: "Only Agent", role: "backend", rawStatus: "idle" }] },
  sendAll() {},
};
const singleMissions = createMissions({ memory: singleMem, refresh: () => {}, topologies, memoryScopes, roles });
const sm = singleMissions.create({
  title: "single-agent-fallback",
  goal: "Spawn frontend worker when only backend agent exists",
  topologyId: singleAgentTopo.id,
  adapterMode: "demo",
});
await singleMissions.applyAction(sm.id, { type: "spawn_worker", title: "Fix button", role: "frontend", prompt: "fix ui" });
const smAfter = singleMissions.get(sm.id);
assert.equal(smAfter.workers.length, 1);
assert.equal(smAfter.workers[0].topologyNodeId, "n-fe", "frontend worker must resolve to frontend node, not backend node bound to fallback agent");
assert.equal(resolveAgentNode(singleAgentTopo, { kind: "worker", role: "frontend", agentId: "agt-only" })?.id, "n-fe");

// 7. Copy of the production Hierarchy: identical workers under different leads.
{
  const prod = {
    nodes: [
      {"id": "agent-architect", "kind": "agent", "label": "Master", "x": 366, "y": 16, "role": "architect", "modelTier": "reasoning"},
      {"id": "agent-be-lead", "kind": "agent", "label": "Backend - Slave 0", "x": 102, "y": 127, "role": "lead", "modelTier": "reasoning"},
      {"id": "agent-fe-lead", "kind": "agent", "label": "Front - Slave 1", "x": 599, "y": 100, "role": "lead", "modelTier": "reasoning"},
      {"id": "mem-project", "kind": "memory", "label": "Project Memory", "x": 370, "y": 152, "scopeType": "project"},
      {"id": "mem-domain-be", "kind": "memory", "label": "QA & Review", "x": 3, "y": 226, "scopeType": "domain", "scopeId": "domain-qa"},
      {"id": "mem-domain-fe", "kind": "memory", "label": "UI / Design System", "x": 726, "y": 222, "scopeType": "domain", "scopeId": "domain-ui"},
      {"id": "agent-be-workers", "kind": "agent", "label": "npc's", "x": 102, "y": 379, "role": "worker", "modelTier": "balanced"},
      {"id": "agent-fe-workers", "kind": "agent", "label": "npc's", "x": 604, "y": 379, "role": "worker", "modelTier": "balanced"},
      {"id": "mem-mission", "kind": "memory", "label": "Blackboard", "x": 369, "y": 332, "scopeType": "mission"},
      {"id": "mem_t0yujz", "kind": "memory", "label": "General Shit", "x": 8, "y": 11, "scopeType": "global"},
    ],
    edges: [
      {"id": "e-arch-be", "from": "agent-architect", "to": "agent-be-lead", "kind": "control"},
      {"id": "e-arch-fe", "from": "agent-architect", "to": "agent-fe-lead", "kind": "control"},
      {"id": "e-be-workers", "from": "agent-be-lead", "to": "agent-be-workers", "kind": "control"},
      {"id": "e-fe-workers", "from": "agent-fe-lead", "to": "agent-fe-workers", "kind": "control"},
      {"id": "e-arch-mission", "from": "agent-architect", "to": "mem-mission", "kind": "memory", "access": "RW"},
      {"id": "e-be-domain", "from": "agent-be-lead", "to": "mem-domain-be", "kind": "memory", "access": "RW"},
      {"id": "e-be-mission", "from": "agent-be-lead", "to": "mem-mission", "kind": "memory", "access": "R"},
      {"id": "e-fe-domain", "from": "agent-fe-lead", "to": "mem-domain-fe", "kind": "memory", "access": "RW"},
      {"id": "e-fe-mission", "from": "agent-fe-lead", "to": "mem-mission", "kind": "memory", "access": "R"},
      {"id": "e-bew-domain", "from": "agent-be-workers", "to": "mem-domain-be", "kind": "memory", "access": "R"},
      {"id": "e-bew-project", "from": "agent-be-workers", "to": "mem-project", "kind": "memory", "access": "R"},
      {"id": "e-few-domain", "from": "agent-fe-workers", "to": "mem-domain-fe", "kind": "memory", "access": "R"},
      {"id": "e-few-project", "from": "agent-fe-workers", "to": "mem-project", "kind": "memory", "access": "R"},
      {"id": "e_7apuwp", "from": "agent-architect", "to": "mem-project", "kind": "memory", "access": "RW"},
      {"id": "e_fn3cya", "from": "agent-architect", "to": "mem_t0yujz", "kind": "memory", "access": "R"},
      {"id": "e_k0b057", "from": "agent-be-workers", "to": "mem-mission", "kind": "memory", "access": "R"},
      {"id": "e_exwaum", "from": "agent-fe-workers", "to": "mem-mission", "kind": "memory", "access": "R"},
      {"id": "e_4irn81", "from": "agent-fe-lead", "to": "mem-project", "kind": "memory", "access": "RW"},
      {"id": "e_rakj3f", "from": "agent-be-lead", "to": "mem-project", "kind": "memory", "access": "RW"},
      {"id": "e_8f7r5q", "from": "agent-be-workers", "to": "agent-be-lead", "kind": "peer"},
      {"id": "e_uxd769", "from": "agent-fe-workers", "to": "agent-fe-lead", "kind": "peer"},
    ],
  };
  topologies.update("preset-hierarchy", prod);
  const prodMission = missions.create({ title: "Production tree", goal: "Route work to the right branch", topologyId: "preset-hierarchy", adapterMode: "demo", maxWorkers: 12 });
  const spawn = async (action) => {
    await missions.applyAction(prodMission.id, { type: "spawn_worker", prompt: "test", ...action });
    return missions.get(prodMission.id);
  };
  await spawn({ title: "Build login form", role: "frontend", nodeId: null });
  await spawn({ title: "Add storage", role: "backend" });
  await spawn({ title: "Frontend navbar", role: "coder" });
  await spawn({ title: "Backend migration", role: "coder" });
  let state = await spawn({ title: "Fix shared issue", role: "coder" });
  assert.deepEqual(state.workers.map((w) => w.topologyNodeId), ["agent-fe-workers", "agent-be-workers", "agent-fe-workers", "agent-be-workers"]);
  const rejected = state.decisions.filter((d) => d.action === "ambiguous_node");
  assert.equal(rejected.length, 1);
  const supPrompt = missions.promptFor(prodMission.id, { kind: "supervisor" });
  assert.ok(supPrompt.includes("SERVER REJECTED NODE:") && supPrompt.includes("Retry with nodeId"));
  for (const s of ["agent-be-workers", "agent-fe-workers", "Backend - Slave 0", "agent-be-lead", "Front - Slave 1", "agent-fe-lead"]) {
    assert.ok(supPrompt.includes(s), "supervisor prompt includes " + s);
  }
  for (const s of ["agent-be-workers", "agent-fe-workers"]) assert.ok(rejected[0].reason.includes(s));
  const fe = state.workers[0];
  const feAccess = missions.allowedScopeIdsForActor(prodMission.id, { kind: "worker", role: fe.role, label: fe.title, nodeId: fe.topologyNodeId });
  assert.ok(feAccess.includes("domain-ui") && !feAccess.includes("domain-qa"));

  state = await spawn({ title: "Fix shared issue", role: "coder", nodeId: "agent-fe-workers" });
  state = await spawn({ title: "Frontend explicit override", role: "frontend", nodeId: "agent-be-workers" });
  assert.deepEqual(state.workers.slice(-2).map((w) => w.topologyNodeId), ["agent-fe-workers", "agent-be-workers"]);

  await missions.applyAction(prodMission.id, { type: "request_review", workerId: fe.id });
  assert.equal(missions.get(prodMission.id).workers.at(-1).topologyNodeId, "agent-fe-workers", "review follows the reviewed worker's branch");

  // New missions on the same tree stop after repeated ambiguous requests.
  const loop = missions.create({ title: "Loop guard", goal: "test", topologyId: "preset-hierarchy", adapterMode: "demo", pipelineRunId: "run-test" });
  for (let i = 0; i < 3; i++) {
    await missions.applyAction(loop.id, { type: "spawn_worker", title: "Unclear task", role: "coder", prompt: "test" });
    if (i < 2) assert.equal(missions.get(loop.id).status, "running");
  }
  assert.equal(missions.get(loop.id).status, "waiting_human");
  assert.equal(missions.get(loop.id).workers.length, 0);
}

// Single-node topologies, other presets and equally privileged nodes still spawn ambiguous titles.
{
  const single = topologies.create({ name: "Single", nodes: [{ id: "only", kind: "agent", label: "Only", role: "worker", x: 0, y: 0 }], edges: [] });
  for (const topologyId of [single.id, "preset-hub-spoke", "preset-mesh-pair", "preset-pipeline-bus"]) {
    const m = missions.create({ title: "Compatible " + topologyId, goal: "test", topologyId, adapterMode: "demo", pipelineRunId: "run-playbook" });
    await missions.applyAction(m.id, { type: "spawn_worker", title: "Do the task", role: "coder", prompt: "test" });
    assert.equal(missions.get(m.id).workers.length, 1, topologyId);
  }
  topologies.update("preset-hierarchy", {
    nodes: presetTopologies().find((t) => t.id === "preset-hierarchy").nodes,
  });
  const preset = missions.create({ title: "Default hierarchy", goal: "test", topologyId: "preset-hierarchy", adapterMode: "demo" });
  await missions.applyAction(preset.id, { type: "spawn_worker", title: "Implement screen", role: "frontend", prompt: "test" });
  assert.equal(missions.get(preset.id).workers[0].topologyNodeId, "agent-fe-workers");

  const twinNodes = prodTwins();
  function prodTwins() { return ["a", "b"].map((id) => ({ id, kind: "agent", label: "npc's", role: "worker", x: 0, y: 0 })); }
  const equal = topologies.create({ name: "Equal twins", nodes: twinNodes, edges: [] });
  const em = missions.create({ title: "Equal", goal: "test", topologyId: equal.id, adapterMode: "demo" });
  await missions.applyAction(em.id, { type: "spawn_worker", title: "Do the task", role: "coder", prompt: "test" });
  assert.equal(missions.get(em.id).workers.length, 1);
}

// Clean up custom role deletion
const del = roles.remove(sec.id);
assert.equal(del.deleted, "security-auditor");

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log("roles-registry smoke: OK");

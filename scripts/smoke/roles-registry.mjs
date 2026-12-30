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
const { createTopologies, resolveAgentNode } = await import("../../server/store/topologies.js");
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
await missions.applyAction(msn.id, { type: "spawn_worker", title: "Audit PR", role: "security-auditor", prompt: "audit" });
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

// Clean up custom role deletion
const del = roles.remove(sec.id);
assert.equal(del.deleted, "security-auditor");

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log("roles-registry smoke: OK");

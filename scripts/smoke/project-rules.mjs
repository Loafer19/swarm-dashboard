#!/usr/bin/env node
// Project rules: normalization, prompt injection, and mission launch defaults.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-project-rules-"));
process.env.SWARM_DATA_DIR = tmp;
process.env.SWARM_SUPERVISOR_PROMPT_CAP = "8000";

const { openDatabase } = await import("../../server/store/db.js");
openDatabase();

const {
  normalizeProjectRules,
  projectRulesActive,
  renderProjectRulesBlock,
  applyProjectRulesPrompt,
  projectLaunchViolation,
  createProjects,
} = await import("../../server/store/projects.js");
const { createMissions } = await import("../../server/store/missions.js");
const { readJson, writeJson } = await import("../../server/store/data-dir.js");

const CAP = 8000;
let checks = 0;
const pending = [];
const check = (name, fn) => {
  const pass = () => {
    checks += 1;
    console.log("  ok " + name);
  };
  const result = fn();
  if (result && typeof result.then === "function") {
    pending.push(result.then(pass));
    return;
  }
  pass();
};

const sample = {
  budgetCapUsd: " 12.5 ",
  allowedNodes: [" local ", "local", "gpu-1", "", "gpu-1"],
  allowedClis: ["Grok", "nope", "claude", "GROK", "custom"],
  branchRules: [
    { glob: " Modules/Multimodal/** ", baseBranch: " feat/multimodal " },
    { glob: "", baseBranch: "main" },
    { glob: "web/**", baseBranch: "" },
    { baseBranch: "main" },
    null,
    { glob: "server/**", baseBranch: "main" },
  ],
  commitAuthorName: "  Ada Lovelace  ",
  commitAuthorEmail: " ada@example.com ",
  prDraftByDefault: true,
  conventions: "  prefer small diffs  ",
};

check("normalize trims, dedupes, and drops unknown values", () => {
  const rules = normalizeProjectRules(sample);
  assert.deepEqual(rules, {
    budgetCapUsd: 12.5,
    allowedNodes: ["local", "gpu-1"],
    allowedClis: ["grok", "claude"],
    branchRules: [
      { glob: "Modules/Multimodal/**", baseBranch: "feat/multimodal" },
      { glob: "server/**", baseBranch: "main" },
    ],
    commitAuthorName: "Ada Lovelace",
    commitAuthorEmail: "ada@example.com",
    prDraftByDefault: true,
    conventions: "prefer small diffs",
  });
  assert.deepEqual(normalizeProjectRules(rules), rules);
});

check("missing rules stay missing and empty rules are inactive", () => {
  assert.equal(normalizeProjectRules(undefined), null);
  assert.equal(normalizeProjectRules(null), null);
  const empty = normalizeProjectRules({});
  assert.equal(empty.budgetCapUsd, null);
  assert.deepEqual(empty.allowedNodes, []);
  assert.deepEqual(empty.allowedClis, []);
  assert.deepEqual(empty.branchRules, []);
  assert.equal(empty.prDraftByDefault, false);
  assert.equal(empty.conventions, "");
  assert.equal(projectRulesActive(empty), false);
  assert.equal(projectRulesActive(null), false);
  assert.equal(renderProjectRulesBlock(empty), "");
});

check("budget and email are validated", () => {
  assert.equal(normalizeProjectRules({ budgetCapUsd: 0 }).budgetCapUsd, 0);
  assert.equal(projectRulesActive(normalizeProjectRules({ budgetCapUsd: 0 })), true);
  assert.throws(() => normalizeProjectRules({ budgetCapUsd: -1 }), /finite number >= 0/);
  assert.throws(() => normalizeProjectRules({ budgetCapUsd: "nope" }), /finite number >= 0/);
  assert.throws(() => normalizeProjectRules({ commitAuthorEmail: "not-an-email" }), /must contain @/);
  assert.throws(() => normalizeProjectRules("rules"), /must be an object/);
  const lenient = normalizeProjectRules({ commitAuthorEmail: "not-an-email", budgetCapUsd: -4 }, { strict: false });
  assert.equal(lenient.commitAuthorEmail, "");
  assert.equal(lenient.budgetCapUsd, null);
});

check("conventions are capped at 4000 characters", () => {
  const rules = normalizeProjectRules({ conventions: "x".repeat(4500) });
  assert.equal(rules.conventions.length, 4000);
});

check("prompt block omits unrestricted lines", () => {
  const text = renderProjectRulesBlock(normalizeProjectRules({
    budgetCapUsd: 0,
    branchRules: [{ glob: "Modules/Multimodal/**", baseBranch: "feat/multimodal" }],
    commitAuthorName: "Ada",
    commitAuthorEmail: "ada@example.com",
    prDraftByDefault: true,
    conventions: "ship small",
  }));
  assert.match(text, /^Project rules:/);
  assert.match(text, /Budget cap: \$0\.00 per mission/);
  assert.match(text, /Modules\/Multimodal\/\*\* -> feat\/multimodal/);
  assert.match(text, /Commit author: Ada <ada@example.com>/);
  assert.match(text, /draft by default/);
  assert.match(text, /Conventions: ship small/);
  assert.doesNotMatch(text, /Allowed nodes/);
  assert.doesNotMatch(text, /Allowed CLIs/);
});

check("truncation cuts conventions before branch rules and stays under the cap", () => {
  const rules = normalizeProjectRules({
    budgetCapUsd: 25,
    branchRules: [
      { glob: "Modules/Multimodal/**", baseBranch: "feat/multimodal" },
      { glob: "web/**", baseBranch: "feat/web" },
      { glob: "server/**", baseBranch: "feat/server" },
    ],
    conventions: "keep this head. " + ("pad ".repeat(80)) + "TAILMARKER",
  });
  const full = renderProjectRulesBlock(rules);
  assert.ok(full.includes("TAILMARKER"));
  const capped = renderProjectRulesBlock(rules, { maxChars: 220 });
  assert.ok(capped.length <= 220, capped.length + " " + capped);
  assert.match(capped, /Modules\/Multimodal\/\*\* -> feat\/multimodal/);
  assert.doesNotMatch(capped, /TAILMARKER/);
  const base = "MISSION-BODY";
  const room = 260;
  const joined = applyProjectRulesPrompt(base, rules, base.length + room);
  assert.ok(joined.length <= base.length + room);
  assert.ok(joined.startsWith("Project rules:"));
  assert.ok(joined.endsWith(base));
  assert.match(joined, /Modules\/Multimodal\/\*\* -> feat\/multimodal/);
  assert.doesNotMatch(joined, /TAILMARKER/);
  assert.equal(applyProjectRulesPrompt(base, normalizeProjectRules({}), 100), base);
  const onlyBranches = normalizeProjectRules({
    branchRules: [
      { glob: "a/**", baseBranch: "feat/a" },
      { glob: "b/**", baseBranch: "feat/b" },
      { glob: "c/**", baseBranch: "feat/c" },
      { glob: "d/**", baseBranch: "feat/d" },
    ],
  });
  const short = renderProjectRulesBlock(onlyBranches, { maxChars: 80 });
  assert.ok(short.length <= 80, short.length + " " + short);
  assert.match(short, /a\/\*\* -> feat\/a/);
  assert.doesNotMatch(short, /d\/\*\* -> feat\/d/);
  assert.equal(renderProjectRulesBlock(onlyBranches, { maxChars: 5 }), "");
  const longRules = normalizeProjectRules({
    branchRules: [
      { glob: "Modules/Multimodal/src/components/**", baseBranch: "feat/multimodal" },
      { glob: "Modules/Billing/src/components/**", baseBranch: "feat/billing" },
      { glob: "Modules/Search/src/components/**", baseBranch: "feat/search" },
    ],
  });
  const fullBranches = renderProjectRulesBlock(longRules);
  const tightBranches = renderProjectRulesBlock(longRules, { maxChars: fullBranches.length - 10 });
  assert.ok(tightBranches.length <= fullBranches.length - 10);
  assert.match(tightBranches, /Multimodal/);
  assert.match(tightBranches, /omitted/);
  assert.doesNotMatch(tightBranches, /feat\/search/);
});

check("empty allow-lists do not reject a node or CLI", () => {
  const rules = normalizeProjectRules({ budgetCapUsd: 5 });
  assert.equal(projectLaunchViolation(rules, { targetNode: "gpu-9", clis: ["codex"] }), null);
  assert.equal(projectLaunchViolation(rules, { targetNode: "auto", clis: [] }), null);
});

check("a concrete disallowed node or CLI is rejected", () => {
  const rules = normalizeProjectRules({
    allowedNodes: ["local", "gpu-1"],
    allowedClis: ["grok", "claude"],
  });
  const node = projectLaunchViolation(rules, { targetNode: "gpu-9", clis: ["grok"] });
  assert.equal(node.status, 400);
  assert.equal(node.code, "node_not_allowed");
  assert.match(node.message, /gpu-9/);
  const cli = projectLaunchViolation(rules, { targetNode: "local", clis: ["codex"] });
  assert.equal(cli.code, "cli_not_allowed");
  assert.match(cli.message, /codex/);
  assert.equal(projectLaunchViolation(rules, { targetNode: "auto", clis: ["claude"] }), null);
  assert.equal(projectLaunchViolation(rules, { targetNode: "GPU-1", clis: ["Grok"] }), null);
});

const projects = createProjects();
const bare = projects.create({ name: "Bare Project" });
assert.equal(Object.hasOwn(bare, "rules"), false);

const saved = projects.create({
  name: "Rules Project",
  rules: sample,
});
check("create round-trips normalized rules", () => {
  assert.equal(saved.rules.budgetCapUsd, 12.5);
  assert.deepEqual(saved.rules.allowedClis, ["grok", "claude"]);
  assert.equal(projects.get(saved.id).rules.commitAuthorEmail, "ada@example.com");
});

const renamed = projects.update(saved.id, { name: "Rules Project Renamed" });
check("updating another field keeps rules", () => {
  assert.equal(renamed.name, "Rules Project Renamed");
  assert.equal(renamed.rules.budgetCapUsd, 12.5);
  assert.deepEqual(renamed.rules.branchRules[0], { glob: "Modules/Multimodal/**", baseBranch: "feat/multimodal" });
});

assert.throws(() => projects.update(saved.id, { rules: { commitAuthorEmail: "bad" } }), /must contain @/);
assert.equal(projects.get(saved.id).rules.commitAuthorEmail, "ada@example.com");

const cleared = projects.update(saved.id, { rules: null });
check("clearing rules removes them", () => {
  assert.equal(Object.hasOwn(cleared, "rules"), false);
  assert.equal(Object.hasOwn(projects.get(saved.id), "rules"), false);
});

projects.update(saved.id, { rules: sample });
const reloaded = createProjects();
check("rules survive a reload", () => {
  const again = reloaded.get(saved.id).rules;
  assert.equal(again.budgetCapUsd, 12.5);
  assert.deepEqual(again.allowedNodes, ["local", "gpu-1"]);
  assert.equal(again.prDraftByDefault, true);
});

const agents = [
  { id: "agt-arch", name: "Architect", role: "architect", cli: "grok" },
  { id: "agt-code", name: "Coder", role: "coder", cli: "codex" },
];
const missions = createMissions({
  memory: { state: { agents }, sendAll() {} },
  refresh() {},
  projects,
});

function missionCount() {
  return missions.list({ includeArchived: true }).length;
}

const before = missionCount();
check("launch fills a missing budget, including zero, and keeps an explicit budget", () => {
  const filled = missions.create({
    goal: "Use the project budget",
    projectIds: [saved.id],
    adapterMode: "demo",
    targetNode: "local",
  });
  assert.equal(filled.budgetCapUsd, 12.5);
  const zeroProject = projects.create({ name: "Zero Cap", rules: { budgetCapUsd: 0, allowedNodes: ["local"] } });
  const zero = missions.create({
    goal: "Zero cap",
    projectIds: [zeroProject.id],
    adapterMode: "demo",
    supervisorAgentId: "agt-arch",
    targetNode: "local",
  });
  assert.equal(zero.budgetCapUsd, 0);
  const explicit = missions.create({
    goal: "Explicit budget",
    projectIds: [saved.id],
    adapterMode: "demo",
    budgetCapUsd: 9,
    targetNode: "gpu-1",
    supervisorAgentId: "agt-arch",
  });
  assert.equal(explicit.budgetCapUsd, 9);
  const explicitZero = missions.create({
    goal: "Explicit zero",
    projectIds: [saved.id],
    adapterMode: "demo",
    budgetCapUsd: 0,
    targetNode: "local",
    supervisorAgentId: "agt-arch",
  });
  assert.equal(explicitZero.budgetCapUsd, 0);
  const plain = missions.create({
    goal: "No project rules",
    projectIds: [bare.id],
    adapterMode: "demo",
    targetNode: "somewhere-else",
    cli: "codex",
  });
  assert.equal(plain.budgetCapUsd, 15);
});

check("launch rejects a disallowed node or CLI and does not store the mission", () => {
  const nodeCount = missionCount();
  assert.throws(() => missions.create({
    goal: "Bad node",
    projectIds: [saved.id],
    adapterMode: "demo",
    targetNode: "gpu-9",
    supervisorAgentId: "agt-arch",
  }), (e) => e.status === 400 && e.code === "node_not_allowed" && /gpu-9/.test(e.message));
  assert.equal(missionCount(), nodeCount);
  assert.throws(() => missions.create({
    goal: "Bad cli",
    projectIds: [saved.id],
    adapterMode: "demo",
    targetNode: "local",
    cli: "codex",
    supervisorAgentId: "agt-arch",
  }), (e) => e.status === 400 && e.code === "cli_not_allowed");
  assert.throws(() => missions.create({
    goal: "Bad worker cli",
    projectIds: [saved.id],
    adapterMode: "demo",
    targetNode: "local",
    supervisorAgentId: "agt-arch",
    workerAgentIds: ["agt-code"],
  }), (e) => e.status === 400 && e.code === "cli_not_allowed" && /codex/.test(e.message));
  assert.equal(missionCount(), nodeCount);
});

check("auto node is not rejected and an allowed CLI launches", () => {
  const ok = missions.create({
    goal: "Auto node",
    projectIds: [saved.id],
    adapterMode: "demo",
    targetNode: "auto",
    supervisorAgentId: "agt-arch",
  });
  assert.equal(ok.budgetCapUsd, 12.5);
  assert.equal(ok.targetNode, "auto", "auto stays auto; dispatch picks among allowed nodes");
});

const ruled = missions.create({
  title: "Ruled",
  goal: "Ship the feature",
  projectIds: [saved.id],
  adapterMode: "demo",
  targetNode: "local",
  supervisorAgentId: "agt-arch",
  budgetCapUsd: 20,
});
const unruled = missions.create({
  title: "Unruled",
  goal: "Ship the feature",
  projectIds: [bare.id],
  adapterMode: "demo",
});

check("supervisor and worker prompts include project rules only when they are set", () => {
  const sup = missions.promptFor(ruled.id, { kind: "supervisor" });
  const worker = missions.promptFor(ruled.id, { kind: "worker", role: "coder", prompt: "Implement the API" });
  for (const prompt of [sup, worker]) {
    assert.match(prompt, /Project rules:/);
    assert.match(prompt, /Budget cap: \$12\.50 per mission/);
    assert.match(prompt, /Allowed nodes: local, gpu-1/);
    assert.match(prompt, /Allowed CLIs: grok, claude/);
    assert.match(prompt, /Modules\/Multimodal\/\*\* -> feat\/multimodal/);
    assert.match(prompt, /server\/\*\* -> main/);
    assert.match(prompt, /Commit author: Ada Lovelace <ada@example.com>/);
    assert.match(prompt, /draft by default/);
    assert.match(prompt, /Conventions: prefer small diffs/);
    assert.ok(prompt.length <= (prompt === sup ? CAP : 18000));
  }
  assert.ok(sup.startsWith("Project rules:"));
  assert.ok(worker.startsWith("Project rules:"));
  assert.match(worker, /Worker ID:/);
  assert.match(worker, /SELF-CHECK/);
  const plainSup = missions.promptFor(unruled.id, { kind: "supervisor" });
  const plainWorker = missions.promptFor(unruled.id, { kind: "worker", role: "coder", prompt: "Implement the API" });
  assert.doesNotMatch(plainSup, /Project rules:/);
  assert.doesNotMatch(plainWorker, /Project rules:/);
});

check("a tight supervisor cap keeps branch rules and drops the conventions tail", () => {
  const bulky = projects.create({
    name: "Bulky Rules",
    rules: {
      budgetCapUsd: 8,
      allowedNodes: ["local"],
      branchRules: [
        { glob: "Modules/Multimodal/**", baseBranch: "feat/multimodal" },
        { glob: "web/**", baseBranch: "feat/web" },
        { glob: "docs/**", baseBranch: "feat/docs" },
      ],
      conventions: ("word ".repeat(900) + "TAILMARKER").slice(-4000),
    },
  });
  const mission = missions.create({
    title: "Tight",
    goal: "G".repeat(3500),
    projectIds: [bulky.id],
    adapterMode: "demo",
    targetNode: "local",
    supervisorAgentId: "agt-arch",
    budgetCapUsd: 8,
  });
  const prompt = missions.promptFor(mission.id, { kind: "supervisor" });
  assert.ok(prompt.length <= CAP, "prompt length " + prompt.length);
  assert.match(prompt, /Project rules:/);
  assert.match(prompt, /Modules\/Multimodal\/\*\* -> feat\/multimodal/);
  assert.doesNotMatch(prompt, /TAILMARKER/);
});

check("spawn rejects a disallowed CLI and still starts an allowed one", async () => {
  const denied = await missions.applyAction(ruled.id, {
    type: "spawn_worker",
    title: "Disallowed CLI",
    role: "coder",
    agentId: "agt-code",
    prompt: "Use codex",
  });
  assert.equal(denied.mission.status, "running");
  assert.ok(!denied.mission.workers.some((w) => w.title === "Disallowed CLI"));
  assert.ok(denied.mission.decisions.some((d) => d.action === "cli_not_allowed"));
  const allowed = await missions.applyAction(ruled.id, {
    type: "spawn_worker",
    title: "Allowed CLI",
    role: "coder",
    agentId: "agt-arch",
    prompt: "Use grok",
  });
  const spawned = allowed.mission.workers.filter((w) => w.title === "Allowed CLI");
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].agentId, "agt-arch");
  assert.equal(spawned[0].status, "running");
});

await Promise.all(pending);

check("a finite budget of zero stops spend and is what a child mission stores", async () => {
  const zeroProject = projects.create({ name: "Enforce Zero", rules: { budgetCapUsd: 0 } });
  const seed = missions.create({
    goal: "Budget enforcement seed",
    projectIds: [bare.id],
    adapterMode: "demo",
    targetNode: "auto",
    supervisorAgentId: "agt-arch",
    maxWorkers: 1,
  });
  await new Promise((r) => setTimeout(r, 80));
  for (const row of missions.list({ includeArchived: true })) {
    if (row.status === "running" || row.status === "waiting_human") {
      try { missions.stop(row.id); } catch { /* already finished */ }
    }
  }
  await new Promise((r) => setTimeout(r, 40));

  const stored = readJson("missions.json", []);
  const base = stored.find((m) => m.id === seed.id);
  assert.ok(base, "seed mission was persisted");

  // Tick and spawn read the engine cache. A second engine loads this snapshot,
  // so the cases below hit checkBudget and spawnSubMission rather than a copy of the condition.
  function budgetMission(id, budgetCapUsd, costUsd, extra = {}) {
    const m = structuredClone(base);
    m.id = id;
    m.title = id;
    m.goal = "Budget case " + id;
    m.status = "running";
    m.finishedAt = null;
    m.error = null;
    m.summary = "";
    m.result = null;
    m.cycle = 2;
    m.maxCycles = 8;
    m.maxWorkers = 5;
    m.adapterMode = "demo";
    m.targetNode = "auto";
    m.supervisorAgentId = "agt-arch";
    m.projectIds = [bare.id];
    m.decisions = [];
    m.workers = costUsd > 0 ? [{
      id: id + "_w",
      title: "Spend",
      role: "coder",
      status: "succeeded",
      costUsd,
      tokens: 1,
      cachedTokens: 0,
    }] : [];
    m.costUsd = costUsd;
    m.tokens = 1;
    m.cachedTokens = 0;
    m.maxTokens = null;
    m._supervisorCostUsd = 0;
    m._unattachedCostUsd = 0;
    m._supervisorTokens = 0;
    m._unattachedTokens = 0;
    m._supervisorCachedTokens = 0;
    m._unattachedCachedTokens = 0;
    m.childMissionIds = [];
    m.parentMissionId = null;
    m.subMission = false;
    m.followUp = false;
    m.rollupParent = false;
    m.escalation = null;
    if (budgetCapUsd === undefined) delete m.budgetCapUsd;
    else m.budgetCapUsd = budgetCapUsd;
    return Object.assign(m, extra);
  }

  const rows = [
    budgetMission("msn_cap0_over", 0, 0.87),
    budgetMission("msn_cap0_none", 0, 0),
    budgetMission("msn_cap_missing", undefined, 0.87),
    budgetMission("msn_cap_null", null, 0.87),
    budgetMission("msn_cap010_over", 0.1, 0.87),
    budgetMission("msn_cap010_under", 0.1, 0.05),
    budgetMission("msn_cap010_equal", 0.1, 0.1),
    budgetMission("msn_parent_zero", 0, 0, { projectIds: [zeroProject.id], costUsd: 0, workers: [] }),
    budgetMission("msn_parent_zero_spent", 0, 0.87, { projectIds: [zeroProject.id] }),
    budgetMission("msn_parent_missing", undefined, 0, { costUsd: 0, workers: [] }),
    budgetMission("msn_parent_missing_spent", undefined, 14.8),
    budgetMission("msn_parent_positive", 10, 0, { costUsd: 0, workers: [] }),
    budgetMission("msn_parent_positive_spent", 10, 9.8),
    budgetMission("msn_parent_act_zero", 10, 0, { projectIds: [zeroProject.id], costUsd: 0, workers: [] }),
  ];
  writeJson("missions.json", rows);
  const eng = createMissions({
    memory: { state: { agents }, sendAll() {} },
    refresh() {},
    projects,
  });

  async function spawn(parentId, act) {
    const res = await eng.applyAction(parentId, {
      type: "spawn_sub_mission",
      domain: "backend",
      title: "Child of " + parentId,
      goal: "Child of " + parentId,
      ...act,
    });
    const childId = res.mission.childMissionIds.at(-1);
    assert.ok(childId, parentId + " spawned a child");
    return eng.get(childId);
  }

  const zeroChild = await spawn("msn_parent_zero");
  const zeroSpentChild = await spawn("msn_parent_zero_spent");
  const missingChild = await spawn("msn_parent_missing");
  const missingSpentChild = await spawn("msn_parent_missing_spent");
  const positiveChild = await spawn("msn_parent_positive");
  const positiveSpentChild = await spawn("msn_parent_positive_spent");
  const actZeroChild = await spawn("msn_parent_act_zero", { budgetCapUsd: 0 });

  await eng.tick();

  const over = eng.get("msn_cap0_over");
  assert.equal(over.status, "budget_stopped");
  assert.ok(over.costUsd > 0, "zero cap saw spend, got " + over.costUsd);
  assert.ok(over.decisions.some((d) => d.action === "budget_stop"));
  assert.match(over.error || "", /Budget cap \$0\.00 exceeded/);

  const quiet = eng.get("msn_cap0_none");
  assert.equal(quiet.status, "running");
  assert.equal(quiet.costUsd, 0);
  assert.ok(!quiet.decisions.some((d) => d.action === "budget_stop"));

  for (const id of ["msn_cap_missing", "msn_cap_null"]) {
    const open = eng.get(id);
    assert.equal(open.status, "running", id);
    assert.ok(open.costUsd > 0, id);
    assert.ok(!open.decisions.some((d) => d.action === "budget_stop"), id);
  }

  const smallOver = eng.get("msn_cap010_over");
  assert.equal(smallOver.status, "budget_stopped");
  assert.ok(smallOver.costUsd > 0.1);
  assert.match(smallOver.error || "", /Budget cap \$0\.10 exceeded/);

  for (const id of ["msn_cap010_under", "msn_cap010_equal"]) {
    const open = eng.get(id);
    assert.equal(open.status, "running", id);
    assert.ok(!open.decisions.some((d) => d.action === "budget_stop"), id);
  }

  assert.equal(zeroChild.budgetCapUsd, 0);
  assert.equal(zeroSpentChild.budgetCapUsd, 0);
  assert.equal(missingChild.budgetCapUsd, 15);
  assert.equal(missingSpentChild.budgetCapUsd, 0.5);
  assert.equal(positiveChild.budgetCapUsd, 10);
  assert.equal(positiveSpentChild.budgetCapUsd, 0.5);
  assert.equal(actZeroChild.budgetCapUsd, 0);

  const stoppedParent = eng.get("msn_parent_zero_spent");
  assert.equal(stoppedParent.status, "budget_stopped");
  assert.equal(eng.get("msn_parent_missing_spent").status, "running");

  for (const row of eng.list({ includeArchived: true })) {
    if (row.status === "running" || row.status === "waiting_human") {
      try { eng.stop(row.id); } catch { /* already finished */ }
    }
  }
});

await Promise.all(pending);

for (const m of missions.list({ includeArchived: true })) {
  if (m.status === "running" || m.status === "waiting_human") {
    try { missions.stop(m.id); } catch { /* already finished */ }
  }
}

assert.ok(missionCount() > before);
console.log("project-rules smoke passed (" + checks + " checks)");

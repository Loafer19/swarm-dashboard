#!/usr/bin/env node
// Memory aging: permanent guidance, project-specific counters, resets, migration and persistence.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

process.env.SWARM_MEMORY_STALE_MISSIONS = "10";
const self = fileURLToPath(import.meta.url);
const child = process.argv[2] === "--child";
const tmp = child ? process.env.SWARM_DATA_DIR : fs.mkdtempSync(path.join(os.tmpdir(), "swarm-memory-aging-"));
process.env.SWARM_DATA_DIR = tmp;

const { openDatabase } = await import("../../server/store/db.js");
openDatabase();
const { readJson, writeJson } = await import("../../server/store/data-dir.js");
const { createMemoryScopes } = await import("../../server/store/memory-scopes.js");

const projects = [
  { id: "proj-a", memoryScopeId: "aging-a" },
  { id: "proj-b", memoryScopeId: "aging-b" },
];
let seq = 0;
function complete(store, mission = {}, scopes = []) {
  return store.recordMissionCompleted("aging-mission-" + (++seq), { mission, projects, scopeIds: scopes });
}
function repeat(n, fn) { for (let i = 0; i < n; i++) fn(); }
const A = { projectIds: ["proj-a"] };
const B = { projectScopeId: "aging-b" };

if (child) {
  const store = createMemoryScopes();
  complete(store, A);
  process.exit(0);
}

let checks = 0;
let store = createMemoryScopes();
const get = (scopeId, id) => store.get(scopeId).items.find((it) => it.id === id);
const entry = (id, type, text, extra = {}) => ({ id, key: id, type, text, status: "active", lastUsedMissionSeq: 0, ...extra });
async function check(name, fn) {
  await fn();
  checks++;
  console.log("  ok " + name);
}
function restart() {
  const res = spawnSync(process.execPath, [self, "--child"], { env: process.env, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  store = createMemoryScopes();
}

try {
  const permanent = ["rule", "contract", "decision", "check", "handbook-step"];
  const now = new Date().toISOString();
  const legacyScopes = [];
  const makeScope = (id, scopeType, items, extra = {}) => ({ id, name: id, scopeType, items, createdAt: now, updatedAt: now, ...extra });
  // Distinct wording keeps ordinary append operations from merging fixtures.
  legacyScopes.push(
    makeScope("aging-a", "project", [
      ...permanent.map((t) => entry("perm-" + t, t, "Standing guidance " + t)),
      entry("a-fact", "fact", "Storage uses SQLite."),
      entry("a-gotcha", "gotcha", "Connections must close before backup."),
      entry("a-note", "note", "The archive lives beside logs."),
      entry("a-manual", "fact", "Manually disabled fact.", { status: "stale", staleReason: "Marked stale by owner" }),
      entry("a-superseded", "rule", "Replaced rule.", { status: "superseded", supersededBy: "perm-rule" }),
      entry("a-seed", "fact", "Built-in seed.", { seeded: true }),
    ]),
    makeScope("aging-b", "project", [entry("b-fact", "fact", "Second project database.")], { projectId: "proj-b" }),
    makeScope("aging-domain", "domain", [entry("d-fact", "fact", "Buttons share a visual component.")]),
    makeScope("aging-unbound", "project", [
      entry("u-fact", "fact", "Unbound project knowledge."),
      entry("u-a-fact", "fact", "Entry specific to project A.", { projectId: "proj-a" }),
    ]),
    makeScope("global", "global", [entry("g-fact", "fact", "Global fact.")]),
    makeScope("aging-handbook", "handbook", [entry("h-fact", "fact", "Handbook fact.")], { role: "coder" }),
  );

  await check("legacy data migrates once without changing statuses", () => {
    writeJson("memory-scopes.json", { version: 2, missionSeq: 1000, scopes: legacyScopes });
    store = createMemoryScopes();
    store.list();
    const saved = readJson("memory-scopes.json", null);
    assert.equal(saved.missionSeq, 1000);
    for (const s of legacyScopes) {
      for (const old of s.items) {
        const it = saved.scopes.find((x) => x.id === s.id).items.find((x) => x.id === old.id);
        assert.equal(it.unusedMissions, 0);
        assert.equal(it.status, old.status);
        assert.equal(it.text, old.text);
      }
    }
    complete(store, A);
    assert.equal(get("aging-a", "a-fact").status, "active");
    assert.equal(get("aging-a", "a-fact").unusedMissions, 1);
    store = createMemoryScopes();
    assert.equal(get("aging-a", "a-fact").unusedMissions, 1, "later loads do not reset migrated counters");
  });

  await check("another project's missions never age project entries", () => {
    repeat(15, () => complete(store, B, ["aging-a"]));
    repeat(3, () => complete(store, { projectIds: ["proj-b"] }, ["aging-a", "aging-unbound"]));
    for (const id of ["a-fact", "a-gotcha", "a-note"]) {
      assert.equal(get("aging-a", id).status, "active");
      assert.equal(get("aging-a", id).unusedMissions, 1);
    }
    assert.equal(get("aging-unbound", "u-a-fact").unusedMissions, 1);
    store = createMemoryScopes();
    assert.equal(get("aging-a", "a-fact").unusedMissions, 1);
  });

  await check("persistent counters survive a separate process and stale facts after ten relevant missions", () => {
    repeat(8, () => complete(store, A));
    assert.equal(get("aging-a", "a-fact").unusedMissions, 9);
    assert.equal(get("aging-a", "a-fact").status, "active");
    restart();
    for (const id of ["a-fact", "a-gotcha", "a-note"]) {
      const it = get("aging-a", id);
      assert.equal(it.status, "stale", id);
      assert.equal(it.unusedMissions, 10);
      assert.equal(it.staleReason, "Not read for 10 completed missions of this project");
    }
  });

  await check("permanent types remain active and manual statuses are preserved", () => {
    repeat(15, () => complete(store, { projectScopeId: "aging-a" }));
    for (const t of permanent) assert.equal(get("aging-a", "perm-" + t).status, "active", t);
    assert.equal(get("aging-a", "a-manual").status, "stale");
    assert.equal(get("aging-a", "a-manual").staleReason, "Marked stale by owner");
    assert.equal(get("aging-a", "a-superseded").status, "superseded");
    assert.equal(get("aging-a", "a-seed").status, "active");
    assert.equal(get("global", "g-fact").status, "active");
    assert.equal(get("aging-handbook", "h-fact").status, "active");
    store.updateItem("aging-a", "perm-rule", { status: "stale", staleReason: "Marked stale by owner" });
    complete(store, A);
    assert.equal(get("aging-a", "perm-rule").status, "stale");
  });

  await check("domain and unbound scopes age only for missions with that scope in context", () => {
    store.updateItem("aging-domain", "d-fact", { status: "active" });
    store.updateItem("aging-unbound", "u-fact", { status: "active" });
    repeat(15, () => complete(store, A));
    for (const [s, id] of [["aging-domain", "d-fact"], ["aging-unbound", "u-fact"]]) {
      assert.equal(get(s, id).status, "active");
      assert.equal(get(s, id).unusedMissions, 0);
    }
    repeat(9, () => complete(store, {}, ["aging-domain", "aging-unbound"]));
    assert.equal(get("aging-domain", "d-fact").status, "active");
    complete(store, {}, ["aging-domain", "aging-unbound"]);
    for (const [s, id] of [["aging-domain", "d-fact"], ["aging-unbound", "u-fact"]]) {
      assert.equal(get(s, id).status, "stale");
      assert.match(get(s, id).staleReason, /memory scope in context/);
    }
  });

  await check("editing, reactivating and superseding reset the counter", () => {
    store.updateItem("aging-a", "a-fact", { status: "active" });
    assert.equal(get("aging-a", "a-fact").unusedMissions, 0);
    repeat(9, () => complete(store, A));
    assert.equal(get("aging-a", "a-fact").status, "active");

    store.updateItem("aging-a", "a-fact", { text: "Storage uses SQLite with write-ahead logging." });
    assert.equal(get("aging-a", "a-fact").unusedMissions, 0);
    repeat(9, () => complete(store, A));
    assert.equal(get("aging-a", "a-fact").status, "active");

    const replacement = store.supersedeItem("aging-a", "a-fact", {
      text: "Persistent application state is stored in a local SQLite database.",
    }).item;
    assert.equal(replacement.unusedMissions, 0);
    assert.equal(get("aging-a", "a-fact").status, "superseded");

    const dup = store.appendItem("aging-a", { key: replacement.key, type: "fact", text: "Application state remains in SQLite." });
    assert.equal(dup.id, replacement.id);
    repeat(9, () => complete(store, A));
    assert.equal(get("aging-a", replacement.id).status, "active");

    store.appendItem("aging-a", { key: replacement.key, type: "fact", text: "Application state remains in the SQLite file." });
    assert.equal(get("aging-a", replacement.id).unusedMissions, 0);
    repeat(4, () => complete(store, A));

    // Bulk saves preserve counters of unchanged items and reset edited or reactivated ones.
    const items = store.get("aging-a").items.map((it) => ({ ...it, unusedMissions: 0 }));
    store.update("aging-a", { items });
    assert.equal(get("aging-a", replacement.id).unusedMissions, 4);
    store.update("aging-a", {
      items: store.get("aging-a").items.map((it) => {
        if (it.id === replacement.id) return { ...it, text: "Application state is persisted using SQLite transactions." };
        if (it.id === "a-gotcha") return { ...it, status: "active" };
        return it;
      }),
    });
    assert.equal(get("aging-a", replacement.id).unusedMissions, 0);
    assert.equal(get("aging-a", "a-gotcha").unusedMissions, 0);
    store.updateItem("aging-a", "a-note", { text: "Edited archived note remains manually stale." });
    assert.equal(get("aging-a", "a-note").status, "stale");
    assert.equal(get("aging-a", "a-note").unusedMissions, 0);
    complete(store, A);
    assert.equal(get("aging-a", "a-gotcha").status, "active");
  });

  const { createTopologies } = await import("../../server/store/topologies.js");
  const { createMissions } = await import("../../server/store/missions.js");
  const topologies = createTopologies();
  const topo = topologies.create({
    name: "Memory aging",
    nodes: [
      { id: "lead", kind: "agent", label: "Supervisor", role: "supervisor", x: 0, y: 0 },
      { id: "mem", kind: "memory", label: "Domain Memory", scopeType: "domain", scopeId: "aging-domain", x: 0, y: 100 },
    ],
    edges: [{ id: "e1", from: "lead", to: "mem", kind: "memory", access: "RW" }],
  });
  const projectsAdapter = {
    list: () => projects, inferProjectIdsForMission: (m) => m.projectIds || [],
    get: (id) => projects.find((p) => p.id === id) || null,
  };
  const missions = createMissions({
    memory: { state: { agents: [] }, sendAll() {} },
    refresh() {},
    topologies,
    memoryScopes: store,
    projects: projectsAdapter,
  });
  store.setMissions(missions);
  const make = (extra = {}) => missions.create({
    title: "Implement feature",
    goal: "Implement a feature",
    adapterMode: "demo",
    autonomyPolicy: "full_auto",
    requireIntegrationGate: false,
    ...extra,
  });

  store.updateItem("aging-domain", "d-fact", { status: "active" });
  store.updateItem("aging-a", "a-gotcha", { status: "active" });

  await check("mission engine passes project and topology context", async () => {
    const m = make({ projectIds: ["proj-a"] });
    const before = JSON.stringify(readJson("memory-scopes.json", null));
    const prompt = missions.promptFor(m.id, { kind: "supervisor" });
    assert.ok(String(typeof prompt === "string" ? prompt : JSON.stringify(prompt)).length > 0);
    assert.equal(JSON.stringify(readJson("memory-scopes.json", null)), before, "building a prompt does not write memory");

    await missions.applyAction(m.id, { type: "complete", summary: "Done." });
    assert.equal(missions.get(m.id).status, "done");
    assert.equal(get("aging-a", "a-gotcha").unusedMissions, 1, "automatic injection does not reset aging");
    assert.equal(get("aging-domain", "d-fact").unusedMissions, 0);

    const other = make({ projectIds: ["proj-b"], topologyId: topo.id });
    await missions.applyAction(other.id, { type: "complete", summary: "Done." });
    assert.equal(missions.get(other.id).status, "done");
    assert.equal(get("aging-a", "a-gotcha").unusedMissions, 1);
    assert.equal(get("aging-domain", "d-fact").unusedMissions, 1, "topology-linked domain was in context");

    store.update("aging-domain", { fileGlobs: ["web/src/**"] });
    const hinted = make({ goal: "Change web/src/App.jsx" });
    await missions.applyAction(hinted.id, { type: "complete", summary: "Done." });
    assert.equal(get("aging-domain", "d-fact").unusedMissions, 2, "file hints put the matching domain in context");

    store.readEntry("a-gotcha", { missionId: other.id, actor: "worker" });
    assert.equal(get("aging-a", "a-gotcha").unusedMissions, 0, "explicit read resets aging");
  });

  await check("shared scopes do not expand a mission to other projects", () => {
    const sharedProjects = [
      { id: "shared-a", memoryScopeId: "shared-memory" },
      { id: "shared-b", memoryScopeId: "shared-memory" },
    ];
    store.create({ id: "shared-memory", name: "Shared memory", scopeType: "project", items: [
      entry("shared-entry", "fact", "Both services read the same configuration file."),
    ] });
    store.create({ id: "shared-b-private", name: "B private", scopeType: "project", projectId: "shared-b", items: [
      entry("shared-b-entry", "fact", "Only the second service uses this database."),
    ] });
    store.create({ id: "shared-other", name: "Other", scopeType: "project", items: [
      entry("shared-b-item", "fact", "Second service archive location.", { projectId: "shared-b" }),
    ] });
    const run = (mission) => store.recordMissionCompleted("shared-" + (++seq), { mission, projects: sharedProjects, scopeIds: [] });
    repeat(10, () => run({ projectIds: ["shared-a"], projectScopeId: "shared-memory" }));
    assert.equal(get("shared-memory", "shared-entry").status, "stale");
    assert.equal(get("shared-b-private", "shared-b-entry").unusedMissions, 0);
    assert.equal(get("shared-other", "shared-b-item").unusedMissions, 0);

    run({ projectScopeId: "shared-memory" });
    assert.equal(get("shared-b-private", "shared-b-entry").unusedMissions, 0);

    run({ projectIds: ["proj-a"], projectScopeId: "shared-b-private" });
    assert.equal(get("shared-other", "shared-b-item").unusedMissions, 0, "explicit project is not widened by a mismatched scope binding");

    run({ projectIds: ["shared-b"] });
    assert.equal(get("shared-b-private", "shared-b-entry").unusedMissions, 2);
    assert.equal(get("shared-other", "shared-b-item").unusedMissions, 1);
  });

  console.log("memory-aging: " + checks + " checks passed");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(0);

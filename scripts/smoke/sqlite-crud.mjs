#!/usr/bin/env node
// Core CRUD through the sqlite backend: missions, runs, and memory items.
// A second process must see the writes. JSON files are not created.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const KEY = "sqlite_crud_key";

if (process.argv[2] === "child") {
  await runChild(process.argv[3]);
} else {
  runParent();
}

function runParent() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-crud-smoke-"));
  try {
    runChildMode("create", dir);
    runChildMode("read-created", dir);
    runChildMode("update", dir);
    runChildMode("read-updated", dir);
    for (const name of ["missions.json", "local-state.json", "memory-scopes.json", "memory-events.jsonl"]) {
      assert.equal(fs.existsSync(path.join(dir, name)), false, name + " was written");
    }
    assert.equal(fs.existsSync(path.join(dir, "swarm.sqlite")), true);
    console.log("sqlite-crud smoke passed");
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exitCode = 1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runChildMode(mode, dir) {
  const res = spawnSync(process.execPath, [self, "child", mode], {
    env: { ...process.env, SWARM_DATA_DIR: dir },
    encoding: "utf8",
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.status !== 0) {
    if (res.stderr) process.stderr.write(res.stderr);
    throw new Error("sqlite-crud child failed: " + mode);
  }
}

async function runChild(mode) {
  const { openDatabase, exportBackup, readMissionArchive } = await import(storeUrl("db.js"));
  const { readJson, writeJson } = await import(storeUrl("data-dir.js"));
  const { createMemoryScopes } = await import(storeUrl("memory-scopes.js"));
  const { readMemoryEvents } = await import(storeUrl("memory-events.js"));
  openDatabase();
  if (mode === "create") await create(readJson, writeJson, createMemoryScopes, exportBackup);
  else if (mode === "read-created") await readCreated(readJson, readMissionArchive, createMemoryScopes, readMemoryEvents, exportBackup);
  else if (mode === "update") await update(readJson, writeJson, createMemoryScopes);
  else if (mode === "read-updated") await readUpdated(readJson, readMissionArchive, createMemoryScopes, readMemoryEvents, exportBackup);
  else throw new Error("unknown mode " + mode);
}

function storeUrl(name) {
  return new URL("../../server/store/" + name, import.meta.url).href;
}

function mission(id, title) {
  return {
    id,
    title,
    status: "done",
    goal: "crud",
    workers: [{ id: "wrk_" + id, title: "Worker " + title, status: "succeeded", runId: "run_1" }],
  };
}

async function create(readJson, writeJson, createMemoryScopes, exportBackup) {
  writeJson("missions.json", [mission("msn_a", "Alpha")]);
  const { writeMissionArchive } = await import(storeUrl("db.js"));
  writeMissionArchive([mission("msn_b", "Beta")]);
  writeJson("local-state.json", {
    version: 1,
    issues: [{ id: "iss_1", title: "Issue" }],
    runs: [{ id: "run_1", status: "succeeded", missionId: "msn_a", result: "ok" }],
    approvals: [],
    activity: [],
    comments: {},
    seq: { issue: 1 },
  });
  const mem = createMemoryScopes();
  const item = mem.appendItem("global", { key: KEY, text: "sqlite memory item", type: "fact" });
  assert.equal(item.key, KEY);
  const backup = exportBackup();
  assert.equal(backup.tables.missions.length, 2);
  assert.equal(backup.tables.runs.length, 1);
  assert.ok(backup.tables.memory_items.some((row) => row.key === KEY));
  assert.ok(backup.tables.workers.some((row) => row.kind === "mission" && row.id === "wrk_msn_a"));
  assert.deepEqual(backup.tables.triggers, []);
  console.log("  [ok] created mission, run, and memory item");
}

async function readCreated(readJson, readMissionArchive, createMemoryScopes, readMemoryEvents, exportBackup) {
  const hot = readJson("missions.json", []);
  assert.equal(hot.length, 1);
  assert.equal(hot[0].id, "msn_a");
  assert.equal(hot[0].title, "Alpha");
  assert.equal(hot[0].archived, false);
  const archived = readMissionArchive();
  assert.equal(archived.length, 1);
  assert.equal(archived[0].id, "msn_b");
  assert.equal(archived[0].archived, true);
  const state = readJson("local-state.json", null);
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].id, "run_1");
  assert.equal(state.issues[0].id, "iss_1");
  assert.equal(state.seq.issue, 1);
  const mem = createMemoryScopes();
  const item = mem.get("global").items.find((row) => row.key === KEY);
  assert.equal(item.text, "sqlite memory item");
  const events = readMemoryEvents({ key: null });
  assert.ok(events.some((row) => row.entryId === item.id && row.event === "create"));
  const backup = exportBackup();
  assert.equal(backup.tables.runs[0].id, "run_1");
  console.log("  [ok] second process read mission, run, and memory item");
}

async function update(readJson, writeJson, createMemoryScopes) {
  const hot = readJson("missions.json", []);
  hot[0].title = "Alpha updated";
  hot[0].workers[0].status = "failed";
  writeJson("missions.json", hot);
  const state = readJson("local-state.json", null);
  state.runs = [];
  writeJson("local-state.json", state);
  const mem = createMemoryScopes();
  const item = mem.get("global").items.find((row) => row.key === KEY);
  mem.updateItem("global", item.id, { text: "sqlite memory item updated" });
  mem.removeItem("global", item.id);
  const replacement = mem.appendItem("global", { key: KEY, text: "sqlite memory item replaced", type: "fact", allowDuplicate: true });
  assert.equal(replacement.text, "sqlite memory item replaced");
  console.log("  [ok] updated mission, removed run, replaced memory item");
}

async function readUpdated(readJson, readMissionArchive, createMemoryScopes, readMemoryEvents, exportBackup) {
  const hot = readJson("missions.json", []);
  assert.equal(hot[0].title, "Alpha updated");
  assert.equal(hot[0].workers[0].status, "failed");
  assert.equal(readMissionArchive()[0].id, "msn_b");
  const state = readJson("local-state.json", null);
  assert.deepEqual(state.runs, []);
  assert.equal(state.issues[0].id, "iss_1");
  const mem = createMemoryScopes();
  const items = mem.get("global").items.filter((row) => row.key === KEY && (row.status || "active") === "active");
  assert.equal(items.length, 1);
  assert.equal(items[0].text, "sqlite memory item replaced");
  const backup = exportBackup();
  assert.equal(backup.tables.runs.length, 0);
  assert.equal(backup.tables.missions.find((row) => row.id === "msn_a").title, "Alpha updated");
  assert.equal(backup.tables.missions.find((row) => row.id === "msn_b").archived, true);
  const events = readMemoryEvents({});
  assert.ok(events.some((row) => row.event === "create" && row.key === KEY));
  console.log("  [ok] updates survived a new process");
}

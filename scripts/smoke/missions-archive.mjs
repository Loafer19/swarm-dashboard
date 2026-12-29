#!/usr/bin/env node
// Smoke: mission import keeps JSON backups, refuses corrupt or unreadable archives,
// and does not evict missions past the old MAX_MISSIONS=60 cap.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), "../..");
const missionsUrl = pathToFileURL(path.join(root, "server/store/missions.js")).href;
const HOT_COUNT = 61; // The old cap was 60. Every mission must remain addressable.

if (process.argv[2] === "child") {
  await runChild(process.argv[3]);
} else {
  runParent();
}

function runParent() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "missions-archive-smoke-"));
  const register = writePgStubRegister(tmp);
  try {
    for (const mode of ["create", "readable", "corrupt", "unreadable"]) {
      const dir = path.join(tmp, mode);
      fs.mkdirSync(dir);
      runChildMode(mode, dir, register);
    }
    console.log("missions-archive smoke passed");
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exitCode = err && err.status ? err.status : 1;
  } finally {
    const locked = path.join(tmp, "unreadable", "missions-archive.jsonl");
    try { fs.chmodSync(locked, 0o644); } catch { /* child restores this */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// missions.js imports the Paperclip adapter, which imports pg. This smoke does not
// connect to Postgres. The child resolves `pg` to an inert stub so the real archive
// writer can be loaded without the server dependency install.
function writePgStubRegister(tmp) {
  const stub = "data:text/javascript," + encodeURIComponent(
    "export class Pool { constructor() { throw new Error('pg stub'); } }\nexport default { Pool };\n"
  );
  const hook = "data:text/javascript," + encodeURIComponent(
    "const stub = " + JSON.stringify(stub) + ";\n" +
    "export async function resolve(specifier, context, nextResolve) {\n" +
    "  if (specifier === 'pg') return { shortCircuit: true, url: stub };\n" +
    "  return nextResolve(specifier, context);\n" +
    "}\n"
  );
  const file = path.join(tmp, "register.mjs");
  fs.writeFileSync(file, "import { register } from 'node:module';\nregister(" + JSON.stringify(hook) + ", import.meta.url);\n");
  return file;
}

function runChildMode(mode, dir, register) {
  const env = { ...process.env, SWARM_DATA_DIR: dir, SWARM_FORCE_DEMO: "1" };
  delete env.DATABASE_URL;
  const res = spawnSync(process.execPath, ["--import", register, self, "child", mode], {
    cwd: dir,
    env,
    encoding: "utf8",
    timeout: 20000,
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.status !== 0) {
    if (res.stderr) process.stderr.write(res.stderr);
    const err = new Error("missions-archive smoke child failed: " + mode + (res.error ? ": " + res.error.message : ""));
    err.status = res.status || 1;
    throw err;
  }
}

async function runChild(mode) {
  const { createMissions } = await import(missionsUrl);
  if (mode === "create") await createFresh(createMissions);
  else if (mode === "readable") await readable(createMissions);
  else if (mode === "corrupt") await corrupt(createMissions);
  else if (mode === "unreadable") await unreadable(createMissions);
  else throw new Error("unknown smoke mode " + mode);
}

function engine(createMissions) {
  return createMissions({
    memory: { state: { agents: [], runs: [] }, sendAll() {} },
  });
}

function seedHot(dir) {
  const list = [];
  for (let i = 0; i < HOT_COUNT; i++) {
    const n = String(i).padStart(3, "0");
    list.push({
      id: "msn_hot_" + n,
      title: "hot " + n,
      status: "done",
      goal: "smoke",
      createdAt: "2020-01-01T00:00:00.000Z",
      finishedAt: "2020-01-01T00:00:00.000Z",
      workers: [],
    });
  }
  const body = JSON.stringify(list, null, 2);
  const file = path.join(dir, "missions.json");
  fs.writeFileSync(file, body);
  return fs.readFileSync(file);
}

function assertNoTmp(dir) {
  const leftovers = fs.readdirSync(dir).filter((name) => name.includes(".tmp"));
  assert.deepEqual(leftovers, []);
}

async function createFresh(createMissions) {
  const dir = process.env.SWARM_DATA_DIR;
  const archive = path.join(dir, "missions-archive.jsonl");
  const before = seedHot(dir);
  const eng = engine(createMissions);
  eng.boot();
  assert.equal(fs.existsSync(archive), false);
  assert.equal(fs.existsSync(archive + ".bak"), false);
  assert.deepEqual(fs.readFileSync(path.join(dir, "missions.json")), before);
  const listed = eng.list();
  assert.equal(listed.length, HOT_COUNT);
  assert.equal(listed.every((item) => item.archived === false), true);
  assert.equal(eng.archivedCount(), 0);
  assert.equal(fs.existsSync(path.join(dir, "swarm.sqlite")), true);
  assertNoTmp(dir);
  console.log("  [ok] no mission cap; JSON backup is left untouched");
}

async function readable(createMissions) {
  const dir = process.env.SWARM_DATA_DIR;
  const archive = path.join(dir, "missions-archive.jsonl");
  const original = Buffer.from('{"id":"msn_old","status":"done","archived":true,"archivedAt":"2019-05-01T00:00:00.000Z"}\n');
  fs.writeFileSync(archive, original);
  const before = seedHot(dir);
  const eng = engine(createMissions);
  eng.boot();
  assert.equal(fs.existsSync(archive + ".bak"), false);
  assert.deepEqual(fs.readFileSync(archive), original);
  assert.deepEqual(fs.readFileSync(path.join(dir, "missions.json")), before);
  const listed = eng.list();
  assert.equal(listed.length, HOT_COUNT + 1);
  assert.equal(listed.find((item) => item.id === "msn_old").archived, true);
  assert.equal(eng.archivedCount(), 1);
  const only = eng.list({ archivedOnly: true });
  assert.equal(only.length, 1);
  assert.equal(only[0].id, "msn_old");
  assertNoTmp(dir);
  console.log("  [ok] archive JSONL is imported once and left byte-for-byte");
}

async function corrupt(createMissions) {
  const dir = process.env.SWARM_DATA_DIR;
  const archive = path.join(dir, "missions-archive.jsonl");
  const original = Buffer.from('{"id":"keep-me","status":"done"}\n{ not json\n');
  fs.writeFileSync(archive, original);
  const missionsBefore = seedHot(dir);
  let seen = null;
  assert.throws(() => engine(createMissions).boot(), (err) => {
    seen = err;
    return err.code === "ECORRUPT" && /refusing to overwrite/.test(err.message) && /corrupt JSONL/.test(err.message);
  });
  assert.deepEqual(fs.readFileSync(archive), original);
  assert.equal(fs.existsSync(archive + ".bak"), false);
  assert.deepEqual(fs.readFileSync(path.join(dir, "missions.json")), missionsBefore);
  assert.equal(fs.existsSync(path.join(dir, "missions.json.bak")), false);
  assertNoTmp(dir);
  console.log("  [ok] corrupt archive kept:", seen.code, seen.message);
}

async function unreadable(createMissions) {
  const dir = process.env.SWARM_DATA_DIR;
  const archive = path.join(dir, "missions-archive.jsonl");
  const original = Buffer.from("do-not-clobber\n");
  fs.writeFileSync(archive, original);
  const missionsBefore = seedHot(dir);
  fs.chmodSync(archive, 0o000);
  let seen = null;
  try {
    assert.throws(() => engine(createMissions).boot(), (err) => {
      seen = err;
      return err.code === "EACCES" && /refusing to overwrite/.test(err.message) && /unreadable JSONL/.test(err.message);
    });
  } finally {
    fs.chmodSync(archive, 0o644);
  }
  assert.ok(seen, "unreadable archive did not throw");
  assert.deepEqual(fs.readFileSync(archive), original);
  assert.equal(fs.existsSync(archive + ".bak"), false);
  assert.deepEqual(fs.readFileSync(path.join(dir, "missions.json")), missionsBefore);
  assert.equal(fs.existsSync(path.join(dir, "missions.json.bak")), false);
  assertNoTmp(dir);
  console.log("  [ok] unreadable archive kept:", seen.code, seen.message);
}

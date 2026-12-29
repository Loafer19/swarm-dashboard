#!/usr/bin/env node
// Smoke for P1-3 (corrupt JSON is never overwritten; temp + fsync + rename + .bak)
// and P1-4 (an unwritable SWARM_DATA_DIR throws; the resolver does not switch dirs).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), "../..");
const storeUrl = pathToFileURL(path.join(root, "server/store/data-dir.js")).href;

if (process.argv[2] === "child") {
  await runChild(process.argv[3]);
} else {
  runParent();
}

function runParent() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "json-store-smoke-"));
  const ro = path.join(tmp, "ro");
  try {
    const explicit = path.join(tmp, "explicit-data");
    const roundCwd = path.join(tmp, "cwd-round");
    fs.mkdirSync(path.join(roundCwd, "data"), { recursive: true });
    fs.writeFileSync(path.join(roundCwd, "data", "decoy.json"), "{\"decoy\":true}\n");
    runChildMode("roundtrip", roundCwd, { SWARM_DATA_DIR: explicit });
    assert.equal(fs.readFileSync(path.join(roundCwd, "data", "decoy.json"), "utf8"), "{\"decoy\":true}\n");
    assert.equal(fs.existsSync(path.join(explicit, "decoy.json")), false);

    const defaultCwd = path.join(tmp, "cwd-default");
    fs.mkdirSync(defaultCwd);
    runChildMode("default", defaultCwd, { SWARM_DATA_DIR: "" });

    fs.mkdirSync(ro, { mode: 0o555 });
    const blocked = path.join(ro, "data");
    const blockedCwd = path.join(tmp, "cwd-blocked");
    fs.mkdirSync(path.join(blockedCwd, "data"), { recursive: true });
    fs.writeFileSync(path.join(blockedCwd, "data", "decoy.json"), "{\"decoy\":true}\n");
    runChildMode("unwritable", blockedCwd, { SWARM_DATA_DIR: blocked });
    assert.equal(fs.existsSync(blocked), false);
    assert.equal(fs.readFileSync(path.join(blockedCwd, "data", "decoy.json"), "utf8"), "{\"decoy\":true}\n");
    assert.equal(fs.existsSync(path.join(blockedCwd, "data", ".write-probe")), false);

    console.log("json-store smoke passed");
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exitCode = err && err.status ? err.status : 1;
  } finally {
    try { fs.chmodSync(ro, 0o755); } catch { /* dir may not exist */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function runChildMode(mode, cwd, envPatch) {
  const env = { ...process.env };
  for (const [key, value] of Object.entries(envPatch)) {
    if (value === "") delete env[key];
    else env[key] = value;
  }
  const res = spawnSync(process.execPath, [self, "child", mode], {
    cwd,
    env,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    const err = new Error("json-store smoke child failed: " + mode);
    err.status = res.status || 1;
    throw err;
  }
  if (res.stdout) process.stdout.write(res.stdout);
}

async function runChild(mode) {
  if (mode === "roundtrip") await roundtrip();
  else if (mode === "default") await defaultDir();
  else if (mode === "unwritable") await unwritable();
  else throw new Error("unknown smoke mode " + mode);
}

async function loadStore() {
  return import(storeUrl);
}

async function roundtrip() {
  const dir = process.env.SWARM_DATA_DIR;
  assert.ok(dir, "SWARM_DATA_DIR is set for the roundtrip");
  const { dataDir, readJson, writeJson } = await loadStore();
  assert.equal(path.resolve(dataDir()), path.resolve(dir));
  assert.equal(fs.existsSync(path.join(process.cwd(), "data", ".write-probe")), false);

  assert.deepEqual(readJson("missing.json", { seeded: true }), { seeded: true });
  assert.equal(fs.existsSync(path.join(dir, "missing.json")), false);

  writeJson("fresh.json", { a: 1, note: "line\nquote\"" });
  assert.equal(fs.existsSync(path.join(dir, "fresh.json.bak")), false);
  assert.equal(fs.readFileSync(path.join(dir, "fresh.json"), "utf8"), JSON.stringify({ a: 1, note: "line\nquote\"" }, null, 2));
  writeJson("fresh.json", { a: 2, note: "line\nquote\"" });
  assert.equal(fs.readFileSync(path.join(dir, "fresh.json.bak"), "utf8"), JSON.stringify({ a: 1, note: "line\nquote\"" }, null, 2));
  assert.deepEqual(readJson("fresh.json", null), { a: 2, note: "line\nquote\"" });

  const original = "[\n  {\"id\":\"m1\",\"status\":\"done\"}\n]\n";
  const missions = path.join(dir, "missions.json");
  fs.writeFileSync(missions, original);
  const loaded = readJson("missions.json", []);
  assert.deepEqual(loaded, [{ id: "m1", status: "done" }]);
  writeJson("missions.json", loaded);
  assert.equal(fs.readFileSync(missions + ".bak", "utf8"), original);
  assert.equal(fs.readFileSync(missions, "utf8"), JSON.stringify(loaded, null, 2));

  const bakBefore = fs.readFileSync(missions + ".bak");
  const corrupt = "{ not json";
  fs.writeFileSync(missions, corrupt);
  assert.throws(() => readJson("missions.json", []), (err) => err.code === "ECORRUPT");
  assert.throws(() => writeJson("missions.json", []), (err) => err.code === "ECORRUPT" && /refusing to overwrite/.test(err.message));
  assert.equal(fs.readFileSync(missions, "utf8"), corrupt);
  assert.deepEqual(fs.readFileSync(missions + ".bak"), bakBefore);

  fs.chmodSync(missions, 0o000);
  try {
    assert.throws(() => readJson("missions.json", []), (err) => err.code === "EACCES");
    assert.throws(() => writeJson("missions.json", [{ id: "wiped" }]), (err) => err.code === "EACCES" && /refusing to overwrite/.test(err.message));
  } finally {
    fs.chmodSync(missions, 0o644);
  }
  assert.equal(fs.readFileSync(missions, "utf8"), corrupt);
  assert.deepEqual(fs.readFileSync(missions + ".bak"), bakBefore);

  const names = fs.readdirSync(dir).sort();
  assert.deepEqual(names, ["fresh.json", "fresh.json.bak", "missions.json", "missions.json.bak"]);
  console.log("  [ok] roundtrip: atomic save, .bak, corrupt and unreadable files kept");
}

async function defaultDir() {
  assert.equal(process.env.SWARM_DATA_DIR, undefined);
  const { dataDir, readJson, writeJson } = await loadStore();
  const got = dataDir();
  assert.equal(path.resolve(got), path.resolve(process.cwd(), "data"));
  writeJson("local.json", { ok: 1 });
  assert.deepEqual(readJson("local.json", null), { ok: 1 });
  console.log("  [ok] default data dir is ./data when SWARM_DATA_DIR is unset");
}

async function unwritable() {
  const blocked = process.env.SWARM_DATA_DIR;
  assert.ok(blocked, "SWARM_DATA_DIR points at an unwritable path");
  const { dataDir } = await loadStore();
  assert.throws(() => dataDir(), (err) => {
    assert.equal(err.code, "EACCES");
    assert.match(err.message, /not writable/);
    assert.ok(err.message.includes(blocked), err.message);
    return true;
  });
  console.log("  [ok] unwritable SWARM_DATA_DIR throws");
}

#!/usr/bin/env node
// One-time JSON import: files stay byte-for-byte, a second start does not
// re-read them, and corrupt or unreadable JSON fails before the marker is set.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);

if (process.argv[2] === "child") {
  await runChild(process.argv[3]);
} else {
  runParent();
}

function runParent() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-import-smoke-"));
  try {
    const dir = path.join(tmp, "data");
    fs.mkdirSync(dir);
    writeFixture(dir);
    const before = checksums(dir);
    const first = runChildMode("summarize", dir);
    assert.deepEqual(checksums(dir), before);
    assert.equal(first.marker, true);
    assert.deepEqual(first.missionIds, ["msn_hot", "msn_old"]);
    assert.equal(first.archivedId, "msn_old");
    assert.equal(first.note, "keep");
    assert.equal(first.eventId, "mev_1");
    assert.equal(first.relPath, "artifacts/msn_hot/art_1__note.txt");
    assert.equal(first.artifactBytes, false);

    fs.writeFileSync(path.join(dir, "missions.json"), JSON.stringify([{ id: "msn_edited", title: "edited" }], null, 2));
    fs.writeFileSync(path.join(dir, "budgets.json"), JSON.stringify({ note: "changed" }));
    const second = runChildMode("summarize", dir);
    assert.deepEqual(second.missionIds, first.missionIds);
    assert.equal(second.note, "keep");
    assert.equal(fs.readFileSync(path.join(dir, "budgets.json"), "utf8"), JSON.stringify({ note: "changed" }));
    console.log("  [ok] import once; later edits to the JSON backup are ignored");

    const corruptDir = path.join(tmp, "corrupt");
    fs.mkdirSync(corruptDir);
    const corruptMissions = Buffer.from("{ not json\n");
    const corruptArchive = Buffer.from('{"id":"stay","status":"done"}\n');
    fs.writeFileSync(path.join(corruptDir, "missions.json"), corruptMissions);
    fs.writeFileSync(path.join(corruptDir, "missions-archive.jsonl"), corruptArchive);
    const corrupt = runChildMode("fail", corruptDir, { expectStatus: 2 });
    assert.equal(corrupt.code, "ECORRUPT");
    assert.match(corrupt.message, /refusing to overwrite/);
    assert.match(corrupt.message, /corrupt JSON/);
    assert.equal(corrupt.marker, "none");
    assert.deepEqual(fs.readFileSync(path.join(corruptDir, "missions.json")), corruptMissions);
    assert.deepEqual(fs.readFileSync(path.join(corruptDir, "missions-archive.jsonl")), corruptArchive);
    console.log("  [ok] corrupt JSON is not overwritten and is not marked imported");

    const lockedDir = path.join(tmp, "locked");
    fs.mkdirSync(lockedDir);
    const locked = path.join(lockedDir, "memory-events.jsonl");
    const lockedBytes = Buffer.from("do-not-clobber\n");
    fs.writeFileSync(locked, lockedBytes);
    fs.chmodSync(locked, 0o000);
    try {
      const denied = runChildMode("fail", lockedDir, { expectStatus: 2 });
      assert.equal(denied.code, "EACCES");
      assert.match(denied.message, /refusing to overwrite/);
      assert.match(denied.message, /unreadable JSONL/);
      assert.equal(denied.marker, "none");
    } finally {
      fs.chmodSync(locked, 0o644);
    }
    assert.deepEqual(fs.readFileSync(locked), lockedBytes);
    console.log("  [ok] unreadable JSONL is not overwritten and is not marked imported");

    const ro = path.join(tmp, "ro");
    fs.mkdirSync(ro, { mode: 0o555 });
    const blocked = path.join(ro, "data");
    const unwritable = runChildMode("fail", blocked, { expectStatus: 2 });
    assert.match(unwritable.message, /not writable/);
    assert.equal(fs.existsSync(blocked), false);
    console.log("  [ok] unwritable SWARM_DATA_DIR fails startup");

    console.log("sqlite-import smoke passed");
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exitCode = 1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function writeFixture(dir) {
  fs.writeFileSync(path.join(dir, "missions.json"), JSON.stringify([
    { id: "msn_hot", title: "Hot", status: "done", workers: [{ id: "wrk_1", title: "Worker", status: "succeeded" }] },
  ], null, 2));
  fs.writeFileSync(path.join(dir, "missions-archive.jsonl"), '{"id":"msn_old","title":"Old","status":"done","archivedAt":"2019-01-01T00:00:00.000Z"}\n');
  fs.writeFileSync(path.join(dir, "budgets.json"), JSON.stringify({ note: "keep" }));
  fs.writeFileSync(path.join(dir, "notes.json"), JSON.stringify({ note: "unknown-payload" }));
  fs.writeFileSync(path.join(dir, "memory-events.jsonl"), '{"id":"mev_1","ts":"2020-01-01T00:00:00.000Z","event":"create","scopeId":"global","entryId":"mi_1","key":"k"}\n');
  fs.mkdirSync(path.join(dir, "artifacts"));
  fs.writeFileSync(path.join(dir, "artifacts", "blob.bin"), Buffer.from("not-json-bytes"));
  fs.writeFileSync(path.join(dir, "artifacts", "index.json"), JSON.stringify({
    artifacts: [{ id: "art_1", missionId: "msn_hot", name: "note.txt", storedAs: "art_1__note.txt", type: "file", size: 4 }],
  }));
}

function checksums(dir) {
  const out = {};
  function walk(abs, rel) {
    for (const name of fs.readdirSync(abs)) {
      if (name === "swarm.sqlite" || name.startsWith("swarm.sqlite-")) continue;
      const child = path.join(abs, name);
      const childRel = rel ? rel + "/" + name : name;
      const st = fs.statSync(child);
      if (st.isDirectory()) walk(child, childRel);
      else out[childRel] = crypto.createHash("sha256").update(fs.readFileSync(child)).digest("hex");
    }
  }
  walk(dir, "");
  return out;
}

function runChildMode(mode, dir, { expectStatus = 0 } = {}) {
  const res = spawnSync(process.execPath, [self, "child", mode], {
    env: { ...process.env, SWARM_DATA_DIR: dir },
    encoding: "utf8",
  });
  if (res.status !== expectStatus) {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    throw new Error("sqlite-import child " + mode + " status " + res.status);
  }
  const line = String(res.stdout || "").trim().split("\n").filter((row) => row.startsWith("{")).pop();
  return JSON.parse(line);
}

async function runChild(mode) {
  const { openDatabase, exportBackup, readMissionArchive } = await import(pathToStore("db.js"));
  const { readJson } = await import(pathToStore("data-dir.js"));
  const { readMemoryEvents } = await import(pathToStore("memory-events.js"));
  if (mode !== "summarize") {
    try {
      openDatabase();
      console.log(JSON.stringify({ code: "", message: "started", marker: "set" }));
      process.exit(0);
    } catch (err) {
      let marker = "none";
      try {
        const { createRequire } = await import("node:module");
        const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
        const file = path.join(process.env.SWARM_DATA_DIR, "swarm.sqlite");
        if (fs.existsSync(file)) {
          const db = new DatabaseSync(file, { readOnly: true });
          const row = db.prepare("SELECT value FROM meta WHERE key = ?").get("import_complete");
          marker = row ? "set" : "none";
          db.close();
        }
      } catch (readErr) {
        marker = "unreadable";
      }
      console.log(JSON.stringify({ code: err.code || "", message: err.message || String(err), marker }));
      process.exit(2);
    }
  }
  openDatabase();
  const hot = readJson("missions.json", []);
  const archived = readMissionArchive();
  const note = readJson("budgets.json", null);
  const events = readMemoryEvents({});
  const backup = exportBackup();
  const artifact = backup.tables.artifacts[0] || {};
  console.log(JSON.stringify({
    marker: true,
    missionIds: [...hot, ...archived].map((item) => item.id).sort(),
    archivedId: archived[0] ? archived[0].id : null,
    note: note && note.note,
    eventId: events[0] ? events[0].id : null,
    relPath: artifact.relPath || null,
    artifactBytes: Object.prototype.hasOwnProperty.call(artifact, "bytes") || Object.prototype.hasOwnProperty.call(artifact, "content"),
  }));
}

function pathToStore(name) {
  return new URL("../../server/store/" + name, import.meta.url).href;
}

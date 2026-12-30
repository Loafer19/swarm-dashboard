#!/usr/bin/env node
// Startup import with payload trees present: artifact bodies, local logs, and
// supervisor scratch are never imported and never block startup. Worker drains
// are read from sqlite after a restart, not from the stale JSON file.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), "../..");

if (process.argv[2] === "drains-child") {
  await drainsChild();
} else {
  await runParent();
}

function writePayloadTree(dir) {
  fs.writeFileSync(path.join(dir, "missions.json"), JSON.stringify([
    { id: "msn_1", title: "Hot", status: "done" },
  ], null, 2));
  fs.writeFileSync(path.join(dir, "missions-archive.jsonl"), '{"id":"msn_0","title":"Old","status":"done","archivedAt":"2019-01-01T00:00:00.000Z"}\n');
  fs.writeFileSync(path.join(dir, "worker-drains.json"), JSON.stringify(["node-a"]));
  fs.mkdirSync(path.join(dir, "artifacts", "msn_1"), { recursive: true });
  fs.writeFileSync(path.join(dir, "artifacts", "index.json"), JSON.stringify({
    artifacts: [
      { id: "art_x", missionId: "msn_1", name: "report.json", storedAs: "art_x__report.json", type: "file", size: 30 },
      { id: "art_y", missionId: "msn_1", name: "events.jsonl", storedAs: "art_y__events.jsonl", type: "file", size: 26 },
    ],
  }));
  fs.writeFileSync(path.join(dir, "artifacts", "msn_1", "art_x__report.json"), JSON.stringify({ summary: "artifact-bytes" }));
  // A valid JSONL artifact body: previously threw ECORRUPT and stopped startup.
  fs.writeFileSync(path.join(dir, "artifacts", "msn_1", "art_y__events.jsonl"), '{"id":"row1","ok":true}\n');
  // A corrupt artifact body must not abort the import either.
  fs.writeFileSync(path.join(dir, "artifacts", "msn_1", "art_z__broken.json"), "{ not json");
  fs.mkdirSync(path.join(dir, "local-logs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "local-logs", "run1.jsonl"), '{"t":1}\n');
  fs.writeFileSync(path.join(dir, "local-logs", "run2.json"), "{ broken");
  fs.mkdirSync(path.join(dir, "supervisor-scratch", "run1"), { recursive: true });
  fs.writeFileSync(path.join(dir, "supervisor-scratch", "run1", "out.json"), '{"scratch":true}');
  fs.mkdirSync(path.join(dir, "repos", "demo"), { recursive: true });
  fs.writeFileSync(path.join(dir, "repos", "demo", "package.json"), '{"name":"demo"}');
  fs.writeFileSync(path.join(dir, "unknown.json"), JSON.stringify({ payload: "unknown-bytes" }));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function startServer(dir) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, "server", "index.js")], {
    cwd: root,
    env: { ...process.env, SWARM_DATA_DIR: dir, DASHBOARD_PASSWORD: "smoke-pass", PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "test" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) throw new Error("server exited " + child.exitCode + ": " + log);
    try {
      const res = await fetch("http://127.0.0.1:" + port + "/api/health");
      if (res.ok) return { child, port, log: () => log };
    } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill("SIGKILL");
  throw new Error("server did not become healthy: " + log);
}

async function stopServer(server) {
  if (server.child.exitCode != null) return;
  server.child.kill("SIGTERM");
  await new Promise((resolve) => {
    const t = setTimeout(() => { server.child.kill("SIGKILL"); resolve(); }, 5000);
    server.child.on("exit", () => { clearTimeout(t); resolve(); });
  });
}

async function login(port) {
  const res = await fetch("http://127.0.0.1:" + port + "/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "smoke-pass" }),
  });
  assert.equal(res.status, 200, "login");
  return String(res.headers.get("set-cookie") || "").split(";")[0];
}

async function getJson(port, cookie, url) {
  const res = await fetch("http://127.0.0.1:" + port + url, { headers: { cookie } });
  return { status: res.status, body: await res.json() };
}

async function drainsChild() {
  // Import workers.js the way app.js does: statically, before openDatabase().
  const workers = await import(new URL("../../server/store/workers.js", import.meta.url).href);
  const { openDatabase, exportBackup } = await import(new URL("../../server/store/db.js", import.meta.url).href);
  openDatabase();
  const backup = exportBackup();
  const drains = backup.tables.workers.filter((w) => w.kind === "drain").map((w) => w.id).sort();
  console.log(JSON.stringify({
    drains,
    skipA: workers.skipDraining("node-a"),
    skipB: workers.skipDraining("node-b"),
  }));
}

async function runParent() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-startup-smoke-"));
  let server = null;
  try {
    const dir = path.join(tmp, "data");
    fs.mkdirSync(dir);
    writePayloadTree(dir);
    server = await startServer(dir);
    const cookie = await login(server.port);
    const missions = await getJson(server.port, cookie, "/api/missions?includeArchived=1");
    assert.equal(missions.status, 200);
    const ids = (Array.isArray(missions.body) ? missions.body : missions.body.missions || []).map((m) => m.id).sort();
    assert.deepEqual(ids, ["msn_0", "msn_1"]);
    const backup = await getJson(server.port, cookie, "/api/backup");
    assert.equal(backup.status, 200);
    const metaKeys = backup.body.tables.meta.map((row) => row.key);
    const leaked = metaKeys.filter((key) => key.startsWith("doc:") || key.startsWith("present:")).filter((key) =>
      key.includes("artifacts/msn_1") || key.includes("local-logs") || key.includes("supervisor-scratch") || key.includes("repos/") || key.includes("unknown.json"));
    assert.deepEqual(leaked, [], "payload files leaked into meta");
    const text = JSON.stringify(backup.body);
    assert.equal(text.includes("artifact-bytes"), false, "artifact bytes in backup");
    assert.equal(text.includes("unknown-bytes"), false, "unknown file bytes in backup");
    assert.equal(backup.body.tables.artifacts.length, 2);
    assert.equal(fs.readFileSync(path.join(dir, "artifacts", "msn_1", "art_y__events.jsonl"), "utf8"), '{"id":"row1","ok":true}\n');
    console.log("  [ok] payload trees are skipped; server starts and missions import");

    // Drains written after import live only in sqlite. The JSON file stays ["node-a"].
    const { DatabaseSync } = (await import("node:module")).createRequire(import.meta.url)("node:sqlite");
    await stopServer(server);
    server = null;
    const db = new DatabaseSync(path.join(dir, "swarm.sqlite"));
    db.prepare("INSERT INTO workers (worker_key, id, mission_id, kind, position, data) VALUES ('drain:node-b', 'node-b', NULL, 'drain', 1, ?)").run(JSON.stringify({ id: "node-b" }));
    db.close();
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "worker-drains.json"), "utf8")), ["node-a"]);
    const child = spawnSync(process.execPath, [self, "drains-child"], {
      cwd: root,
      env: { ...process.env, SWARM_DATA_DIR: dir },
      encoding: "utf8",
    });
    assert.equal(child.status, 0, child.stderr);
    const out = JSON.parse(String(child.stdout).trim().split("\n").filter((l) => l.startsWith("{")).pop());
    assert.deepEqual(out.drains, ["node-a", "node-b"]);
    assert.equal(out.skipA, true);
    assert.equal(out.skipB, true, "drain saved in sqlite was lost after restart");
    console.log("  [ok] drains load from sqlite after restart");

    // A corrupt known store file still fails closed.
    const bad = path.join(tmp, "bad");
    fs.mkdirSync(bad);
    writePayloadTree(bad);
    fs.writeFileSync(path.join(bad, "missions.json"), "{ not json");
    const failed = spawnSync(process.execPath, [path.join(root, "server", "index.js")], {
      cwd: root,
      env: { ...process.env, SWARM_DATA_DIR: bad, DASHBOARD_PASSWORD: "smoke-pass", PORT: String(await freePort()) },
      encoding: "utf8",
      timeout: 20000,
    });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /refusing to overwrite corrupt JSON/);
    const check = new DatabaseSync(path.join(bad, "swarm.sqlite"), { readOnly: true });
    assert.equal(check.prepare("SELECT value FROM meta WHERE key = 'import_complete'").get(), undefined);
    check.close();
    assert.equal(fs.readFileSync(path.join(bad, "missions.json"), "utf8"), "{ not json");
    console.log("  [ok] corrupt known store file still fails closed");

    console.log("sqlite-startup smoke passed");
  } catch (err) {
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  } finally {
    if (server) await stopServer(server);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

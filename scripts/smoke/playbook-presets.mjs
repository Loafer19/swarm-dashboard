#!/usr/bin/env node
// Playbooks: defaults are ordinary playbooks. Deletion persists across restarts,
// restoring defaults adds only missing ones, and active runs prevent deletion.
// edited preset with its edits, and a playbook with an active run cannot be removed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { presetPlaybooks } from "../../server/store/playbooks.js";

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
    env: { ...process.env, SWARM_DATA_DIR: dir, DASHBOARD_PASSWORD: "smoke-pass", PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "test", SWARM_ADAPTER: "demo" },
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-playbook-defaults-"));
let server;

function withDb(fn) {
  const db = new DatabaseSync(path.join(tmp, "swarm.sqlite"));
  try { return fn(db); } finally { db.close(); }
}

try {
  server = await startServer(tmp);
  let api = await client(server);
  let list = (await api("GET", "/api/playbooks")).body;
  const defaults = presetPlaybooks();
  const defaultIds = defaults.map((p) => p.id);
  assert.ok(defaultIds.length >= 2, "defaults are seeded");
  assert.deepEqual(list.playbooks.map((p) => p.id), defaultIds);
  assert.ok(list.playbooks.every((p) => !("builtin" in p)), "defaults are ordinary playbooks");
  assert.equal("hiddenPresets" in list, false);

  // User playbook: create, delete.
  const src = list.playbooks.find((p) => p.id === defaultIds[0]);
  const created = await api("POST", "/api/playbooks", { name: "Smoke custom", description: "x", steps: src.steps, budgetCapUsd: 1 });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const customId = created.body.playbook.id;
  const del = await api("DELETE", "/api/playbooks/" + customId);
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.deepEqual(del.body, { ok: true, id: customId });
  assert.equal((await api("GET", "/api/playbooks/" + customId)).status, 404);

  // Existing install migration keeps edited defaults unchanged.
  const keptId = defaultIds[0];
  const kept = list.playbooks.find((p) => p.id === keptId);
  const edited = await api("PUT", "/api/playbooks/" + keptId, { ...kept, name: kept.name + " edited" });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const editedPlaybook = (await api("GET", "/api/playbooks/" + keptId)).body.playbook;

  await stopServer(server);
  server = null;
  withDb((db) => {
    for (const row of db.prepare("SELECT id, data FROM playbooks").all()) {
      const p = JSON.parse(row.data);
      db.prepare("UPDATE playbooks SET data = ? WHERE id = ?").run(JSON.stringify({ ...p, builtin: defaultIds.includes(p.id) }), row.id);
    }
    const row = db.prepare("SELECT key, value FROM meta WHERE value LIKE '%\"version\"%'").all()
      .filter((r) => r.key.includes("playbooks.json"));
    assert.equal(row.length, 1, JSON.stringify(row));
    db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(JSON.stringify({ version: 1 }), row[0].key);
  });
  server = await startServer(tmp);
  api = await client(server);
  list = (await api("GET", "/api/playbooks")).body;
  assert.deepEqual(list.playbooks.find((p) => p.id === keptId), editedPlaybook, "migration preserves edited default");
  assert.ok(list.playbooks.every((p) => !("builtin" in p)));
  withDb((db) => {
    const stored = db.prepare("SELECT data FROM playbooks").all().map((r) => JSON.parse(r.data));
    assert.ok(stored.every((p) => !("builtin" in p)), "migration persisted in SQLite");
    const meta = db.prepare("SELECT value FROM meta").all();
    assert.ok(meta.every((r) => !String(r.value).includes("removedBuiltins")));
  });

  // Delete a default: it is really removed and stays deleted after restart.
  const deletedId = defaultIds[1];
  const removed = await api("DELETE", "/api/playbooks/" + deletedId);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal((await api("GET", "/api/playbooks/" + deletedId)).status, 404);
  withDb((db) => assert.equal(db.prepare("SELECT id FROM playbooks WHERE id = ?").get(deletedId), undefined));

  await stopServer(server);
  server = await startServer(tmp);
  api = await client(server);
  list = (await api("GET", "/api/playbooks")).body;
  assert.ok(!list.playbooks.some((p) => p.id === deletedId), "deleted default stays deleted after restart");

  assert.equal((await api("POST", "/api/playbooks/restore-hidden", {})).status, 404);
  assert.equal((await api("POST", "/api/playbooks/" + deletedId + "/restore", {})).status, 404);

  // Restore defaults re-creates only missing defaults.
  const custom = await api("POST", "/api/playbooks", { name: "Keep custom", steps: src.steps });
  assert.equal(custom.status, 201);
  const restored = await api("POST", "/api/playbooks/restore-defaults", {});
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual(restored.body.restored, [deletedId]);
  list = (await api("GET", "/api/playbooks")).body;
  assert.deepEqual(list.playbooks.find((p) => p.id === keptId), editedPlaybook, "restore does not overwrite existing default");
  assert.equal(list.playbooks.find((p) => p.id === deletedId).name, defaults[1].name);
  assert.ok(list.playbooks.some((p) => p.id === custom.body.playbook.id), "custom playbook remains");
  const again = await api("POST", "/api/playbooks/restore-defaults", {});
  assert.deepEqual(again.body.restored, []);

  // Active run blocks deletion.
  const gateSteps = [{ id: "gate", label: "Wait for approval", type: "gate", gate: true, dependsOn: [], gateConfig: { message: "Approve?" } }];
  const gated = await api("POST", "/api/playbooks", { name: "Active run smoke", steps: gateSteps });
  assert.equal(gated.status, 201, JSON.stringify(gated.body));
  const gatedId = gated.body.playbook.id;
  const run = await api("POST", "/api/playbooks/" + gatedId + "/run", { task: "smoke active run" });
  assert.equal(run.status, 201, JSON.stringify(run.body));
  const current = (await api("GET", "/api/playbook-runs?limit=40")).body;
  const currentRuns = Array.isArray(current) ? current : current.runs || [];
  const state = currentRuns.find((r) => r.id === run.body.run.id) || run.body.run;
  assert.ok(["running", "waiting_approval", "waiting_gate"].includes(state.status), "run is active: " + state.status);
  const blocked = await api("DELETE", "/api/playbooks/" + gatedId);
  assert.equal(blocked.status, 409, "active run blocks deletion");
  await api("POST", "/api/playbook-runs/" + run.body.run.id + "/stop", {});
  assert.equal((await api("DELETE", "/api/playbooks/" + gatedId)).status, 200, "deletion works after stop");

  const defaultRun = await api("POST", "/api/playbooks/" + keptId + "/run", { task: "smoke default active run" });
  assert.equal(defaultRun.status, 201, JSON.stringify(defaultRun.body));
  assert.ok(["running", "waiting_approval", "waiting_gate"].includes(defaultRun.body.run.status), "default run is active");
  assert.equal((await api("DELETE", "/api/playbooks/" + keptId)).status, 409, "active run blocks deleting a default");
  await api("POST", "/api/playbook-runs/" + defaultRun.body.run.id + "/stop", {});

  // Deleting every playbook must leave an empty list after restart.
  for (const p of (await api("GET", "/api/playbooks")).body.playbooks) {
    assert.equal((await api("DELETE", "/api/playbooks/" + p.id)).status, 200);
  }
  await stopServer(server);
  server = await startServer(tmp);
  api = await client(server);
  assert.deepEqual((await api("GET", "/api/playbooks")).body.playbooks, [], "empty library stays empty after restart");

  console.log("playbook defaults smoke passed");
} catch (err) {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
} finally {
  await stopServer(server);
  fs.rmSync(tmp, { recursive: true, force: true });
}

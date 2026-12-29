#!/usr/bin/env node
// Playbooks: a user playbook is deleted, a built-in preset is hidden (and stays
// hidden across a restart), lists exclude hidden presets, restore brings back an
// edited preset with its edits, and a playbook with an active run cannot be removed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
    try { if ((await fetch("http://127.0.0.1:" + port + "/healthz")).ok) return { child, port }; } catch { /* not yet */ }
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-playbook-presets-"));
let server;
try {
  server = await startServer(tmp);
  let api = await client(server);
  let list = (await api("GET", "/api/playbooks")).body;
  const presetIds = list.playbooks.filter((p) => p.builtin).map((p) => p.id);
  assert.ok(presetIds.length >= 2, "presets exist");
  assert.deepEqual(list.hiddenPresets, []);

  // User playbook: create, delete.
  const src = list.playbooks.find((p) => p.id === presetIds[0]);
  const created = await api("POST", "/api/playbooks", { name: "Smoke custom", description: "x", steps: src.steps, budgetCapUsd: 1 });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const customId = created.body.playbook.id;
  const del = await api("DELETE", "/api/playbooks/" + customId);
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.equal(del.body.hidden, false);
  list = (await api("GET", "/api/playbooks")).body;
  assert.ok(!list.playbooks.some((p) => p.id === customId), "deleted user playbook is gone");
  assert.equal((await api("GET", "/api/playbooks/" + customId)).status, 404);

  // Edit a preset in place, then hide it.
  const presetId = presetIds[1];
  const preset = list.playbooks.find((p) => p.id === presetId);
  const edited = await api("PUT", "/api/playbooks/" + presetId, { ...preset, name: preset.name + " edited" });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const hide = await api("DELETE", "/api/playbooks/" + presetId);
  assert.equal(hide.status, 200, JSON.stringify(hide.body));
  assert.equal(hide.body.hidden, true);
  list = (await api("GET", "/api/playbooks")).body;
  assert.ok(!list.playbooks.some((p) => p.id === presetId), "hidden preset excluded from list");
  assert.deepEqual(list.hiddenPresets.map((h) => h.id), [presetId]);
  assert.equal(list.hiddenPresets[0].name, preset.name + " edited");

  // Hidden survives a restart and is not re-seeded from code.
  await stopServer(server);
  server = await startServer(tmp);
  api = await client(server);
  list = (await api("GET", "/api/playbooks")).body;
  assert.ok(!list.playbooks.some((p) => p.id === presetId), "hidden preset stays hidden after restart");
  assert.deepEqual(list.hiddenPresets.map((h) => h.id), [presetId]);

  // Restore brings back the edited version.
  const restored = await api("POST", "/api/playbooks/" + presetId + "/restore", {});
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal(restored.body.playbook.name, preset.name + " edited");
  assert.equal(restored.body.playbook.builtin, true);
  list = (await api("GET", "/api/playbooks")).body;
  assert.ok(list.playbooks.some((p) => p.id === presetId && p.name === preset.name + " edited"), "restored preset keeps edits");
  assert.deepEqual(list.hiddenPresets, []);
  assert.equal((await api("POST", "/api/playbooks/" + presetId + "/restore", {})).status, 409, "restoring a visible preset is rejected");

  // Restore all.
  for (const id of presetIds.slice(0, 2)) assert.equal((await api("DELETE", "/api/playbooks/" + id)).status, 200);
  assert.equal((await api("GET", "/api/playbooks")).body.hiddenPresets.length, 2);
  const all = await api("POST", "/api/playbooks/restore-hidden", {});
  assert.equal(all.status, 200);
  assert.equal(all.body.restored.length, 2);
  list = (await api("GET", "/api/playbooks")).body;
  assert.deepEqual(list.hiddenPresets, []);
  for (const id of presetIds) assert.ok(list.playbooks.some((p) => p.id === id), "preset " + id + " visible again");

  // Active run blocks removal.
  const run = await api("POST", "/api/playbooks/" + presetIds[0] + "/run", { task: "smoke active run" });
  assert.equal(run.status, 201, JSON.stringify(run.body));
  const active = ["running", "waiting_approval", "waiting_gate"].includes(run.body.run.status);
  if (active) {
    const blocked = await api("DELETE", "/api/playbooks/" + presetIds[0]);
    assert.equal(blocked.status, 409, "active run blocks hiding");
    await api("POST", "/api/playbook-runs/" + run.body.run.id + "/stop", {});
    assert.equal((await api("DELETE", "/api/playbooks/" + presetIds[0])).status, 200, "hide works after stop");
  } else {
    console.log("note: demo run finished immediately (" + run.body.run.status + "), active-run block not exercised");
  }
  console.log("playbook-presets smoke passed");
} catch (err) {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
} finally {
  await stopServer(server);
  fs.rmSync(tmp, { recursive: true, force: true });
}

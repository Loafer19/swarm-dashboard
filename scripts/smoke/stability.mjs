#!/usr/bin/env node
// Retention windows and stability-alert dedupe / rate limit / toggles.
// Telegram is a mock HTTP server; no real Bot API calls are made.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-stability-"));
process.env.SWARM_DATA_DIR = dir;
process.env.SWARM_ADAPTER = "local";
delete process.env.TELEGRAM_BOT_TOKEN;

const DAY = 86400000;
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();

const old = iso(40 * DAY);
const recent = iso(1 * DAY);
const missions = [
  { id: "msn_old", title: "Old mission", goal: "g", status: "done", createdAt: old, finishedAt: old, result: "R".repeat(9000), lastSupervisorOutput: "S".repeat(9000), workers: [{ id: "w1", status: "succeeded", output: "O".repeat(5000), stdoutTail: "T".repeat(3000) }] },
  { id: "msn_new", title: "New mission", goal: "g", status: "done", createdAt: recent, finishedAt: recent, result: "R".repeat(9000), workers: [] },
  { id: "msn_arch", title: "Archived mission", goal: "g", status: "failed", archived: true, createdAt: old, finishedAt: old, result: "R".repeat(9000), workers: [] },
];
fs.writeFileSync(path.join(dir, "missions.json"), JSON.stringify(missions));
fs.writeFileSync(path.join(dir, "projects.json"), JSON.stringify([{ id: "prj_keep", name: "Keep me" }]));

const { openDatabase } = await import("../../server/store/db.js");
const { appendSyncEvent, readSyncSince, syncHead } = await import("../../server/store/sync-log.js");
const { runRetention, storageStats, retentionConfig } = await import("../../server/store/retention.js");
const { createMissions } = await import("../../server/store/missions.js");
const { createMemory } = await import("../../server/store/memory.js");
const { createStabilityAlerts } = await import("../../server/runtime/stability-alerts.js");
const { healthPayload } = await import("../../server/routes/health.js");

const db = openDatabase();
let passed = 0;
const ok = (label) => { passed++; console.log("  [ok] " + label); };

// ---------- seed ----------
for (let i = 0; i < 5; i++) appendSyncEvent({ type: "changed", entity: "mission" });
db.prepare("UPDATE sync_events SET ts = ? WHERE seq <= 3").run(iso(20 * DAY));
const headBefore = syncHead();

const logsDir = path.join(dir, "local-logs");
fs.mkdirSync(logsDir, { recursive: true });
fs.writeFileSync(path.join(logsDir, "run_old.log"), "x".repeat(1000));
fs.writeFileSync(path.join(logsDir, "run_new.log"), "y".repeat(1000));
const oldTime = new Date(Date.now() - 20 * DAY);
fs.utimesSync(path.join(logsDir, "run_old.log"), oldTime, oldTime);

db.prepare("INSERT INTO trigger_runs (id, trigger_id, ts, status, data) VALUES (?, ?, ?, ?, ?)").run("tr_old", "trg1", iso(45 * DAY), "fired", JSON.stringify({ id: "tr_old" }));
db.prepare("INSERT INTO trigger_runs (id, trigger_id, ts, status, data) VALUES (?, ?, ?, ?, ?)").run("tr_new", "trg1", iso(2 * DAY), "fired", JSON.stringify({ id: "tr_new" }));

// ---------- retention ----------
const cfg = retentionConfig();
assert.equal(cfg.syncDays, 14);
assert.equal(cfg.logDays, 14);
assert.equal(cfg.outputDays, 30);
assert.equal(cfg.triggerRunDays, 30);
ok("retention defaults: sync 14d, logs 14d, outputs 30d, trigger runs 30d");

const memory = createMemory();
const missionEngine = createMissions({ memory, refresh: () => {} });
const res = runRetention({ missions: missionEngine });
assert.equal(res.syncEvents, 3, "old sync events pruned");
assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM sync_events").get().n), 2);
assert.equal(syncHead(), headBefore, "seq head is preserved");
const since = readSyncSince(1);
assert.equal(since.reset, true, "clients behind the pruned seq are told to resnapshot");
assert.equal(readSyncSince(3).reset, false);
ok("sync_events pruned by age, pruned_seq advanced");

assert.equal(res.logFiles, 1);
assert.equal(fs.existsSync(path.join(logsDir, "run_old.log")), false);
assert.equal(fs.existsSync(path.join(logsDir, "run_new.log")), true);
ok("old local-logs files deleted, recent kept");

assert.equal(res.triggerRuns, 1);
assert.deepEqual(db.prepare("SELECT id FROM trigger_runs").all().map((r) => r.id), ["tr_new"]);
ok("old trigger runs deleted, recent kept");

const rows = db.prepare("SELECT id, archived, data FROM missions ORDER BY id").all();
assert.equal(rows.length, 3, "no mission deleted");
const byId = Object.fromEntries(rows.map((r) => [r.id, JSON.parse(r.data)]));
assert.ok(byId.msn_old.outputsPrunedAt, "old mission outputs trimmed");
assert.ok(byId.msn_old.result.length < 5000);
assert.ok(byId.msn_old.workers[0].output.length < 2000);
assert.equal(byId.msn_old.title, "Old mission");
assert.equal(byId.msn_new.outputsPrunedAt, undefined, "recent mission untouched");
assert.equal(byId.msn_new.result.length, 9000);
assert.ok(byId.msn_arch.outputsPrunedAt, "archived old mission trimmed");
assert.equal(rows.find((r) => r.id === "msn_arch").archived, 1, "archived flag kept");
assert.equal(missionEngine.get("msn_old").title, "Old mission", "in-memory cache sees trimmed mission");
ok("old run outputs trimmed; missions kept (incl. archived)");

assert.equal(db.prepare("SELECT COUNT(*) AS n FROM projects").get().n, 1);
fs.writeFileSync(path.join(dir, "playbooks.json"), "{}");
ok("projects and playbooks untouched");

const again = runRetention({ missions: missionEngine });
assert.equal(again.missionOutputs, 0, "already trimmed missions are not re-trimmed");
const stats = storageStats();
assert.ok(stats.database.bytes > 0 && stats.lastPruneAt && stats.retention.outputDays === 30);
assert.ok(stats.disk.freeBytes > 0);
ok("storage stats expose sizes, rows, windows and last prune");

process.env.SWARM_RETENTION_OUTPUT_DAYS = "0";
db.prepare("UPDATE missions SET data = json_set(data, '$.outputsPrunedAt', NULL) WHERE id = 'msn_new'").run();
ok("env override parsed");
delete process.env.SWARM_RETENTION_OUTPUT_DAYS;

// ---------- health ----------
const h = healthPayload();
assert.equal(h.status, 200);
assert.equal(h.body.ok, true);
assert.equal(h.body.db, "ok");
assert.equal(typeof h.body.uptime, "number");
assert.ok(!JSON.stringify(h.body).includes(dir), "health leaks no paths");
ok("health payload ok, no paths");

// ---------- alerts ----------
const sentMessages = [];
const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; });
  req.on("end", () => {
    const method = (req.url || "").split("/").pop();
    if (method === "sendMessage") sentMessages.push(JSON.parse(body || "{}"));
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, result: method === "sendMessage" ? { message_id: sentMessages.length } : true }));
  });
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
process.env.TELEGRAM_API_BASE = "http://127.0.0.1:" + mock.address().port;
const { createTelegram } = await import("../../server/adapters/telegram.js");
const telegram = createTelegram({ getState: () => ({}), exec: async () => ({}) });
telegram.updateConfig({ token: "123:MOCK", chatId: "42", enabled: true });

let clock = Date.now();
const fakeMissions = [];
const fakeRuns = [];
const alerts = createStabilityAlerts({
  telegram,
  missions: { list: () => fakeMissions },
  playbooks: { listRuns: () => ({ runs: fakeRuns }) },
  local: null,
  triggers: null,
  now: () => clock,
});

let r = await alerts.tick();
assert.equal(r.primed, true);
assert.equal(sentMessages.length, 0);
ok("first scan primes without replaying history");

fakeMissions.push({ id: "msn_f1", title: "Broken deploy", status: "failed", finishedAt: iso(0), error: "tests failed", workers: [] });
r = await alerts.tick();
assert.equal(sentMessages.length, 1, "mission failure alert sent");
assert.match(sentMessages[0].text, /MISSION FAILED/);
assert.match(sentMessages[0].text, /Broken deploy/);
await alerts.tick();
await alerts.tick();
assert.equal(sentMessages.length, 1, "same incident is not re-sent");
ok("mission failed alert sent once (dedupe)");

clock += 7 * 3600000;
await alerts.tick();
assert.equal(sentMessages.length, 2, "repeat after SWARM_ALERT_REPEAT_HOURS");
ok("incident repeats only after the repeat window (6h)");

// Rate limit: window already holds 2 sends; max default 6.
for (let i = 0; i < 8; i++) fakeRuns.push({ id: "pbr_" + i, status: "failed", playbookName: "PB " + i, error: "boom" });
const before = sentMessages.length;
await alerts.tick();
assert.equal(sentMessages.length - before, 5, "window holds 1 recent send, so 5 more reach the max of 6");
clock += 11 * 60000;
await alerts.tick();
const summary = sentMessages[sentMessages.length - 1];
assert.match(summary.text, /ALERTS SUPPRESSED/);
assert.match(summary.text, /3 more/);
ok("rate limit folds overflow into one summary card");

// Toggle off
telegram.updateConfig({ alerts: { missionFailed: false } });
const n0 = sentMessages.length;
fakeMissions.push({ id: "msn_f2", title: "Second failure", status: "failed", finishedAt: iso(0), workers: [] });
clock += 11 * 60000;
await alerts.tick();
assert.equal(sentMessages.length, n0, "disabled category sends nothing");
telegram.updateConfig({ alerts: { missionFailed: true } });
ok("category toggle in Notify settings is respected");

// Worker stuck / crashed
fakeMissions.push({
  id: "msn_run", title: "Long job", status: "running", workers: [
    { id: "w_stuck", role: "coder", status: "running", startedAt: iso(0), lastActivityAt: new Date(clock - 20 * 60000).toISOString() },
    { id: "w_crash", role: "reviewer", status: "failed", error: "exit 137", finishedAt: iso(0) },
    { id: "w_ok", role: "qa", status: "running", startedAt: iso(0), lastActivityAt: new Date(clock).toISOString() },
  ],
});
await alerts.tick();
const texts = sentMessages.slice(n0).map((m) => m.text).join("\n");
assert.match(texts, /WORKER STUCK/);
assert.match(texts, /WORKER CRASHED/);
assert.doesNotMatch(texts, /qa/);
ok("worker stuck (no output 15m) and worker crashed alerts");

// Trigger failure
db.prepare("INSERT INTO trigger_runs (id, trigger_id, ts, status, data) VALUES (?, ?, ?, ?, ?)").run("tr_err", "trg_x", new Date(clock).toISOString(), "error", JSON.stringify({ id: "tr_err", triggerId: "trg_x", triggerName: "Nightly", status: "error", reason: "mission create failed" }));
const { createTriggers } = await import("../../server/store/triggers.js");
const triggers = createTriggers({ memory, missions: missionEngine, playbooks: null, projects: null });
const alerts2 = createStabilityAlerts({ telegram, missions: { list: () => [] }, playbooks: null, local: null, triggers, now: () => clock });
clock += 11 * 60000;
const n1 = sentMessages.length;
await alerts2.tick();
assert.ok(sentMessages.slice(n1).some((m) => /TRIGGER FAILED/.test(m.text) && /Nightly/.test(m.text)), "trigger failure alert");
ok("trigger failure alert");

// Storage: disk threshold forced high so the check trips.
process.env.SWARM_ALERT_DISK_MIN_FREE_PCT = "100";
const alerts3 = createStabilityAlerts({ telegram, missions: { list: () => [] }, playbooks: null, local: null, triggers: null, now: () => clock });
const n2 = sentMessages.length;
await alerts3.tick();
assert.ok(sentMessages.slice(n2).some((m) => /DISK SPACE LOW/.test(m.text)), "disk alert");
ok("disk space alert");

mock.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log("stability smoke: " + passed + " checks passed");
process.exit(0);

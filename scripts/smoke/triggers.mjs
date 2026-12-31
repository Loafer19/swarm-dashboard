#!/usr/bin/env node
// Triggers v1 smoke: cron parser + TZ, no double-fire across restart, HMAC webhooks
// (X-Swarm-Signature + X-Hub-Signature-256), webhook filters, rate limit, body cap,
// event chains + loop guard (cycle & max depth), concurrency skip/queue, global pause,
// sync_events journaling, and Telegram command parsing.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateCron, nextCronTimes, matchesCron, parseCron } from "../../server/store/cron.js";
import { createTriggers, renderTemplate, verifyWebhookSignature, matchWebhookFilter } from "../../server/store/triggers.js";
import { openDatabase } from "../../server/store/db.js";
import { parseMissionCommand, parsePipelineCommand, createProjectsPanel } from "../../server/adapters/telegram-panel.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// 1. Cron parser & Europe/Kiev TZ
{
  const v = validateCron("0 9 * * 1-5", "Europe/Kiev");
  assert.equal(v.ok, true);
  assert.equal(v.nextRuns.length, 5);
  assert.ok(v.human.includes("09:00") && v.human.includes("weekdays"));

  // Check exact UTC offset in winter (UTC+2) and summer (UTC+3) for Europe/Kiev
  const winterStart = new Date("2026-01-05T06:00:00.000Z"); // Monday 08:00 Kyiv
  const winterNext = nextCronTimes("0 9 * * 1-5", "Europe/Kiev", 1, winterStart);
  assert.equal(winterNext[0].iso, "2026-01-05T07:00:00.000Z", "winter 09:00 Kyiv = 07:00Z");

  const summerStart = new Date("2026-07-06T05:00:00.000Z"); // Monday 08:00 Kyiv (UTC+3)
  const summerNext = nextCronTimes("0 9 * * 1-5", "Europe/Kiev", 1, summerStart);
  assert.equal(summerNext[0].iso, "2026-07-06T06:00:00.000Z", "summer 09:00 Kyiv = 06:00Z");

  assert.equal(matchesCron(parseCron("*/15 * * * *"), new Date("2026-01-05T07:30:00.000Z"), "Europe/Kiev"), true);
  assert.equal(matchesCron(parseCron("*/15 * * * *"), new Date("2026-01-05T07:31:00.000Z"), "Europe/Kiev"), false);
  assert.equal(validateCron("99 * * * *", "Europe/Kiev").ok, false);
  assert.equal(validateCron("0 9 * * *", "Mars/Olympus").ok, false);
}

// 2. Template rendering & HMAC & filter unit checks
{
  const out = renderTemplate("PR {{payload.pull_request.number}} by {{payload.sender.login}} on {{date}}", {
    date: "2026-12-30",
    payload: { pull_request: { number: 42 }, sender: { login: "Loafer19" } },
  });
  assert.equal(out, "PR 42 by Loafer19 on 2026-12-30");

  const secret = "test-secret-0123456789abcdef";
  const body = Buffer.from(JSON.stringify({ action: "opened", label: { name: "bug" } }));
  const sig = "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
  assert.equal(verifyWebhookSignature(secret, body, { "x-swarm-signature": sig }), true);
  assert.equal(verifyWebhookSignature(secret, body, { "x-hub-signature-256": sig }), true);
  assert.equal(verifyWebhookSignature(secret, body, { "x-swarm-signature": "sha256=" + "0".repeat(64) }), false);
  assert.equal(verifyWebhookSignature(secret, body, {}), false);

  const filter = { headerEvent: "pull_request", pathEquals: [{ path: "action", value: "opened" }], containsLabel: "bug" };
  assert.equal(matchWebhookFilter(filter, { action: "opened", label: { name: "bug" } }, { "x-github-event": "pull_request" }).matched, true);
  assert.equal(matchWebhookFilter(filter, { action: "closed", label: { name: "bug" } }, { "x-github-event": "pull_request" }).matched, false);
  assert.equal(matchWebhookFilter(filter, { action: "opened", label: { name: "docs" } }, { "x-github-event": "pull_request" }).matched, false);
  assert.equal(matchWebhookFilter(filter, { action: "opened", label: { name: "bug" } }, { "x-github-event": "push" }).matched, false);
}

// 3. Telegram command parsing
{
  const projects = [
    { id: "proj-swarm", name: "Swarm Dashboard", defaultTopologyId: "topo-1", isDefault: true },
    { id: "proj-platform", name: "Cargofy Platform", defaultTopologyId: "topo-2" },
  ];
  const m1 = parseMissionCommand("audit security headers", projects);
  assert.equal(m1.projectId, "proj-swarm");
  assert.equal(m1.topologyId, "topo-1");
  assert.equal(m1.goal, "audit security headers");

  const m2 = parseMissionCommand("@platform fix container tracking", projects);
  assert.equal(m2.projectId, "proj-platform");
  assert.equal(m2.goal, "fix container tracking");

  const m3 = parseMissionCommand("@nonexistent do stuff", projects);
  assert.ok(m3.error && m3.error.includes("Unknown project"));

  const playbooks = [
    { id: "pb_feature", name: "Feature Ship" },
    { id: "pb_hotfix", name: "Hotfix" },
  ];
  const p1 = parsePipelineCommand("Hotfix patch login timeout", playbooks);
  assert.equal(p1.playbook.id, "pb_hotfix");
  assert.equal(p1.task, "patch login timeout");

  const p2 = parsePipelineCommand('"Feature Ship" add triggers page', playbooks);
  assert.equal(p2.playbook.id, "pb_feature");
  assert.equal(p2.task, "add triggers page");

  const p3 = parsePipelineCommand("Feature Ship add triggers page", playbooks);
  assert.equal(p3.playbook.id, "pb_feature");
  assert.equal(p3.task, "add triggers page");
}

// 4. In-process engine tests: no double-fire across restart, event chain + loop guard, concurrency skip/queue, Telegram /triggers panel
{
  const tmpUnit = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-triggers-unit-"));
  process.env.SWARM_DATA_DIR = tmpUnit;
  openDatabase();

  const createdMissions = [];
  const startedPipelines = [];
  const fakeMissions = {
    list: () => createdMissions,
    create: (payload) => {
      const m = { id: "msn_fake_" + (createdMissions.length + 1), title: payload.title || payload.goal, status: "running", ...payload };
      createdMissions.push(m);
      return m;
    },
  };
  const fakePlaybooks = {
    list: () => ({ playbooks: [{ id: "pb_1", name: "Deploy Check" }] }),
    get: (id) => { if (id === "pb_1") return { id: "pb_1", name: "Deploy Check" }; throw new Error("not found"); },
    listRuns: () => ({ runs: startedPipelines }),
    start: (id, body) => {
      const r = { id: "pbr_fake_" + (startedPipelines.length + 1), playbookId: id, playbookName: "Deploy Check", status: "running", ...body };
      startedPipelines.push(r);
      return r;
    },
  };

  const eng1 = createTriggers({ missions: fakeMissions, playbooks: fakePlaybooks });
  const cronTrg = eng1.create({
    name: "Every minute",
    kind: "cron",
    cron: { expr: "* * * * *", tz: "Europe/Kiev" },
    concurrency: "allow",
    target: { type: "mission", missionTemplate: { title: "Cron run", goal: "Check health on {{date}}" } },
  });

  const slot = new Date("2026-12-30T10:05:12.000Z");
  const f1 = eng1.tickCron(slot);
  assert.equal(f1.length, 1);
  assert.equal(f1[0].status, "fired");
  // Same minute tick must NOT double-fire
  assert.equal(eng1.tickCron(new Date("2026-12-30T10:05:45.000Z")).length, 0);

  // Simulate process restart with a fresh engine instance reading the same SQLite DB
  const eng2 = createTriggers({ missions: fakeMissions, playbooks: fakePlaybooks });
  assert.equal(eng2.tickCron(new Date("2026-12-30T10:05:50.000Z")).length, 0, "no double fire after restart in same slot");
  // Next minute DOES fire
  const f2 = eng2.tickCron(new Date("2026-12-30T10:06:05.000Z"));
  assert.equal(f2.length, 1);
  assert.equal(f2[0].status, "fired");

  // Concurrency skip
  const skipTrg = eng2.create({
    name: "Skip concurrent",
    kind: "webhook",
    concurrency: "skip",
    target: { type: "mission", missionTemplate: { goal: "Handle {{payload.id}}" } },
  });
  const body1 = Buffer.from(JSON.stringify({ id: "a1" }));
  const sig1 = "sha256=" + crypto.createHmac("sha256", skipTrg.webhook.secret).update(body1).digest("hex");
  const wh1 = eng2.handleWebhook(skipTrg.id, { rawBody: body1, headers: { "x-swarm-signature": sig1 } });
  assert.equal(wh1.status, "fired");
  const wh2 = eng2.handleWebhook(skipTrg.id, { rawBody: body1, headers: { "x-swarm-signature": sig1 } });
  assert.equal(wh2.status, "skipped");
  assert.equal(wh2.reason, "concurrency_skip");

  // Event chain + loop guard (cycle & max depth)
  const evTrg = eng2.create({
    name: "Chain on mission done",
    kind: "event",
    concurrency: "allow",
    event: { eventTypes: ["mission.completed"], maxChainDepth: 2 },
    target: {
      type: "playbook",
      playbookId: "pb_1",
      taskText: "Verify {{event.mission.id}} report {{event.mission.reportUrl}} result {{event.mission.result}}",
    },
  });
  const ev1 = eng2.onInternalEvent("mission.completed", {
    mission: { id: "msn_src_1", title: "Audit", status: "done", result: "All green", triggerChainDepth: 0, triggerChainIds: [] },
  });
  assert.equal(ev1.length, 1);
  assert.equal(ev1[0].status, "fired");
  assert.ok(startedPipelines[0].task.includes("msn_src_1"));
  assert.ok(startedPipelines[0].task.includes("/api/artifacts/rep_msn_src_1/download"));
  assert.ok(startedPipelines[0].task.includes("All green"));

  // Cycle detection: if evTrg.id is already in triggerChainIds, must be blocked
  const evCycle = eng2.onInternalEvent("mission.completed", {
    mission: { id: "msn_src_2", status: "done", triggerChainDepth: 1, triggerChainIds: [evTrg.id] },
  });
  assert.equal(evCycle[0].status, "skipped");
  assert.equal(evCycle[0].reason, "loop_guard:cycle");

  // Max depth detection: depth >= 2 must be blocked
  const evDepth = eng2.onInternalEvent("mission.completed", {
    mission: { id: "msn_src_3", status: "done", triggerChainDepth: 2, triggerChainIds: ["trg_other_1", "trg_other_2"] },
  });
  assert.equal(evDepth[0].status, "skipped");
  assert.equal(evDepth[0].reason, "loop_guard:max_depth");

  // Telegram panel /triggers, /mission, /pipeline
  const panel = createProjectsPanel({
    projects: { list: () => [{ id: "proj-1", name: "Swarm", isDefault: true }] },
    missions: { ...fakeMissions, get: (id) => createdMissions.find((x) => x.id === id) },
    playbooks: fakePlaybooks,
    triggers: eng2,
    btn: (text, callback_data) => ({ text, callback_data }),
    urlBtn: (text, url) => ({ text, url }),
    openBtn: (q, text) => ({ text, url: "http://local/" + q }),
  });
  const trgPanel = await panel.handleCommand("triggers", "", 123);
  assert.ok(trgPanel.text.includes("Triggers"));
  assert.ok(trgPanel.rows.length >= 2);
  const mCmd = await panel.handleCommand("mission", "run nightly check", 123);
  assert.ok(mCmd.text.includes("run nightly check"));
  const pCmd = await panel.handleCommand("pipeline", '"Deploy Check" verify prod', 123);
  assert.ok(pCmd.text.includes("Pipeline started"));

  fs.rmSync(tmpUnit, { recursive: true, force: true });
}

// 5. Full HTTP server E2E: CRUD, webhook HMAC/401/413/429, global pause, sync_events

// 4b. Overlap skip/queue sees triggerId on presented missions, stop drains the queue,
// queued deliveries survive a restart, list-valued webhook filters, reviewOnly flag.
{
  const { createMissions } = await import("../../server/store/missions.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-triggers-overlap-"));
  process.env.SWARM_DATA_DIR = tmp;
  openDatabase();
  const missions = createMissions({ memory: { state: { agents: [], runs: [] }, sendAll() {} } });
  const eng = createTriggers({ missions, playbooks: null });
  missions.setTriggers(eng);
  const mk = (name, concurrency) => eng.create({
    name, kind: "webhook", concurrency,
    webhook: { filter: { pathEquals: [{ path: "action", value: "opened, ready_for_review, reopened" }] } },
    target: { type: "mission", missionTemplate: { goal: "Review PR {{payload.number}}", reviewOnly: true } },
  });
  const hook = (t, payload) => {
    const body = Buffer.from(JSON.stringify(payload));
    const sig = "sha256=" + crypto.createHmac("sha256", t.webhook.secret).update(body).digest("hex");
    return eng.handleWebhook(t.id, { rawBody: body, headers: { "x-swarm-signature": sig } });
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const q = mk("Queue overlap", "queue");
  assert.deepEqual(q.webhook.filter.pathEquals[0].value, "opened, ready_for_review, reopened");
  assert.equal(q.target.missionTemplate.reviewOnly, true);
  const a = hook(q, { action: "opened", number: 1 });
  assert.equal(a.status, "fired");
  const presented = missions.list().find((m) => m.id === a.run.missionId);
  assert.equal(presented.triggerId, q.id, "presented mission exposes triggerId");
  assert.equal(presented.reviewOnly, true, "presented mission exposes reviewOnly");
  assert.equal(missions.get(a.run.missionId).reviewOnly, true);
  const b = hook(q, { action: "ready_for_review", number: 2 });
  assert.equal(b.status, "queued", "second delivery is queued while the first mission runs");
  const c = hook(q, { action: "reopened", number: 3 });
  assert.equal(c.status, "queued");
  assert.equal(hook(q, { action: "closed", number: 4 }).status, "ignored");
  assert.equal(eng.get(q.id).queueLength, 2);

  // Restart: a fresh engine reads the persisted queue.
  const eng2 = createTriggers({ missions, playbooks: null });
  missions.setTriggers(eng2);
  assert.equal(eng2.get(q.id).queueLength, 2, "queue survives restart");

  // Stopping the active mission drains the queue (one item per finished mission).
  missions.stop(a.run.missionId, "smoke");
  await sleep(200);
  let runs = eng2.listRuns(q.id, 20);
  const firedAfterStop = runs.filter((r) => r.status === "fired");
  assert.equal(firedAfterStop.length, 2, "stop drained exactly one queued delivery");
  assert.equal(eng2.get(q.id).queueLength, 1);
  const second = firedAfterStop.find((r) => r.missionId !== a.run.missionId);
  const m2 = missions.get(second.missionId);
  assert.ok(m2.goal.includes("2"), "FIFO: PR 2 starts before PR 3");
  missions.stop(second.missionId, "smoke");
  await sleep(200);
  runs = eng2.listRuns(q.id, 20);
  assert.equal(runs.filter((r) => r.status === "fired").length, 3, "second stop drained PR 3");
  assert.equal(eng2.get(q.id).queueLength, 0);
  const goals = missions.list().filter((m) => m.triggerId === q.id).map((m) => m.goal).sort();
  assert.deepEqual(goals, ["Review PR 1", "Review PR 2", "Review PR 3"], "no lost or doubled deliveries");

  // Skip mode
  const s = mk("Skip overlap", "skip");
  const s1 = hook(s, { action: "opened", number: 10 });
  assert.equal(s1.status, "fired");
  const s2 = hook(s, { action: "opened", number: 11 });
  assert.equal(s2.status, "skipped");
  assert.equal(s2.reason, "concurrency_skip");

  // reviewOnly flag: stored on the trigger template and copied to the mission it creates.
  const ro = eng2.create({
    name: "Review only", kind: "webhook", concurrency: "allow",
    target: { type: "mission", missionTemplate: { goal: "Review PR {{payload.number}}", reviewOnly: true } },
  });
  assert.equal(ro.target.missionTemplate.reviewOnly, true);
  const roRun = hook(ro, { action: "opened", number: 20 });
  assert.equal(missions.get(roRun.run.missionId).reviewOnly, true, "trigger reviewOnly reaches the mission");
  const plain = eng2.create({ name: "Plain", kind: "webhook", target: { type: "mission", missionTemplate: { goal: "Do {{payload.number}}" } } });
  assert.equal(plain.target.missionTemplate.reviewOnly, false);
  const plainRun = hook(plain, { action: "opened", number: 21 });
  assert.equal(missions.get(plainRun.run.missionId).reviewOnly, false);
  const kept = eng2.update(ro.id, { name: "Review only renamed" });
  assert.equal(kept.target.missionTemplate.reviewOnly, true, "update without the flag keeps reviewOnly");

  // Array form of a list value round-trips and matches.
  const arr = eng.create({
    name: "Array filter", kind: "webhook", concurrency: "allow",
    webhook: { filter: { pathEquals: [{ path: "action", values: ["opened", "reopened"] }] } },
    target: { type: "mission", missionTemplate: { goal: "Review {{payload.number}}" } },
  });
  assert.deepEqual(arr.webhook.filter.pathEquals[0].value, ["opened", "reopened"]);
  assert.equal(hook(arr, { action: "reopened", number: 1 }).status, "fired");
  assert.equal(hook(arr, { action: "closed", number: 1 }).status, "ignored");
  assert.equal(matchWebhookFilter({ pathEquals: [{ path: "draft", value: "false" }] }, { draft: false }).matched, true);
  console.log("triggers overlap/queue/filter smoke: ok");
}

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
    env: {
      ...process.env,
      SWARM_DATA_DIR: dir,
      DASHBOARD_PASSWORD: "smoke-pass",
      PORT: String(port),
      HOST: "127.0.0.1",
      NODE_ENV: "test",
      SWARM_ADAPTER: "demo",
      SWARM_WEBHOOK_MAX_BYTES: "4096",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) throw new Error("server exited " + child.exitCode + ": " + log);
    try { if ((await fetch("http://127.0.0.1:" + port + "/api/health")).ok) return { child, port }; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill("SIGKILL");
  throw new Error("server did not become healthy: " + log);
}

const tmpHttp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-triggers-http-"));
let srv;
try {
  srv = await startServer(tmpHttp);
  const baseUrl = "http://127.0.0.1:" + srv.port;
  const login = await fetch(baseUrl + "/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "smoke-pass" }),
  });
  assert.equal(login.status, 200);
  const cookie = String(login.headers.get("set-cookie") || "").split(";")[0];
  const req = async (method, p, body) => {
    const r = await fetch(baseUrl + p, {
      method,
      headers: { cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: await r.json() };
  };

  assert.equal((await fetch(baseUrl + "/api/triggers")).status, 401, "triggers API requires auth");
  const head0 = (await req("GET", "/api/events")).body.seq;

  // Create webhook trigger with rate limit 2/min and filter
  const created = await req("POST", "/api/triggers", {
    name: "GitHub PR hook",
    kind: "webhook",
    concurrency: "allow",
    webhook: {
      rateLimitPerMin: 2,
      filter: { headerEvent: "pull_request", pathEquals: [{ path: "action", value: "opened" }] },
    },
    target: {
      type: "mission",
      missionTemplate: { title: "Review PR #{{payload.number}}", goal: "Review PR {{payload.number}}" },
    },
  });
  assert.equal(created.status, 201);
  const trg = created.body.trigger;
  assert.ok(trg.id.startsWith("trg_"));
  assert.ok(trg.webhook.secret.length >= 32);

  // Invalid signature -> 401
  const badHook = await fetch(baseUrl + "/api/hooks/" + trg.id, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + "a".repeat(64) },
    body: JSON.stringify({ action: "opened", number: 7 }),
  });
  assert.equal(badHook.status, 401);

  // Oversized body -> 413
  const bigBody = JSON.stringify({ pad: "x".repeat(5000) });
  const bigHook = await fetch(baseUrl + "/api/hooks/" + trg.id, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: bigBody,
  });
  assert.equal(bigHook.status, 413);

  // Valid GitHub signature, filter mismatch -> 200 ignored
  const payloadSkip = JSON.stringify({ action: "closed", number: 7 });
  const sigSkip = "sha256=" + crypto.createHmac("sha256", trg.webhook.secret).update(payloadSkip).digest("hex");
  const rSkip = await fetch(baseUrl + "/api/hooks/" + trg.id, {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-hub-signature-256": sigSkip },
    body: payloadSkip,
  });
  assert.equal(rSkip.status, 200);
  assert.equal((await rSkip.json()).status, "ignored");

  // Valid signature, matching filter -> 201 fired
  const payloadOk = JSON.stringify({ action: "opened", number: 77 });
  const sigOk = "sha256=" + crypto.createHmac("sha256", trg.webhook.secret).update(payloadOk).digest("hex");
  const rOk = await fetch(baseUrl + "/api/hooks/" + trg.id, {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-hub-signature-256": sigOk },
    body: payloadOk,
  });
  assert.equal(rOk.status, 201);
  const okJson = await rOk.json();
  assert.equal(okJson.status, "fired");
  assert.ok(okJson.run.missionId);

  // 3rd call in same minute exceeds rateLimitPerMin=2 -> 429
  const r429 = await fetch(baseUrl + "/api/hooks/" + trg.id, {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-hub-signature-256": sigOk },
    body: payloadOk,
  });
  assert.equal(r429.status, 429);

  // Check runs history & sync_events
  const runsRes = await req("GET", "/api/triggers/" + trg.id + "/runs");
  assert.equal(runsRes.status, 200);
  assert.ok(runsRes.body.runs.length >= 1);

  const syncRes = await req("GET", "/api/events?since=" + head0);
  assert.equal(syncRes.status, 200);
  assert.ok(syncRes.body.events.some((e) => e.entity === "trigger"), "trigger change journaled to sync_events");

  // Global pause kill switch
  const pauseRes = await req("PUT", "/api/triggers/settings", { paused: true });
  assert.equal(pauseRes.status, 200);
  assert.equal(pauseRes.body.paused, true);

  // Removed /healthz answers a plain 404 instead of the SPA with 200.
  for (const p of ["/healthz", "/healthz/"]) {
    const hz = await fetch(baseUrl + p);
    assert.equal(hz.status, 404, p + " is 404");
    assert.ok(!(hz.headers.get("content-type") || "").includes("text/html"), p + " is not HTML");
  }
  assert.equal((await fetch(baseUrl + "/api/health")).status, 200);

  // Trigger mission project resolution + supervisor dispatch failure ends the mission.
  {
    const { createMissions } = await import("../../server/store/missions.js");
    const { initRegistry } = await import("../../server/adapters/registry.js");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-triggers-project-"));
    process.env.SWARM_DATA_DIR = tmp;
    process.env.SWARM_ADAPTER = "local";
    openDatabase();
    const projectList = [
      { id: "proj-swarm-dashboard", name: "Swarm Dashboard", repos: [{ slug: "Loafer19/swarm-dashboard", path: "/data/repos/swarm-dashboard" }] },
      { id: "proj-vivi", name: "vivi", repos: [{ slug: "Loafer19/vivi", path: "/data/repos/vivi" }] },
    ];
    const projects = {
      list: () => projectList,
      get: (id) => { const p = projectList.find((x) => x.id === id); if (!p) { const e = new Error("project not found"); e.status = 404; throw e; } return p; },
      inferProjectIdsForMission: () => [],
    };
    const agents = [{ id: "sup", name: "Architect", role: "architect" }];
    const memory = { state: { agents, runs: [] }, sendAll() {} };
    const missions = createMissions({ memory, refresh: () => {}, projects });
    const eng = createTriggers({ missions, playbooks: null, projects });
    missions.setTriggers(eng);
    const mk = (name, projectId) => eng.create({
      name, kind: "webhook", concurrency: "allow",
      webhook: { filter: { headerEvent: "pull_request" } },
      target: { type: "mission", missionTemplate: { title: "PR review #{{payload.number}}", goal: "Review PR {{payload.number}}", projectId, reviewOnly: true } },
    });
    const hook = (t, repo, number) => {
      const body = Buffer.from(JSON.stringify({ action: "opened", number, repository: { full_name: repo }, pull_request: { number, draft: false } }));
      const sig = "sha256=" + crypto.createHmac("sha256", t.webhook.secret).update(body).digest("hex");
      return eng.handleWebhook(t.id, { rawBody: body, headers: { "x-swarm-signature": sig, "x-github-event": "pull_request" } });
    };

    const kept = mk("Configured project", "proj-swarm-dashboard");
    const updated = eng.update(kept.id, { name: "Configured project renamed" });
    assert.equal(updated.target.missionTemplate.projectId, "proj-swarm-dashboard", "partial update keeps the template project");
    const r1 = hook(kept, "Loafer19/swarm-dashboard", 69);
    assert.equal(r1.status, "fired");
    assert.deepEqual(missions.get(r1.run.missionId).projectIds, ["proj-swarm-dashboard"], "configured trigger project is passed to the mission");

    const lost = mk("Lost project", "");
    const r2 = hook(lost, "Loafer19/swarm-dashboard", 70);
    assert.equal(r2.status, "fired");
    assert.deepEqual(missions.get(r2.run.missionId).projectIds, ["proj-swarm-dashboard"], "missing template project resolves by webhook repository");
    const r3 = hook(lost, "Loafer19/vivi", 157);
    assert.deepEqual(missions.get(r3.run.missionId).projectIds, ["proj-vivi"], "repository match picks the matching project, not another one");

    const gone = mk("Deleted project", "proj-deleted");
    const r4 = hook(gone, "Loafer19/swarm-dashboard", 71);
    assert.deepEqual(missions.get(r4.run.missionId).projectIds, ["proj-swarm-dashboard"], "deleted template project falls back to the repository match");
    for (const r of [r1, r2, r3, r4]) missions.stop(r.run.missionId, "smoke");

    // Supervisor dispatch failure: mission ends as failed with the error visible.
    const registry = initRegistry({ memory, demoStore: {} });
    const calls = [];
    const stub = {
      id: "local",
      peekRuns: () => [],
      getRunLog: async () => [],
      getComments: () => [],
      stopRun: async () => {},
      closeIssue: async () => {},
      async createTask(payload) {
        calls.push(payload);
        const e = new Error("bad projectId");
        e.status = 400;
        throw e;
      },
    };
    registry.local = stub;
    registry.demo = stub;
    registry.paperclip = stub;
    const failing = missions.create({
      title: "PR review #69", goal: "Review PR 69", adapterMode: "local", supervisorAgentId: "sup",
      projectIds: ["proj-swarm-dashboard"], triggerId: kept.id, reviewOnly: true, requireIntegrationGate: false,
    });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let view = missions.get(failing.id);
    for (let i = 0; i < 100 && view.status === "running"; i++) {
      await missions.tick();
      await sleep(20);
      view = missions.get(failing.id);
    }
    assert.ok(calls.length >= 1, "supervisor dispatch was attempted");
    assert.equal(calls[0].projectId, "proj-swarm-dashboard");
    assert.equal(view.status, "failed", "dispatch failure ends the mission as failed");
    assert.match(String(view.error || ""), /Supervisor dispatch failed: bad projectId/);
    assert.ok(view.finishedAt, "failed mission has finishedAt");
    assert.ok((view.decisions || []).some((d) => d.action === "error" && /bad projectId/.test(d.summary)), "decision records the dispatch error");
    // Unmatched or ambiguous repositories do not pick an arbitrary project.
    const r5 = hook(lost, "Loafer19/unknown", 72);
    assert.deepEqual(missions.get(r5.run.missionId).projectIds, []);
    missions.stop(r5.run.missionId, "smoke");
    projectList.push({ id: "proj-duplicate", name: "Duplicate", repos: [{ slug: "Loafer19/swarm-dashboard" }] });
    const r6 = hook(gone, "Loafer19/swarm-dashboard", 73);
    assert.deepEqual(missions.get(r6.run.missionId).projectIds, ["proj-deleted"]);
    missions.stop(r6.run.missionId, "smoke");
    projectList.pop();

    // A later dispatch failure must not cancel workers that are still running.
    agents.push({ id: "rev", name: "Reviewer", role: "reviewer" });
    const liveRuns = [];
    let failSupervisor = false;
    let seq = 0;
    stub.peekRuns = () => liveRuns;
    stub.createTask = async (payload) => {
      const supervisor = String(payload.title).startsWith("[Supervisor");
      if (supervisor && failSupervisor) throw new Error("temporary adapter error");
      const n = ++seq;
      const run = { id: "live_run_" + n, issueId: "live_iss_" + n, missionId: payload.missionId, status: "running", result: "", startedAt: new Date().toISOString(), supervisor };
      liveRuns.push(run);
      return { id: run.issueId, issueId: run.issueId, runId: run.id };
    };
    const stopped = [];
    stub.stopRun = async (id) => { stopped.push(id); };
    const active = missions.create({
      title: "Active worker", goal: "Investigate the repository", adapterMode: "local", supervisorAgentId: "sup",
      projectIds: ["proj-swarm-dashboard"], requireIntegrationGate: false,
    });
    const waitFor = async (fn, label) => {
      for (let i = 0; i < 100; i++) {
        await missions.tick();
        if (fn()) return;
        await sleep(20);
      }
      const v = missions.get(active.id);
      throw new Error("timeout: " + label + " " + JSON.stringify({ status: v.status, error: v.error, decisions: v.decisions, workers: v.workers }));
    };
    await waitFor(() => liveRuns.some((r) => r.supervisor), "initial supervisor");
    Object.assign(liveRuns[0], { status: "succeeded", result: JSON.stringify({ summary: "Start worker", actions: [{ type: "spawn_worker", role: "reviewer", agentId: "rev", title: "Investigate", prompt: "Investigate" }] }) });
    await waitFor(() => liveRuns.some((r) => !r.supervisor) && missions.get(active.id).workers[0]?.runId, "worker spawn");

    failSupervisor = true;
    missions.nudge(active.id, "Check progress");
    await waitFor(() => missions.get(active.id).decisions.some((d) => /Supervisor dispatch failed/.test(d.summary)), "later dispatch failure");
    const during = missions.get(active.id);
    assert.equal(during.status, "running", "mission keeps running while a worker is active");
    assert.equal(during.workers[0].status, "running", "dispatch failure does not cancel an active worker");
    assert.deepEqual(stopped, [], "active worker run is not stopped");

    const workerRun = liveRuns.find((r) => !r.supervisor);
    Object.assign(workerRun, { status: "succeeded", result: "Investigation finished" });
    await waitFor(() => missions.get(active.id).status !== "running", "failure after worker completion");
    const after = missions.get(active.id);
    assert.equal(after.status, "failed", "dispatch failure after workers finish fails the mission");
    assert.match(String(after.error || ""), /Supervisor dispatch failed: temporary adapter error/);

    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log("triggers smoke: ok");
} finally {
  if (srv?.child && srv.child.exitCode == null) srv.child.kill("SIGTERM");
  fs.rmSync(tmpHttp, { recursive: true, force: true });
}

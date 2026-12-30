#!/usr/bin/env node
// Report-only audits publish the full worker report without attaching mentioned PRs.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
if (process.argv[2] !== "child") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-audit-report-"));
  try {
    const env = {
      ...process.env,
      SWARM_DATA_DIR: path.join(tmp, "data"),
      SWARM_ADAPTER: "local",
      SWARM_FORCE_DEMO: "0",
      TELEGRAM_BOT_TOKEN: "",
      SUPERVISOR_API_KEY: "",
      XAI_API_KEY: "",
      PATH: tmp + path.delimiter + process.env.PATH,
    };
    delete env.DATABASE_URL;
    // Never reach GitHub from this test.
    fs.writeFileSync(path.join(tmp, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const r = spawnSync(process.execPath, [self, "child"], { env, encoding: "utf8", timeout: 30000 });
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    process.exitCode = r.status ?? 1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
} else {
  await run();
}

async function run() {
  const { openDatabase } = await import("../../server/store/db.js");
  const db = openDatabase();
  const { createMissions } = await import("../../server/store/missions.js");
  const { createTriggers } = await import("../../server/store/triggers.js");
  const { createPrReviewComments, renderComment } = await import("../../server/store/pr-review-comments.js");
  const { extractReview } = await import("../../server/store/review-report.js");
  const { initRegistry } = await import("../../server/adapters/registry.js");

  const memory = { state: { agents: [], runs: [] }, sendAll() {} };
  const agents = [
    { id: "sup", name: "Architect", role: "architect" },
    { id: "rev", name: "Reviewer", role: "reviewer" },
    { id: "code", name: "Coder", role: "coder" },
  ];
  Object.defineProperty(memory.state, "agents", { value: agents, writable: true, configurable: true });

  let seq = 0;
  const runs = [];
  const prompts = [];
  const adapter = {
    id: "local",
    peekRuns: () => runs,
    getRunLog: async (id) => (runs.find((r) => r.id === id)?.logs || []),
    getComments: () => [],
    stopRun: async () => {},
    closeIssue: async () => {},
    async createTask(p) {
      const n = ++seq;
      const run = { id: "run_" + n, issueId: "iss_" + n, missionId: p.missionId, status: "running", result: "", startedAt: new Date().toISOString() };
      run.supervisor = String(p.title).startsWith("[Supervisor");
      runs.push(run);
      prompts.push(p);
      return { id: run.issueId, issueId: run.issueId, runId: run.id };
    },
  };
  const registry = initRegistry({ memory, demoStore: {} });
  registry.local = adapter;

  let escalations = 0;
  memory.telegram = {
    onMissionEscalation: async () => { escalations++; },
    onMissionFinish: async () => {},
  };
  const project = { id: "proj", name: "Project", repos: [{ slug: "owner/repo" }] };
  const projects = { get: () => project, list: () => [project], inferProjectIdsForMission: () => [] };
  const missions = createMissions({ memory, refresh: () => {}, projects });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const sent = [];
  memory.telegram.onMissionFinish = async (m) => { sent.push(m); };
  let checks = 0;
  const check = (name, fn) => { fn(); checks++; console.log("  ok " + name); };
  async function until(fn, label) {
    for (let i = 0; i < 150; i++) {
      await missions.tick();
      if (fn()) return;
      await sleep(20);
    }
    throw new Error("timeout: " + label + " " + JSON.stringify(missions.list().map((m) => ({ title: m.title, status: m.status, error: m.error, workers: m.workers.map((w) => ({ status: w.status, error: w.error })) }))));
  }
  const supers = (id) => runs.filter((r) => r.missionId === id && r.supervisor);
  const worker = (id) => runs.find((r) => r.id === missions.get(id).workers.at(-1)?.runId);
  const done = (run, result) => Object.assign(run, { status: "succeeded", result });
  const decide = (id, actions) => done(supers(id).at(-1), JSON.stringify({ summary: "Supervisor decision", actions }));

  const foreign = "https://github.com/expressjs/express/pull/6851";
  const own = "https://github.com/owner/repo/pull/7";
  const other = "https://github.com/owner/repo/pull/2";
  const auditGoal = ["Weekly REPORT ONLY audit of owner/repo (2026-12-30).", "No code changes."].join(String.fromCharCode(10));
  const report = [
    "Weekly audit of owner/repo.", "", "## Confirmed issues", "",
    "### 1. P1 · security", "server/start.js:1 — beginning <tag> & details", "start ".repeat(300), "",
    "### 2. P2 · ux", "web/middle.jsx:20 — MIDDLE SECTION about " + foreign, "middle ".repeat(300), "",
    "### 3. P2 · performance", "server/end.js:30 — end", "",
    "## Counts", "", "Confirmed: **3** (1 P1, 2 P2).",
  ].join(String.fromCharCode(10));
  const log = (text) => [{ payload: { type: "assistant", message: { content: [{ type: "text", text }] } } }];

  async function start(goal, role = "reviewer", extra = {}) {
    const created = missions.create({
      title: "Test mission", goal, adapterMode: "local", supervisorAgentId: "sup",
      triggerId: "trg_test", projectIds: ["proj"], autonomyPolicy: "guardrailed",
      requireIntegrationGate: false, ...extra,
    });
    const id = created.id || created.mission?.id;
    assert.ok(id, JSON.stringify(created));
    await until(() => supers(id).length, "initial supervisor");
    decide(id, [{ type: "spawn_worker", role, agentId: role === "coder" ? "code" : "rev", title: "Work", prompt: "Do the work" }]);
    await until(() => worker(id), "worker spawn");
    return id;
  }

  const id = await start(auditGoal);
  worker(id).stdoutTail = "Read dependency change " + foreign;
  worker(id).prUrl = foreign;
  await missions.tick();
  check("running audit does not attach a PR found in its logs", () => {
    assert.equal(missions.get(id).prUrl, null);
    assert.equal(missions.get(id).workers[0].prUrl, null);
  });
  worker(id).logs = log("truncated fragment of the report ...");
  done(worker(id), report);
  await until(() => missions.get(id).status === "done", "audit completion");
  check("audit finishes with the complete worker report", () => {
    const m = missions.get(id);
    assert.equal(m.result, report);
    assert.equal(m.workers[0].output, report);
    assert.equal(m.summary, "Audit report ready. Confirmed: 3 (1 P1, 2 P2).");
    assert.equal(supers(id).length, 1);
    assert.equal(m.prUrl, null);
    assert.equal(sent.at(-1).result, report);
  });
  const { resolveArtifact } = await import("../../server/routes/artifacts.js");
  check("downloadable report artifact contains the full report", () => {
    assert.equal(resolveArtifact(missions, "rep_" + id).text, report);
    assert.equal(missions.list().find((m) => m.id === id).prUrl, null);
  });

  process.env.TELEGRAM_BOT_TOKEN = "123456:FAKE_SMOKE_TOKEN";
  process.env.TELEGRAM_CHAT_ID = "777001";
  process.env.SWARM_PUBLIC_URL = "https://swarm.popelyshyn.art";
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ method: String(url).split("/").pop(), body: init.body ? JSON.parse(init.body) : {} });
    return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length, chat: { id: 777001 } } }), { headers: { "content-type": "application/json" } });
  };
  const { createTelegram } = await import("../../server/adapters/telegram.js");
  const tg = createTelegram({ getState: () => ({ agents: [], runs: [] }), exec: async () => ({ ok: true }), projects, missions });
  await tg.onMissionFinish(missions.get(id));
  await tg.onMissionFinish({ ...missions.get(id), result: "Weekly audit of owner/repo. " + "<>& ".repeat(2000) });
  await tg.onMissionFinish({ ...missions.get(id), result: "Short audit report." });
  check("Telegram shows the beginning of the audit and links to the full report", () => {
    const msgs = calls.filter((c) => c.method === "sendMessage");
    assert.equal(msgs.length, 3);
    assert.ok(msgs[0].body.text.includes("Weekly audit of owner/repo."));
    assert.ok(msgs[0].body.text.includes("&lt;tag&gt; &amp; details"));
    for (const c of msgs.slice(0, 2)) assert.ok(c.body.text.includes("…"));
    assert.ok(msgs[2].body.text.includes("Short audit report."));
    for (const c of msgs) {
      assert.ok(c.body.text.length <= 4096);
      assert.ok(c.body.text.includes("Full report</a>"));
      assert.ok(c.body.text.includes("mission=" + id));
      assert.ok(!c.body.text.includes(foreign));
      const buttons = c.body.reply_markup.inline_keyboard.flat();
      assert.ok(buttons.some((b) => b.text.includes("Full report") && b.url.includes(id)));
    }
  });

  const copilot = await start(auditGoal, "reviewer", { autonomyPolicy: "co_pilot" });
  worker(copilot).logs = log(report);
  done(worker(copilot), "");
  await until(() => supers(copilot).length === 2, "co-pilot supervisor second turn");
  check("co-pilot supervisor receives the full audit report from logs", () => {
    const p = prompts.filter((x) => x.missionId === copilot && String(x.title).startsWith("[Supervisor")).at(-1);
    assert.ok(JSON.stringify(p).includes(JSON.stringify(report).slice(1, -1)));
    assert.equal(missions.get(copilot).status, "running");
  });
  decide(copilot, [{ type: "complete", summary: "done", result: "short supervisor summary" }]);
  await until(() => missions.get(copilot).status === "waiting_human", "co-pilot approval");
  await missions.approve(copilot);
  check("approved co-pilot audit stores the full report", () => {
    assert.equal(missions.get(copilot).status, "done");
    assert.equal(missions.get(copilot).result, report);
  });

  const nudged = await start(auditGoal);
  missions.nudge(nudged, "Also check the mobile layout");
  await until(() => supers(nudged).length === 2, "supervisor for human nudge");
  const quotedReport = report + String.fromCharCode(10) + '{"type":"example","detail":"quoted report line"}';
  done(worker(nudged), quotedReport);
  await until(() => missions.get(nudged).workers[0].status === "succeeded", "nudged audit worker completion");
  await missions.tick();
  check("human nudge keeps the audit under supervisor control", () => {
    const m = missions.get(nudged);
    assert.equal(m.status, "running");
    assert.equal(m.pendingNudges?.length || 0, 0);
  });
  decide(nudged, [{ type: "update_blackboard", decisions: ["Owner asked to check mobile layout"] }]);
  await until(() => (missions.get(nudged).blackboard?.decisions || []).some((d) => JSON.stringify(d).includes("Owner asked to check mobile layout")), "apply supervisor response to nudge");
  await until(() => supers(nudged).length >= 3, "supervisor turn after nudged audit worker");
  decide(nudged, [{ type: "complete", summary: "done", result: "short" }]);
  await until(() => missions.get(nudged).status === "done", "nudged audit completion");
  check("nudged audit keeps every line of the worker report", () => {
    assert.equal(missions.get(nudged).result, quotedReport);
  });

  const { createProjectsPanel } = await import("../../server/adapters/telegram-panel.js");
  const panelMission = { ...missions.get(id), result: "<>& ".repeat(2000), title: "&".repeat(100),
    workers: Array.from({ length: 5 }, (_, i) => ({ id: "w" + i, title: "&".repeat(40), role: "reviewer", status: "succeeded" })),
    supervisorAgentName: "&".repeat(100) };
  let panelData = missions.get(id);
  const panel = createProjectsPanel({
    missions: { get: () => panelData }, projects,
    openBtn: (params, label) => ({ text: label, url: "https://swarm.popelyshyn.art/?view=missions&mission=" + params.mission }),
  });
  check("Telegram panel includes the audit report and a full-report link", () => {
    for (const data of [missions.get(id), panelMission]) {
      panelData = data;
      const card = panel.missionCard(id);
      assert.ok(card.text.length <= 4096);
      assert.ok(card.text.includes("Full report</a>"));
      assert.ok(!card.text.includes(foreign));
    }
    panelData = missions.get(id);
    assert.ok(panel.missionCard(id).text.includes("Weekly audit of owner/repo."));
  });
  const coder = await start("Implement a feature", "coder");
  worker(coder).stdoutTail = "See " + foreign;
  await missions.tick();
  check("coder ignores a PR from another repository", () => assert.equal(missions.get(coder).prUrl, null));
  done(worker(coder), "References " + foreign + " Opened " + own);
  await until(() => missions.get(coder).workers[0].status === "succeeded", "coder completion");
  check("coder still attaches the PR it opened in its own repository", () => {
    assert.equal(missions.get(coder).prUrl, own);
  });

  const reader = await start("Review the project and describe findings");
  done(worker(reader), "Compare with " + other + " and " + foreign);
  await until(() => missions.get(reader).workers[0].status === "succeeded", "reviewer completion");
  await missions.tick();
  check("reviewer does not attach a PR merely mentioned in its report", () => {
    assert.equal(missions.get(reader).prUrl, null);
    assert.equal(missions.get(reader).workers[0].prUrl, null);
  });

  const review = await start("Review only: perform a read-only code review of owner/repo pull request #7, URL: " + own, "reviewer", { reviewOnly: true });
  done(worker(review), ["Approve", "", "## Blockers", "None", "", "Related: " + other, "Reviewed " + own].join(String.fromCharCode(10)));
  await until(() => missions.get(review).status === "done", "PR review completion");
  check("automatic PR review keeps the PR named in its goal", () => {
    assert.equal(missions.get(review).prUrl, own);
    assert.equal(missions.get(review).review.verdict, "Approve");
  });

  const failed = await start(auditGoal);
  Object.assign(worker(failed), { status: "failed", error: "interrupted", result: "" });
  await until(() => supers(failed).length === 2, "supervisor after failed audit worker");
  check("failed audit worker returns control to the supervisor", () => assert.equal(missions.get(failed).status, "running"));

  const ordinary = await start("Investigate performance");
  done(worker(ordinary), "Ordinary result");
  await until(() => supers(ordinary).length === 2, "ordinary supervisor");
  decide(ordinary, [{ type: "complete", summary: "done", result: "Supervisor final result" }]);
  await until(() => missions.get(ordinary).status === "done", "ordinary completion");
  check("ordinary mission keeps the supervisor result", () => assert.equal(missions.get(ordinary).result, "Supervisor final result"));

  console.log("audit-report: " + checks + " checks passed");
  process.exit(0);
}

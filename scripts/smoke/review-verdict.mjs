#!/usr/bin/env node
// Long reviewer output with progress chatter: preserve verdict and blockers, finish automatic
// reviews, update the GitHub comment, and keep the review queue moving.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
if (process.argv[2] !== "child") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-review-verdict-"));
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
  ];
  Object.defineProperty(memory.state, "agents", { value: agents, writable: true, configurable: true });

  let seq = 0;
  const runs = [];
  const prompts = [];
  const adapter = {
    id: "local",
    peekRuns: () => runs,
    getRunLog: async () => [],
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
  const missions = createMissions({ memory, refresh: () => {} });
  const projects = { get: () => ({ id: "proj", repos: [{ slug: "owner/repo" }] }) };
  const triggers = createTriggers({ memory, missions, projects: null, tickMs: 60000 });
  missions.setTriggers(triggers);

  const ghWrites = [];
  const comments = createPrReviewComments({
    db: () => db, missions, projects, retryMs: 1,
    gh: async (args, input) => {
      if (args[1] === "user") return "hub";
      if (args[2] === "GET") return "[]";
      ghWrites.push({ method: args[2], body: JSON.parse(input).body });
      return JSON.stringify({ id: ghWrites.length });
    },
  });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function until(fn, label) {
    for (let i = 0; i < 100; i++) {
      await missions.tick();
      if (fn()) return;
      await sleep(20);
    }
    throw new Error("timeout: " + label + "\n" + JSON.stringify({prompts:prompts.map(p=>p.title),missions:missions.list().map(m=>({status:m.status,mode:m.adapterMode,error:m.error,decisions:m.decisions,workers:m.workers.map(w=>w.status)}))}));
  }
  let checks = 0;
  const check = (name, fn) => { fn(); checks++; console.log("  ok " + name); };

  const chatter = "I'll review PR #53 read-only: pull the diff, files, and commits.\n"
    + "Output a verdict: Approve or Request changes, followed by blockers.\n"
    + "Checking the remaining files. The PR is merged; that was not treated as approval.";
  const report = "Request changes\n\n## Blockers\n\n"
    + "**P1** server/a.js:10 — " + "first blocker details ".repeat(35) + "\n\n"
    + "**P1** server/b.js:20 — second blocker\n\n"
    + "**P1** server/c.js:30 — third blocker\n\n"
    + "## Non-blocking\n\n**P2** web/d.js:4 — optional issue\n\n"
    + "## Checks\n\nRead PR #53 with gh pr view and gh pr diff. " + "Additional checked details. ".repeat(30);
  const long = chatter + report + "\n\n"
    + JSON.stringify({ type: "thinking", subtype: "delta", text: "Approve", session_id: "s" }) + "\n"
    + report;

  check("extracts verdict and all blockers after chatter and duplicates", () => {
    const r = extractReview(long);
    assert.equal(r.verdict, "Request changes");
    assert.equal(r.blockers.length, 3);
    assert.ok(r.report.startsWith("Request changes\n"));
    assert.ok(!r.report.includes("I'll review"));
    assert.ok(!r.report.includes("session_id"));
    assert.equal(r.report.split("Request changes").length - 1, 1);
    assert.equal(extractReview("Checked.\n## Verdict\n**Approve**\n\n## Blockers\nNone").verdict, "Approve");
    assert.deepEqual(extractReview("Approve\n\n## Blockers\nNone").blockers, []);
  });
  check("does not invent a verdict from instructions, quotes or ambiguity", () => {
    for (const s of [
      chatter, "Approve or Request changes", "Verdict: Approve / Request changes",
      "I could not read the PR, so I cannot approve it.",
      "> Approve", "\x60\x60\x60\nApprove\n\x60\x60\x60",
      "Approved the previous version", '{"type":"thinking","text":"Approve"}',
      "Verdict: Approve if CI passes", "",
      "Verdict: Approve the deployment",
      "Verdict: Approve the patch if the tests passed",
    ]) assert.equal(extractReview(s), null, s);
    assert.equal(extractReview("Verdict: Approve with notes").verdict, "Approve");
    const flipped = extractReview("PR #55: Request changes.\n\n## Blockers\n\n**P1** server/a.js:1 — bug\n\nPR #55: Approve.");
    assert.equal(flipped.verdict, "Approve");
    assert.deepEqual(flipped.blockers, []);
    const none = extractReview("PR #55: Request changes.\n\n## Blockers\n\nNone\n\n## Checks\n\n**P1** server/a.js:10 — checked");
    assert.deepEqual(none.blockers, []);
    const split = extractReview("Request changes\n\n## Blockers\n\n**P1** server/a.js:10 — first\n- server/b.js:20 — second");
    assert.equal(split.blockers.length, 2);
    assert.equal(extractReview("PR #55: Approve.\n\n## Request changes\n").verdict, "Approve");
  });

  const makeTrigger = (reviewOnly = true, autonomyPolicy = "guardrailed") => triggers.create({
    name: "review", kind: "webhook", concurrency: "queue",
    webhook: { githubComments: true, rateLimitPerMin: 600 },
    target: { type: "mission", missionTemplate: {
      title: "PR review #{{payload.number}}",
      goal: "Read-only review of pull request #{{payload.number}}",
      reviewOnly, autonomyPolicy,
    } },
  });
  const fire = (t, number = 53) => {
    const payload = { number, repository: { full_name: "owner/repo" }, pull_request: { number } };
    const body = Buffer.from(JSON.stringify(payload));
    const sig = crypto.createHmac("sha256", t.webhook.secret).update(body).digest("hex");
    return triggers.handleWebhook(t.id, { rawBody: body, headers: { "x-swarm-signature": sig } });
  };
  const latest = (id, supervisor) => {
    const m = missions.get(id);
    if (supervisor) return [...runs].reverse().find((r) => r.missionId === id && r.supervisor) || null;
    const runId = m.workers.at(-1)?.runId;
    return runs.find((r) => r.id === runId);
  };
  async function startReviewer(t) {
    const fired = fire(t);
    assert.equal(fired.status, "fired", JSON.stringify(fired));
    const id = fired.run.missionId;
    await until(() => latest(id, true), "initial supervisor");
    const sup = latest(id, true);
    sup.status = "succeeded";
    sup.result = JSON.stringify({ summary: "Spawn reviewer", actions: [{ type: "spawn_worker", role: "reviewer", agentId: "rev", title: "Read-only review", prompt: "Review the PR" }] });
    await until(() => latest(id, false), "reviewer spawn");
    return id;
  }
  function finishWorker(id, output, status = "succeeded", error = null) {
    Object.assign(latest(id, false), { status, result: output, error });
  }
  function supervisorRuns(id) {
    return prompts.filter((p) => p.missionId === id && String(p.title).startsWith("[Supervisor"));
  }

  // Main regression.
  const t = makeTrigger();
  const id = await startReviewer(t);
  const recTrigger = { ...triggers.get(t.id), kind: "webhook", webhook: { githubComments: true }, target: { type: "mission", missionTemplate: { projectId: "proj" } } };
  comments.record(recTrigger, { id: "delivery1", status: "fired", missionId: id },
    { repository: { full_name: "owner/repo" }, pull_request: { number: 53 } }, "delivery1");
  await comments.idle();
  const queued = fire(t, 54);
  assert.equal(queued.status, "queued");
  finishWorker(id, long);
  await until(() => missions.get(id).status !== "running", "automatic review completion");
  await comments.tick();
  check("automatic review completes with the full reviewer report", () => {
    const m = missions.get(id);
    assert.equal(m.status, "done");
    assert.equal(m.review.verdict, "Request changes");
    assert.match(m.summary, /^PR #53: Request changes\./);
    assert.equal(m.result, report.trim());
    assert.equal(m.workers[0].iteration || 1, 1);
    assert.equal(supervisorRuns(id).length, 1, "no additional supervisor cycle");
    assert.equal(escalations, 0);
  });
  check("GitHub comment is edited to the final verdict and blockers", () => {
    // No "review started" comment any more: the final verdict is the first comment write.
    assert.equal(ghWrites.length, 1);
    assert.equal(ghWrites[0].method, "POST");
    assert.match(ghWrites[0].body, /Request changes/);
    for (const loc of ["server/a.js:10", "server/b.js:20", "server/c.js:30"]) assert.ok(ghWrites[0].body.includes(loc), loc);
  });
  await until(() => triggers.listRuns(t.id, 20).some((r) => r.status === "fired" && r.missionId !== id), "next queued review");
  const nextId = triggers.listRuns(t.id, 20).find((r) => r.status === "fired" && r.missionId !== id).missionId;
  await until(() => latest(nextId, true), "queued review supervisor");
  check("completed review releases the queued review", () => assert.equal(triggers.get(t.id).queueLength, 0));
  missions.stop(nextId, "smoke");

  // Other missions still receive the extracted review in the supervisor prompt.
  const normalTrigger = makeTrigger(false);
  const normal = await startReviewer(normalTrigger);
  finishWorker(normal, long);
  await until(() => supervisorRuns(normal).length === 2, "normal supervisor second turn");
  check("supervisor ledger keeps reviewer verdict and blockers", () => {
    const prompt = supervisorRuns(normal)[1].description;
    const ledger = prompt.slice(prompt.indexOf("WORKER LEDGER"), prompt.indexOf("MISSION PR:"));
    assert.match(ledger, /Reviewer verdict: Request changes/);
    for (const loc of ["server/a.js:10", "server/b.js:20", "server/c.js:30"]) assert.ok(ledger.includes(loc), loc);
  });
  Object.assign(latest(normal, true), { status: "succeeded", result: JSON.stringify({ summary: "ask", actions: [{ type: "escalate_to_human", question: "Approve completion?", reason: "Owner decision" }] }) });
  await until(() => missions.get(normal).status === "waiting_human", "normal escalation");
  const normalQueued = fire(normalTrigger, 55);
  check("ordinary mission retains human approval and its queue behavior", () => {
    assert.equal(missions.get(normal).status, "waiting_human");
    assert.equal(normalQueued.status, "queued");
    assert.equal(triggers.get(normalTrigger.id).queueLength, 1);
  });

  const copilot = await startReviewer(makeTrigger(true, "co_pilot"));
  finishWorker(copilot, "Approve\n\n## Blockers\nNone");
  await until(() => supervisorRuns(copilot).length === 2, "co-pilot supervisor");
  check("explicit co-pilot review does not auto-complete", () => assert.equal(missions.get(copilot).status, "running"));

  const approve = await startReviewer(makeTrigger());
  finishWorker(approve, "Reading the diff.\n\n**Verdict:** Approve\n\n## Blockers\nNone");
  await until(() => missions.get(approve).status === "done", "approve");
  check("approval is preserved", () => assert.equal(missions.get(approve).review.verdict, "Approve"));

  const unclear = await startReviewer(makeTrigger());
  finishWorker(unclear, "I could not read the PR.\nOutput a verdict: Approve or Request changes.");
  await until(() => missions.get(unclear).status !== "running", "inconclusive");
  check("missing verdict ends as inconclusive", () => {
    const m = missions.get(unclear);
    assert.equal(m.status, "failed");
    assert.equal(m.review.verdict, null);
    assert.match(m.summary, /Inconclusive/);
    const body = renderComment({ repo: "owner/repo", number: 53, missionId: unclear }, m, m.status);
    assert.match(body, /Inconclusive/);
    assert.doesNotMatch(body, /✅|🔁/);
  });

  const interrupted = await startReviewer(makeTrigger());
  finishWorker(interrupted, "", "failed", "interrupted by server restart");
  await until(() => supervisorRuns(interrupted).length === 2, "retry decision");
  Object.assign(latest(interrupted, true), { status: "succeeded", result: JSON.stringify({ summary: "retry", actions: [{ type: "retry_worker", workerId: missions.get(interrupted).workers[0].id, prompt: "Review again" }] }) });
  await until(() => missions.get(interrupted).workers[0].iteration === 2 && latest(interrupted, false)?.status === "running", "retried worker");
  finishWorker(interrupted, report);
  await until(() => missions.get(interrupted).status === "done", "retry verdict");
  check("interrupted reviewer can retry once and then finish", () => assert.equal(missions.get(interrupted).review.verdict, "Request changes"));

  const beforeReviewer = await startReviewer(makeTrigger());
  missions.stop(beforeReviewer, "smoke");
  const noWorkerTrigger = makeTrigger();
  const noWorker = fire(noWorkerTrigger).run.missionId;
  await until(() => latest(noWorker, true), "no worker supervisor");
  Object.assign(latest(noWorker, true), { status: "succeeded", result: JSON.stringify({ summary: "done", actions: [{ type: "complete", summary: "Approve" }] }) });
  await until(() => missions.get(noWorker).status !== "running", "premature completion");
  check("supervisor cannot supply a verdict without a reviewer", () => {
    assert.equal(missions.get(noWorker).status, "failed");
    assert.equal(missions.get(noWorker).review.verdict, null);
  });

  // Queue recovery for a review that was already waiting before this change.
  const fake = [];
  const fakeEngine = createTriggers({ missions: {
    list: () => fake,
    create: (p) => { const m = { id: "fake_" + fake.length, status: "running", ...p }; fake.push(m); return m; },
  }, tickMs: 2000 });
  const ft = fakeEngine.create({ name: "legacy", kind: "webhook", concurrency: "queue", target: { type: "mission", missionTemplate: { goal: "Review", reviewOnly: true } } });
  const sendFake = () => {
    const body = Buffer.from("{}");
    const sig = crypto.createHmac("sha256", ft.webhook.secret).update(body).digest("hex");
    return fakeEngine.handleWebhook(ft.id, { rawBody: body, headers: { "x-swarm-signature": sig } });
  };
  sendFake();
  assert.equal(sendFake().status, "queued");
  fake[0].status = "waiting_human";
  fakeEngine.onMissionSettled(fake[0]);
  await until(() => fake.length === 2, "legacy waiting review releases queue");
  fakeEngine.stop();
  check("persisted queue drains past a review waiting for a human", () => {
    assert.equal(fake[0].status, "waiting_human");
    assert.equal(fake[1].status, "running");
  });

  // Restart recovery of an existing waiting review.
  const parkedTrigger = makeTrigger();
  const parked = await startReviewer(parkedTrigger);
  const { readJson, writeJson } = await import("../../server/store/data-dir.js");
  const saved = readJson("missions.json", []);
  const pm = saved.find((m) => m.id === parked);
  pm.status = "waiting_human";
  pm.escalation = { reason: "ledger truncated", question: "Approve?", requestedAt: new Date().toISOString(), resolvedAt: null };
  Object.assign(pm.workers[0], { status: "succeeded", output: long });
  writeJson("missions.json", saved);
  const rebooted = createMissions({ memory, refresh: () => {} });
  rebooted.boot();
  check("startup recovers an existing stuck review", () => {
    assert.equal(rebooted.get(parked).status, "done");
    assert.equal(rebooted.get(parked).review.verdict, "Request changes");
    assert.equal(rebooted.get(normal).status, "waiting_human");
  });

  const failedVerdict = await startReviewer(makeTrigger());
  finishWorker(failedVerdict, "PR #55: Request changes.\n\n## Blockers\n\n**P1** a.js:1 — bug", "failed", "interrupted by server restart");
  await until(() => missions.get(failedVerdict).status !== "running", "failed reviewer verdict");
  check("failed reviewer output with a verdict is kept", () => {
    assert.equal(missions.get(failedVerdict).status, "done");
    assert.equal(missions.get(failedVerdict).review.verdict, "Request changes");
  });

  const escalated = await startReviewer(makeTrigger());
  finishWorker(escalated, "", "failed", "interrupted by server restart");
  await until(() => supervisorRuns(escalated).length === 2, "escalation decision");
  Object.assign(latest(escalated, true), { status: "succeeded", result: JSON.stringify({ summary: "escalate", actions: [{ type: "escalate_to_human", question: "Reviewer failed", reason: "interrupted" }] }) });
  await until(() => missions.get(escalated).workers[0].iteration === 2, "retry after escalation");
  check("escalation retries an interrupted reviewer once", () => {
    assert.equal(missions.get(escalated).status, "running");
  });
  finishWorker(escalated, report);
  await until(() => missions.get(escalated).status === "done", "escalated retry verdict");
  check("retried reviewer after escalation finishes with its verdict", () => assert.equal(missions.get(escalated).review.verdict, "Request changes"));

  triggers.stop();
  comments.stop();

  console.log("review-verdict smoke passed (" + checks + " checks)");
  process.exit(0);
}

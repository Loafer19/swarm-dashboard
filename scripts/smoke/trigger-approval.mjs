#!/usr/bin/env node
// Trigger approval smoke: a trigger with approval required holds cron/webhook/event fires as
// waiting_approval, approve launches the rendered target once, a second approve is a no-op,
// reject marks rejected, expired requests never launch, pending requests are deduped,
// and the approval API requires auth.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-trigger-approval-"));
process.env.SWARM_DATA_DIR = tmp;

const { createTriggers } = await import("../../server/store/triggers.js");
const { openDatabase } = await import("../../server/store/db.js");
openDatabase();

const created = [];
const missions = {
  list: () => created.map((m) => ({ ...m, status: "done" })),
  create: (input) => { const m = { id: "msn_" + (created.length + 1), ...input }; created.push(m); return m; },
  get: (id) => created.find((m) => m.id === id) || null,
};
const started = [];
const playbooks = {
  listRuns: () => [],
  get: () => ({ id: "pb" }),
  start: (id, opts) => { const r = { id: "pbr_" + (started.length + 1), playbookId: id, ...opts }; started.push(r); return r; },
};
const events = [];
const notes = [];
const eng = createTriggers({ memory: { sendAll: (e) => events.push(e) }, missions, playbooks, projects: null });
eng.setApprovalHooks({ notifier: { pending: (_t, run) => notes.push(run.id) } });

const hook = (t, payload, event = "pull_request") => {
  const body = Buffer.from(JSON.stringify(payload));
  const sig = "sha256=" + crypto.createHmac("sha256", t.webhook.secret).update(body).digest("hex");
  return eng.handleWebhook(t.id, { rawBody: body, headers: { "x-swarm-signature": sig, "x-github-event": event } });
};

// Webhook trigger with approval: fire -> pending, no mission yet.
const t = eng.create({
  name: "Approve reviews",
  kind: "webhook",
  concurrency: "allow",
  approval: { required: true },
  webhook: { filter: { headerEvent: "pull_request" } },
  target: { type: "mission", missionTemplate: { title: "Review PR #{{payload.number}}", goal: "Review PR {{payload.number}} on {{date}}" } },
});
assert.deepEqual(t.approval, { required: true, expiresHours: 24 }, "approval defaults to 24h expiry");

const f1 = hook(t, { action: "opened", number: 5 });
assert.equal(f1.status, "waiting_approval", "fire waits for approval");
assert.equal(created.length, 0, "no mission launched while pending");
const pending = eng.listPendingApprovals();
assert.equal(pending.length, 1);
assert.equal(pending[0].title, "Review PR #5");
assert.match(pending[0].summary, /^Review PR 5 on /);
assert.equal(notes.length, 1, "pending notifier called once");
assert.ok(eng.get(t.id).lastFiredAt, "cooldown counts from fire time");

// Same PR again: deduped, still one pending.
const f2 = hook(t, { action: "opened", number: 5 });
assert.equal(f2.status, "skipped");
assert.equal(f2.reason, "approval_pending");
assert.equal(eng.listPendingApprovals().length, 1, "duplicate pending is not stacked");

// Approve launches exactly the rendered target, once.
const a1 = eng.approveRun(t.id, f1.run.id);
assert.equal(a1.launched, true);
assert.equal(a1.run.id, f1.run.id, "the pending run becomes the fired run");
assert.equal(a1.run.status, "fired");
assert.equal(created.length, 1);
assert.equal(created[0].title, "Review PR #5");
assert.equal(created[0].goal, pending[0].summary, "approved launch uses the goal rendered at fire time");
assert.equal(created[0].triggerRunId, f1.run.id);
const a2 = eng.approveRun(t.id, f1.run.id);
assert.equal(a2.launched, false, "double approve is a no-op");
assert.equal(created.length, 1, "double approve does not launch again");
assert.equal(eng.listPendingApprovals().length, 0);
assert.throws(() => eng.rejectRun(t.id, f1.run.id), /not waiting/);

// Reject.
const f3 = hook(t, { action: "opened", number: 6 });
assert.equal(f3.status, "waiting_approval");
const rj = eng.rejectRun(t.id, f3.run.id);
assert.equal(rj.run.status, "rejected");
assert.equal(created.length, 1, "reject does not launch");
assert.throws(() => eng.approveRun(t.id, f3.run.id), /not waiting/);

// Expiry.
const f4 = hook(t, { action: "opened", number: 7 });
assert.equal(f4.status, "waiting_approval");
const db = openDatabase();
const row = JSON.parse(db.prepare("SELECT data FROM trigger_runs WHERE id = ?").get(f4.run.id).data);
row.expiresAt = new Date(Date.now() - 1000).toISOString();
db.prepare("UPDATE trigger_runs SET data = ? WHERE id = ?").run(JSON.stringify(row), f4.run.id);
assert.throws(() => eng.approveRun(t.id, f4.run.id), /expired/, "approving an expired run fails");
const expired = eng.listRuns(t.id, 50).find((r) => r.id === f4.run.id);
assert.equal(expired.status, "expired");
assert.equal(created.length, 1, "expired run never launches");

// Concurrency skip: a pending request blocks later fires for other PRs.
const ts = eng.create({
  name: "Skip while pending", kind: "webhook", concurrency: "skip", approval: { required: true, expiresHours: 2 },
  target: { type: "mission", missionTemplate: { goal: "Review {{payload.number}}" } },
});
assert.equal(ts.approval.expiresHours, 2);
assert.equal(hook(ts, { number: 1 }).status, "waiting_approval");
const blocked = hook(ts, { number: 2 });
assert.equal(blocked.status, "skipped");
assert.equal(blocked.reason, "concurrency_skip");

// Playbook target.
const tp = eng.create({
  name: "Playbook approval", kind: "webhook", concurrency: "allow", approval: { required: true },
  target: { type: "playbook", playbookId: "pb", taskText: "Run {{payload.task}}" },
});
const fp = hook(tp, { task: "nightly" });
assert.equal(fp.status, "waiting_approval");
assert.equal(started.length, 0);
eng.approveRun(tp.id, fp.run.id);
assert.equal(started.length, 1);
assert.equal(started[0].task, "Run nightly");

// Manual fire launches directly.
const fm = eng.fireManual(t.id, { payload: { number: 9 } });
assert.equal(fm.run.status, "fired");

// Cron fire waits for approval.
const tc = eng.create({
  name: "Cron approval", kind: "cron", cron: { expr: "* * * * *", tz: "Europe/Kiev" }, approval: { required: true },
  target: { type: "mission", missionTemplate: { goal: "Nightly audit {{date}}" } },
});
const cronRuns = eng.tickCron(new Date(Date.now() + 60000));
const cronRun = cronRuns.find((r) => r.triggerId === tc.id);
assert.equal(cronRun?.status, "waiting_approval", "cron fire waits for approval");

// Event fire waits for approval.
const te = eng.create({
  name: "Event approval", kind: "event", event: { eventTypes: ["mission.completed"] }, approval: { required: true },
  target: { type: "mission", missionTemplate: { goal: "Follow up {{event.mission.title}}" } },
});
const evRuns = eng.onInternalEvent("mission.completed", { mission: { id: "msn_src", title: "Source", status: "done" } });
assert.equal(evRuns.find((r) => r.triggerId === te.id)?.status, "waiting_approval", "event fire waits for approval");

// Update keeps approval when omitted, and can turn it off.
assert.equal(eng.update(t.id, { name: "Renamed" }).approval.required, true);
assert.equal(eng.update(t.id, { approval: { required: false } }).approval.required, false);

// Generic webhooks: different bodies are separate requests when concurrency is allow.
const tg = eng.create({
  name: "Generic webhook approval", kind: "webhook", webhook: { rateLimitPerMin: 600 }, concurrency: "allow", approval: { required: true },
  target: { type: "mission", missionTemplate: { goal: "Check {{payload.n}}" } },
});
const g1 = hook(tg, { n: 1 }, "push");
const g2 = hook(tg, { n: 2 }, "push");
assert.equal(g1.status, "waiting_approval");
assert.equal(g2.status, "waiting_approval", "a different webhook body gets its own pending request");
assert.equal(hook(tg, { n: 1 }, "push").reason, "approval_pending", "an identical webhook body is deduped");

// Later skipped runs never trim a pending approval.
for (let i = 0; i < 205; i++) hook(tg, { n: 1 }, "push");
const kept = eng.listPendingApprovals().filter((r) => r.triggerId === tg.id).map((r) => r.id);
assert.deepEqual(kept.sort(), [g1.run.id, g2.run.id].sort(), "pending approvals survive history trimming");

// The Feature + UI Audit preset also opens a draft PR.
const { presetPlaybooks } = await import("../../server/store/playbooks.js");
for (const pb of presetPlaybooks()) {
  for (const st of pb.steps || []) {
    assert.ok(!String(st.promptTemplate || "").includes("open a pull request."), pb.id + " opens draft PRs");
  }
}

// HTTP: auth required, approve/reject endpoints.
function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
const port = await freePort();
const child = spawn(process.execPath, [path.join(root, "server", "index.js")], {
  cwd: root,
  env: { ...process.env, SWARM_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "swarm-trigger-approval-http-")), DASHBOARD_PASSWORD: "smoke-pass", PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "test", SWARM_ADAPTER: "demo" },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (d) => { log += d; });
child.stderr.on("data", (d) => { log += d; });
try {
  const base = "http://127.0.0.1:" + port;
  const deadline = Date.now() + 20000;
  let up = false;
  while (Date.now() < deadline && !up) {
    if (child.exitCode != null) throw new Error("server exited: " + log);
    try { up = (await fetch(base + "/api/health")).ok; } catch {}
    if (!up) await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(up, "server healthy");
  assert.equal((await fetch(base + "/api/triggers/x/runs/y/approve", { method: "POST" })).status, 401, "approve requires auth");
  const login = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "smoke-pass" }) });
  const cookie = String(login.headers.get("set-cookie") || "").split(";")[0];
  const req = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { cookie, "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const c = await req("POST", "/api/triggers", {
    name: "HTTP approval", kind: "webhook", concurrency: "allow", approval: { required: true, expiresHours: 6 },
    target: { type: "mission", missionTemplate: { goal: "Check {{payload.n}}" } },
  });
  assert.equal(c.status, 201);
  assert.deepEqual(c.body.trigger.approval, { required: true, expiresHours: 6 });
  const fire = async (n) => {
    const body = JSON.stringify({ n });
    const sig = "sha256=" + crypto.createHmac("sha256", c.body.trigger.webhook.secret).update(body).digest("hex");
    const r = await fetch(base + "/api/hooks/" + c.body.trigger.id, { method: "POST", headers: { "content-type": "application/json", "x-swarm-signature": sig }, body });
    return r.json();
  };
  const h1 = await fire(1);
  assert.equal(h1.status, "waiting_approval");
  const pend = await req("GET", "/api/triggers/pending-approvals");
  assert.equal(pend.body.runs.length, 1);
  const state = await req("GET", "/api/state");
  assert.equal(state.body.attention?.triggerApprovals?.length, 1, "pending approval is in the attention inbox");
  const ap = await req("POST", "/api/triggers/" + c.body.trigger.id + "/runs/" + h1.run.id + "/approve", {});
  assert.equal(ap.status, 200);
  assert.equal(ap.body.run.status, "fired");
  assert.ok(ap.body.run.missionId);
  const ap2 = await req("POST", "/api/triggers/" + c.body.trigger.id + "/runs/" + h1.run.id + "/approve", {});
  assert.equal(ap2.status, 200);
  assert.equal(ap2.body.launched, false);
  const h2 = await fire(2);
  const rj2 = await req("POST", "/api/triggers/" + c.body.trigger.id + "/runs/" + h2.run.id + "/reject", {});
  assert.equal(rj2.body.run.status, "rejected");
  assert.equal((await req("GET", "/api/triggers/pending-approvals")).body.runs.length, 0);
  console.log("trigger-approval smoke: ok");
} finally {
  child.kill("SIGTERM");
}
process.exit(0);

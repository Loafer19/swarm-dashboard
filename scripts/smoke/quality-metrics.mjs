#!/usr/bin/env node
// Agents quality metrics + CI gate before approval.
// Pure calculation checks, then a live server: GET /api/metrics, project ciGate setting,
// GET /api/missions/:id/ci-gate and approve blocked/warned. GitHub is stubbed with a fake gh on PATH.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildQualityMetrics, reviewerVerdict } from "../../server/store/quality-metrics.js";
import { createCiGate, decideGate, rollupCi, normalizeCiGate, missionPrUrls, ciGateTelegramLine } from "../../server/store/ci-gate.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const ago = (days, hours = 0) => new Date(NOW - days * 86400000 - hours * 3600000).toISOString();

// ---------- verdict parsing ----------
assert.equal(reviewerVerdict("## Backend (#36) — request changes\n..."), "changes_requested");
assert.equal(reviewerVerdict("**Approve** PR #32. P1-3 fixed.\n## Non-blocking\nminor"), "approved");
assert.equal(reviewerVerdict("**Not approved.** checks passed"), "changes_requested");
assert.equal(reviewerVerdict("No merge blocker in the three open PRs."), "approved");
assert.equal(reviewerVerdict('GitHub rejected a formal review because this token owns the PR.'), null);
assert.equal(reviewerVerdict("Paper contracts with approve_at still null"), null);
assert.equal(reviewerVerdict(""), null);

// ---------- metrics ----------
const worker = (id, role, agentId, agentName, status, extra = {}) => ({
  id, role, agentId, agentName, status, iteration: 1, respawnCount: 0,
  startedAt: ago(2, 2), finishedAt: ago(2, 1), costUsd: 0.5, tokens: 1000, ...extra,
});
const missions = [
  {
    id: "m1", status: "done", projectIds: ["p1"], supervisorAgentId: "sup", supervisorAgentName: "Architect",
    createdAt: ago(3), startedAt: ago(3), finishedAt: ago(2), costUsd: 2, tokens: 5000,
    prUrl: "https://github.com/o/r/pull/1",
    workers: [
      worker("w1", "coder", "a1", "Backend", "succeeded", { prUrl: "https://github.com/o/r/pull/1" }),
      worker("w2", "reviewer", "a2", "Reviewer", "succeeded", { parentWorkerId: "w1", output: "**Request changes** on PR #1" }),
    ],
    decisions: [{ action: "retry_worker", targetWorkerId: "w1" }, { action: "escalate_to_human" }],
  },
  {
    id: "m2", status: "stopped", projectIds: ["p2"], createdAt: ago(10), startedAt: ago(10), finishedAt: ago(9), costUsd: 1, tokens: 2000,
    workers: [
      worker("w3", "coder", "a1", "Backend", "succeeded", { iteration: 3, prUrl: "https://github.com/o/r/pull/2" }),
      worker("w4", "coder", "a3", "Frontend", "cancelled"),
      worker("w5", "reviewer", "a2", "Reviewer", "succeeded", { output: "**Approve** PR #2" }),
    ],
    decisions: [{ action: "human_rejected" }],
  },
  {
    id: "m3", status: "done", projectIds: [], createdAt: ago(40), startedAt: ago(40), finishedAt: ago(40), costUsd: 0, tokens: 100,
    workers: [worker("w6", "coder", "a3", "Frontend", "succeeded")],
    decisions: [],
  },
  {
    id: "m4", status: "running", projectIds: ["p1"], createdAt: ago(1), startedAt: ago(1), finishedAt: null,
    workers: [worker("w7", "coder", "a1", "Backend", "running", { finishedAt: null })],
    decisions: [],
  },
];
// m1 worker retry: decision + iteration stay 1 -> one retry. m2 iteration 3 -> two retries.
missions[0].workers[0].iteration = 2;

const pulls = {
  "https://github.com/o/r/pull/1": { state: "merged" },
  "https://github.com/o/r/pull/2": { state: "open" },
};
const projectList = [{ id: "p1", name: "One" }, { id: "p2", name: "Two" }];

const all = buildQualityMetrics({ missions, projectList, pullStates: pulls, range: "all", now: NOW });
assert.equal(all.totals.tasks, 4);
assert.equal(all.totals.done, 2);
assert.equal(all.totals.failed, 1);
assert.equal(all.totals.active, 1);
assert.equal(all.totals.successRate, 0.667);
assert.equal(all.totals.reviews, 2);
assert.equal(all.totals.reviewChanges, 1);
assert.equal(all.totals.reviewChangesRate, 0.5);
assert.equal(all.totals.prsOpened, 2);
assert.equal(all.totals.prsMerged, 1);
assert.equal(all.totals.retries, 3, "retries counted once per retry");
assert.equal(all.totals.escalations, 1);
assert.equal(all.totals.humanRejections, 1);
assert.equal(all.totals.tokensPerTask, Math.round(7100 / 4));

const d30 = buildQualityMetrics({ missions, projectList, pullStates: pulls, range: "30d", now: NOW });
assert.equal(d30.totals.tasks, 3, "30d excludes the 40-day-old mission");
assert.equal(d30.trend.length, 30);
const d7 = buildQualityMetrics({ missions, projectList, pullStates: pulls, range: "7d", now: NOW });
assert.equal(d7.totals.tasks, 2);
assert.equal(d7.trend.length, 7);

const p1 = buildQualityMetrics({ missions, projectList, pullStates: pulls, range: "all", projectId: "p1", now: NOW });
assert.equal(p1.totals.tasks, 2);
assert.deepEqual(p1.projects.map((p) => p.projectId), ["p1"]);
const none = buildQualityMetrics({ missions, projectList, pullStates: pulls, range: "all", projectId: "none", now: NOW });
assert.equal(none.totals.tasks, 1);

const backend = all.agents.find((a) => a.agentId === "a1");
assert.equal(backend.tasks, 3);
assert.equal(backend.done, 2);
assert.equal(backend.active, 1);
assert.equal(backend.prsOpened, 2);
assert.equal(backend.prsMerged, 1);
assert.equal(backend.reviewed, 2, "reviewer verdicts attributed to the reviewed coder");
assert.equal(backend.reviewedChanges, 1);
assert.equal(backend.retries, 3);
const reviewer = all.agents.find((a) => a.agentId === "a2");
assert.equal(reviewer.reviews, 2);
assert.equal(reviewer.reviewChanges, 1);
assert.equal(reviewer.prsOpened, 0, "reviewer PR links are not counted as opened");
assert.ok(backend.trend.length >= 1 && Array.isArray(backend.trend[0]));
assert.ok(JSON.stringify(all).length < 20000, "payload stays small");

// ---------- gate logic ----------
assert.equal(normalizeCiGate(undefined), "warn");
assert.equal(normalizeCiGate("BLOCK"), "block");
assert.equal(normalizeCiGate("nope"), "warn");
assert.equal(rollupCi(["passing", "pending"]), "pending");
assert.equal(rollupCi(["pending", "failing"]), "failing");
assert.equal(rollupCi([]), "none");
assert.deepEqual(decideGate("warn", "failing"), { blocked: false, warn: true });
assert.deepEqual(decideGate("block", "pending"), { blocked: true, warn: false });
assert.deepEqual(decideGate("block", "passing"), { blocked: false, warn: false });
assert.deepEqual(decideGate("off", "failing"), { blocked: false, warn: false });
assert.deepEqual(decideGate("block", "unknown"), { blocked: false, warn: false });
assert.deepEqual(missionPrUrls({ prUrl: "https://github.com/o/r/pull/5", workers: [{ prUrl: "https://github.com/o/r/pull/5/" }, { role: "reviewer", prUrl: "https://github.com/o/r/pull/9" }, { prUrl: "javascript:alert(1)" }] }), ["https://github.com/o/r/pull/5"]);

{
  const store = {
    a: { id: "a", status: "waiting_human", projectIds: ["px"], prUrl: "https://github.com/o/r/pull/7", workers: [] },
    b: { id: "b", status: "done", projectIds: ["px"], prUrl: "https://github.com/o/r/pull/7", workers: [] },
  };
  let mode = "block";
  let calls = 0;
  const gate = createCiGate({
    missions: { get: (id) => { if (!store[id]) throw new Error("mission not found"); return store[id]; } },
    projects: { get: () => ({ id: "px", ciGate: mode }) },
    pullStates: async (urls) => { calls += 1; return Object.fromEntries(urls.map((u) => [u, { state: "open", ci: "failing", checks: 2 }])); },
  });
  const g = await gate.evaluate("a");
  assert.equal(g.ci, "failing");
  assert.equal(g.blocked, true);
  assert.equal(gate.peek("a").ci, "failing");
  assert.match(ciGateTelegramLine(g), /CI failing · #7 · approve blocked/);
  await assert.rejects(() => gate.assertApprovable("a"), (e) => e.status === 409 && e.code === "ci_gate_blocked");
  mode = "warn";
  const w = await gate.assertApprovable("a");
  assert.equal(w.warn, true);
  mode = "off";
  const off = await gate.evaluate("a");
  assert.equal(off.mode, "off");
  assert.equal(off.blocked, false);
  assert.equal(await gate.assertApprovable("b"), null, "missions not waiting are not gated");
  assert.ok(calls >= 2);
}

// ---------- live server ----------
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on("error", reject);
  });
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-quality-"));
const bin = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-quality-bin-"));
// Fake gh: PR 7 failing, PR 8 passing, anything else merged.
fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh
url="$3"
case "$url" in
  */pull/7) echo '{"state":"OPEN","title":"fail","isDraft":false,"statusCheckRollup":[{"status":"COMPLETED","conclusion":"FAILURE"}]}' ;;
  */pull/8) echo '{"state":"OPEN","title":"ok","isDraft":false,"statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"}]}' ;;
  *) echo '{"state":"MERGED","title":"m","isDraft":false,"statusCheckRollup":[]}' ;;
esac
`, { mode: 0o755 });

const base = (id, status, pr, projectId) => ({
  id, title: id, goal: "g", status, adapterMode: "local", supervisorAgentId: "sup", supervisorAgentName: "Architect",
  workerAgentIds: [], projectIds: [projectId], maxCycles: 4, maxWorkers: 2, cycle: 2, costUsd: 0, tokens: 100,
  prUrl: pr, createdAt: ago(1), startedAt: ago(1), finishedAt: status === "waiting_human" ? null : ago(0, 2),
  workers: [{ id: id + "-w", title: "Backend", role: "coder", agentId: "a1", agentName: "Backend", status: "succeeded", iteration: 1, startedAt: ago(1), finishedAt: ago(0, 3), tokens: 50, costUsd: 0, prUrl: pr }],
  decisions: [], escalation: status === "waiting_human" ? { question: "PR ready — approve?", reason: "Mission PR is ready for approval", kind: "pr_ready" } : null,
});
fs.writeFileSync(path.join(dir, "missions.json"), JSON.stringify([
  base("msn_fail", "waiting_human", "https://github.com/o/r/pull/7", "proj-q"),
  base("msn_pass", "waiting_human", "https://github.com/o/r/pull/8", "proj-q"),
  base("msn_done", "done", "https://github.com/o/r/pull/3", "proj-q"),
]));
fs.writeFileSync(path.join(dir, "projects.json"), JSON.stringify([
  { id: "proj-q", name: "Quality", repos: [], createdAt: ago(5), updatedAt: ago(5) },
]));

const port = await freePort();
const server = spawn(process.execPath, ["server/index.js"], {
  cwd: root,
  env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, SWARM_DATA_DIR: dir, DASHBOARD_PASSWORD: "smoke-pass", PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "test", SWARM_ADAPTER: "local", TELEGRAM_BOT_TOKEN: "" },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
server.stdout.on("data", (d) => { log += d; });
server.stderr.on("data", (d) => { log += d; });

async function waitUp() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("server did not start\n" + log);
}

try {
  await waitUp();
  const login = await fetch(`http://127.0.0.1:${port}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "smoke-pass" }) });
  assert.equal(login.status, 200);
  const cookie = (login.headers.getSetCookie?.() || [login.headers.get("set-cookie")]).map((c) => String(c).split(";")[0]).join("; ");
  const call = async (p, opts = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}` + p, { ...opts, headers: { cookie, "content-type": "application/json", ...(opts.headers || {}) } });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };

  const unauth = await fetch(`http://127.0.0.1:${port}/api/metrics`);
  assert.equal(unauth.status, 401);

  const m = await call("/api/metrics?range=all");
  assert.equal(m.status, 200);
  assert.equal(m.body.totals.tasks, 3);
  assert.equal(m.body.totals.done, 1);
  assert.equal(m.body.totals.prsMerged, 1, "merged PR resolved through gh");
  assert.ok(m.body.agents.some((a) => a.agentId === "a1"));

  const projects = await call("/api/projects");
  assert.equal(projects.body.projects.find((p) => p.id === "proj-q").ciGate, "warn", "default gate is warn");

  let g = await call("/api/missions/msn_fail/ci-gate");
  assert.equal(g.status, 200);
  assert.equal(g.body.ci, "failing");
  assert.equal(g.body.warn, true);
  assert.equal(g.body.blocked, false);

  const put = await call("/api/projects/proj-q", { method: "PUT", body: JSON.stringify({ ciGate: "block" }) });
  assert.equal(put.status, 200);
  assert.equal(put.body.project.ciGate, "block");

  g = await call("/api/missions/msn_fail/ci-gate");
  assert.equal(g.body.blocked, true);
  const blocked = await call("/api/missions/msn_fail/approve", { method: "POST", body: "{}" });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, "ci_gate_blocked");
  const still = await call("/api/missions/msn_fail");
  assert.equal(still.body.mission.status, "waiting_human", "blocked approval leaves the mission waiting");

  const pass = await call("/api/missions/msn_pass/approve", { method: "POST", body: "{}" });
  assert.equal(pass.status, 200, "passing checks approve normally: " + JSON.stringify(pass.body));
  assert.equal(pass.body.ciGate.ci, "passing");

  await call("/api/projects/proj-q", { method: "PUT", body: JSON.stringify({ ciGate: "warn" }) });
  const warned = await call("/api/missions/msn_fail/approve", { method: "POST", body: "{}" });
  assert.equal(warned.status, 200, "warn mode allows approval");
  assert.equal(warned.body.ciGate.warn, true);

  console.log("quality-metrics smoke: ok");
} finally {
  server.kill("SIGTERM");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(bin, { recursive: true, force: true });
}

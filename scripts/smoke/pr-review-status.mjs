#!/usr/bin/env node
// Swarm / review commit status smoke: SHA binding, verdicts from reviewer text, terminal states, restart, failures, CI exclusion.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-pr-status-"));
process.env.SWARM_DATA_DIR = path.join(tmp, "data");
process.env.SWARM_PUBLIC_URL = "https://swarm.example.test";

const { openDatabase } = await import("../../server/store/db.js");
const { createPrReviewComments, reviewStatusFor, headShaOf } = await import("../../server/store/pr-review-comments.js");
const { ciState, ciChecksOnly } = await import("../../server/store/github-prs.js");
const { rollupPrCi } = await import("../../server/store/project-overview.js");

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const db = openDatabase();
const missionsMap = new Map();
const missions = {
  get(id) {
    const m = missionsMap.get(id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    return m;
  },
};
const projects = { get(id) {
  if (id !== "proj") throw new Error("unknown project");
  return { id, repos: [{ slug: "owner/repo" }] };
} };
const trigger = { kind: "webhook", webhook: { githubComments: true }, target: { type: "mission", missionTemplate: { projectId: "proj" } } };
const payload = (number, sha) => ({ action: "ready_for_review", number, repository: { full_name: "owner/repo" }, pull_request: { number, head: { sha } } });

let statuses = [];
let comments = [];
let failStatus = false;
let onStatus = null;
const gh = async (args, input) => {
  if (args[1] === "user") return "hub-user";
  const method = args[2];
  const ep = args[3] || "";
  let m;
  if ((m = ep.match(/^repos\/owner\/repo\/statuses\/([0-9a-f]{40})$/))) {
    if (failStatus) { const e = new Error("HTTP 502"); e.status = 502; throw e; }
    const body = JSON.parse(input);
    statuses.push({ sha: m[1], ...body });
    if (onStatus) {
      const hook = onStatus;
      onStatus = null;
      hook(m[1], body);
    }
    return JSON.stringify({ id: statuses.length });
  }
  if ((m = ep.match(/^repos\/owner\/repo\/commits\/([0-9a-f]{40})\/statuses/))) {
    return JSON.stringify(statuses.filter((s) => s.sha === m[1]).reverse().map((s) => ({ context: s.context, state: s.state, description: s.description })));
  }
  if (/issues\/\d+\/comments/.test(ep) && method === "GET") return JSON.stringify(comments);
  if (/issues\/\d+\/comments$/.test(ep) && method === "POST") {
    const c = { id: comments.length + 1, body: JSON.parse(input).body, user: { login: "hub-user" } };
    comments.push(c);
    return JSON.stringify(c);
  }
  if ((m = ep.match(/issues\/comments\/(\d+)$/)) && method === "PATCH") {
    const c = comments.find((x) => x.id === Number(m[1]));
    c.body = JSON.parse(input).body;
    return JSON.stringify(c);
  }
  if (method === "DELETE") return "{}";
  throw new Error("unexpected gh call " + method + " " + ep);
};

const make = () => createPrReviewComments({ db: () => db, missions, projects, gh, tickMs: 60000, retryMs: 1 });
let svc = make();
const settle = async () => { await svc.idle(); await svc.tick(); await svc.idle(); };
const latest = (sha) => [...statuses].reverse().find((s) => s.sha === sha);
const mission = (id, status, workers = [], extra = {}) => { missionsMap.set(id, { id, status, workers, ...extra }); };
let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log("  ok " + name); };

try {
  check("head sha is taken from the webhook payload only when valid", () => {
    assert.equal(headShaOf(payload(1, SHA_A.toUpperCase())), SHA_A);
    assert.equal(headShaOf(payload(1, "xyz")), null);
    assert.equal(headShaOf({}), null);
  });

  // Approval flow: pending -> reviewing -> approved, all on SHA_A.
  svc.recordApproval(trigger, { id: "run1", status: "waiting_approval" }, payload(1, SHA_A));
  await settle();
  check("waiting for approval is pending", () => {
    assert.equal(latest(SHA_A).state, "pending");
    assert.equal(latest(SHA_A).description, "Waiting for approval");
    assert.equal(latest(SHA_A).context, "Swarm / review");
    assert.equal(comments.length, 1, "approval comment still posted");
  });
  mission("m1", "running");
  svc.record(trigger, { id: "run1", status: "fired", missionId: "m1", approvedAt: "now" }, payload(1, SHA_A));
  await settle();
  check("running review is pending Reviewing and posts no started comment", () => {
    assert.equal(latest(SHA_A).description, "Reviewing");
    assert.equal(latest(SHA_A).target_url, "https://swarm.example.test/?view=missions&mission=m1");
    assert.equal(comments.length, 1);
    assert.match(comments[0].body, /очікує підтвердження/);
  });
  missionsMap.get("m1").status = "waiting_human";
  await settle();
  check("waiting for a human stays pending", () => {
    assert.equal(latest(SHA_A).state, "pending");
    assert.match(latest(SHA_A).description, /Waiting for a decision/);
  });

  // Recorded verdict says Approve, reviewer text says Request changes: status follows the reviewer.
  Object.assign(missionsMap.get("m1"), {
    status: "done",
    review: { verdict: "Approve", blockers: [] },
    summary: "PR #1: Approve.",
    workers: [{ role: "reviewer", status: "succeeded", output: "Request changes\n\nBlockers:\n- a.js:1 bug\n- b.js:2 bug\n\nNon-blocking:\n- none" }],
  });
  await settle();
  check("changes requested uses the reviewer text and blocker count", () => {
    assert.equal(latest(SHA_A).state, "failure");
    assert.equal(latest(SHA_A).description, "Changes requested: 2");
    assert.equal(comments.length, 1);
    assert.match(comments[0].body, /Вердикт/);
    assert.match(comments[0].body, /Потрібні зміни/);
  });

  // New commit SHA_B: a new review. Old approval/result on SHA_A is not transferred.
  mission("m2", "running");
  svc.record(trigger, { id: "run2", status: "fired", missionId: "m2" }, payload(1, SHA_B));
  await settle();
  check("new commit gets its own status", () => {
    assert.equal(latest(SHA_B).state, "pending");
    assert.equal(latest(SHA_A).description, "Changes requested: 2");
  });
  Object.assign(missionsMap.get("m2"), { status: "done", workers: [{ role: "Reviewer", baseType: "review", status: "succeeded", output: "Approve\n\nLooks good." }] });
  // Restart before the result was published: a new service instance reconciles.
  svc = make();
  await settle();
  check("restart publishes the finished result on the reviewed commit only", () => {
    assert.equal(latest(SHA_B).state, "success");
    assert.equal(latest(SHA_B).description, "Approved");
    assert.equal(latest(SHA_A).description, "Changes requested: 2");
  });

  // Terminal states without a verdict become error.
  const SHA_C = "c".repeat(40);
  mission("m3", "running");
  svc.record(trigger, { id: "run3", status: "fired", missionId: "m3" }, payload(3, SHA_C));
  await settle();
  missionsMap.delete("m3");
  await settle();
  check("deleted review mission ends as error", () => {
    assert.equal(latest(SHA_C).state, "error");
    assert.match(latest(SHA_C).description, /deleted/);
  });

  const SHA_D = "d".repeat(40);
  svc.recordApproval(trigger, { id: "run4", status: "waiting_approval" }, payload(4, SHA_D));
  await settle();
  svc.recordApproval(trigger, { id: "run4", status: "rejected" }, payload(4, SHA_D));
  await settle();
  check("rejected launch ends as error", () => assert.equal(latest(SHA_D).state, "error"));

  const SHA_E = "e".repeat(40);
  svc.recordApproval(trigger, { id: "run5", status: "waiting_approval" }, payload(5, SHA_E));
  await settle();
  svc.recordApproval(trigger, { id: "run5", status: "expired" }, payload(5, SHA_E));
  await settle();
  check("expired approval keeps the SHA and ends as error", () => {
    assert.equal(latest(SHA_E).state, "error");
    assert.match(latest(SHA_E).description, /expired/);
  });

  const SHA_F = "f".repeat(40);
  mission("m6", "running");
  svc.record(trigger, { id: "run6", status: "fired", missionId: "m6" }, payload(6, SHA_F));
  await settle();
  missionsMap.get("m6").status = "stopped";
  await settle();
  check("stopped review ends as error", () => assert.equal(latest(SHA_F).state, "error"));

  const SHA_G = "1".repeat(40);
  mission("m7", "done", [{ role: "reviewer", status: "succeeded", output: "I looked at it and it seems fine overall." }], { review: { verdict: "Approve" } });
  svc.record(trigger, { id: "run7", status: "fired", missionId: "m7" }, payload(7, SHA_G));
  await settle();
  check("unclear reviewer verdict is error even if a verdict was recorded", () => {
    assert.equal(latest(SHA_G).state, "error");
    assert.match(latest(SHA_G).description, /clear verdict/);
  });

  // Superseded pending review on another commit is closed.
  const SHA_H = "2".repeat(40);
  const SHA_I = "3".repeat(40);
  mission("m8", "running");
  svc.record(trigger, { id: "run8", status: "fired", missionId: "m8" }, payload(8, SHA_H));
  await settle();
  mission("m9", "running");
  svc.record(trigger, { id: "run9", status: "fired", missionId: "m9" }, payload(8, SHA_I));
  await settle();
  check("superseded pending status is closed as error", () => {
    assert.equal(latest(SHA_H).state, "error");
    assert.match(latest(SHA_H).description, /superseded/);
    assert.equal(latest(SHA_I).state, "pending");
  });

  // Status publish failure does not break comments or the mission.
  const SHA_J = "4".repeat(40);
  failStatus = true;
  mission("m10", "done", [{ role: "reviewer", status: "succeeded", output: "Approve\n\nOK" }]);
  svc.record(trigger, { id: "run10", status: "fired", missionId: "m10" }, payload(10, SHA_J));
  await settle();
  check("status failure still leaves the final comment", () => {
    assert.equal(latest(SHA_J), undefined);
    assert.ok(comments.some((c) => /Схвалено/.test(c.body)));
    assert.equal(missionsMap.get("m10").status, "done");
  });
  failStatus = false;
  const stored = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='pr_review_comments'").get().value);
  stored.records["owner/repo#10"].statusRetryAt = 0;
  db.prepare("UPDATE meta SET value=? WHERE key='pr_review_comments'").run(JSON.stringify(stored));
  await settle();
  check("failed status is retried later", () => assert.equal(latest(SHA_J).state, "success"));

  // No SHA: no status is published anywhere.
  const before = statuses.length;
  mission("m11", "running");
  svc.record(trigger, { id: "run11", status: "fired", missionId: "m11" }, { number: 11, repository: { full_name: "owner/repo" }, pull_request: { number: 11 } });
  await settle();
  check("missing head sha publishes no status", () => assert.equal(statuses.length, before));

  const SHA_K = "5".repeat(40);
  const SHA_L = "6".repeat(40);
  svc.recordApproval(trigger, { id: "run12", status: "waiting_approval" }, payload(12, SHA_K));
  await settle();
  mission("m12", "running");
  svc.record(trigger, { id: "run12", status: "fired", missionId: "m12", approvedAt: "now" }, payload(12, SHA_K));
  await settle();
  const beforeRestart = comments.map((c) => c.body);
  svc = make();
  await settle();
  check("restart reconciliation does not rewrite an existing comment to review started", () => {
    assert.deepEqual(comments.map((c) => c.body), beforeRestart);
    assert.ok(!comments.some((c) => /Рев'ю почалось/.test(c.body)));
  });

  const SHA_M = "7".repeat(40);
  mission("m13", "running");
  mission("m14", "running");
  onStatus = () => svc.record(trigger, { id: "run14", status: "fired", missionId: "m14" }, payload(13, SHA_M));
  svc.record(trigger, { id: "run13", status: "fired", missionId: "m13" }, payload(13, SHA_L));
  await settle();
  await settle();
  check("pending status is closed when another commit replaces the review during publishing", () => {
    assert.equal(latest(SHA_L).state, "error");
    assert.match(latest(SHA_L).description, /superseded/);
    assert.equal(latest(SHA_M).state, "pending");
  });

  for (const [pr, oldSha, newSha, inflight] of [[15, "8".repeat(40), "9".repeat(40), false], [16, "ab".repeat(20), "cd".repeat(20), false], [17, "ef".repeat(20), "12".repeat(20), true]]) {
    const oldId = "old" + pr;
    mission(oldId, "running");
    svc.record(trigger, { id: "run-old" + pr, status: "fired", missionId: oldId }, payload(pr, oldSha));
    await settle();
    const output = pr === 16 ? "Request changes\n\nBlockers:\n- a.js:1 bug" : "Approve\n\nOK";
    Object.assign(missionsMap.get(oldId), { status: "done", workers: [{ role: "reviewer", status: "succeeded", output }] });
    mission("new" + pr, "running");
    const replace = () => svc.record(trigger, { id: "run-new" + pr, status: "fired", missionId: "new" + pr }, payload(pr, newSha));
    if (inflight) onStatus = replace;
    else replace();
    await settle();
    await settle();
    check("finished review keeps its verdict on the original commit, PR " + pr, () => {
      assert.equal(latest(oldSha).state, pr === 16 ? "failure" : "success");
      assert.equal(latest(oldSha).description, pr === 16 ? "Changes requested: 1" : "Approved");
      assert.equal(latest(newSha).state, "pending");
    });
  }

  check("Swarm review status is excluded from CI rollups", () => {
    const review = { context: "Swarm / review", state: "FAILURE" };
    const pendingReview = { context: "Swarm / review", state: "PENDING" };
    const ok = { status: "COMPLETED", conclusion: "SUCCESS", name: "test" };
    const bad = { status: "COMPLETED", conclusion: "FAILURE", name: "e2e" };
    assert.equal(ciState([ok, review]), "passing");
    assert.equal(ciState([review]), "none");
    assert.equal(ciState([ok, pendingReview]), "passing");
    assert.equal(ciState([bad, { context: "Swarm / review", state: "SUCCESS" }]), "failing");
    assert.equal(ciChecksOnly([ok, review]).length, 1);
    assert.deepEqual(rollupPrCi([ok, review]), { status: "completed", conclusion: "success" });
    assert.deepEqual(rollupPrCi([review]), { status: null, conclusion: null });
    assert.deepEqual(rollupPrCi([bad, review]), { status: "completed", conclusion: "failure" });
  });

  check("status descriptions never claim percentages", () => {
    for (const s of statuses) assert.ok(!/%/.test(s.description), s.description);
    assert.deepEqual(reviewStatusFor({}, { state: "cancelled" }), { state: "error", description: "Review cancelled" });
  });

  console.log("pr-review-status smoke: ok (" + checks + " checks)");
} finally {
  svc.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}

#!/usr/bin/env node
// Smoke: sub-mission rollup helpers, child PR suppression, integrator prompt, and git verification
// of the integration branch (child branches must be merged into it).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isSubMission, integrationBranchFor, subMissionDescendants, collectChildBranchRecords, childrenState,
  integratorPrompt, verifyIntegrationBranch,
} from "../../server/store/sub-mission-rollup.js";

assert.equal(isSubMission({ parentMissionId: "p" }), true, "spawned child is a sub-mission");
assert.equal(isSubMission({ parentMissionId: "p", followUp: true }), false, "follow-up is not a sub-mission");
assert.equal(isSubMission({}), false);
assert.equal(integrationBranchFor("msn_abc_123"), "swarm/msn_abc_123-integration");

const parent = { id: "msn_p", childMissionIds: ["msn_a", "msn_b", "msn_f"] };
const all = [
  parent,
  { id: "msn_a", parentMissionId: "msn_p", domain: "backend", title: "A", status: "done", summary: "api", workers: [
    { id: "w1", role: "backend", branch: "swarm/backend-1", diffSummary: { changedFiles: ["server/a.js"], insertions: 3, deletions: 1 } },
    { id: "w2", role: "reviewer", branch: "swarm/reviewer-1" },
  ] },
  { id: "msn_b", parentMissionId: "msn_p", domain: "frontend", title: "B", status: "running", childMissionIds: ["msn_b1"], workers: [{ id: "w3", role: "frontend", branch: "swarm/frontend-1" }] },
  { id: "msn_b1", parentMissionId: "msn_b", domain: "css", title: "B1", status: "done", workers: [{ id: "w4", role: "frontend", branch: "swarm/frontend-2" }] },
  { id: "msn_f", parentMissionId: "msn_p", followUp: true, status: "done", workers: [{ id: "w5", role: "coder", branch: "swarm/follow-1" }] },
];
const desc = subMissionDescendants(parent, all).map((d) => d.mission.id);
assert.deepEqual(desc, ["msn_a", "msn_b", "msn_b1"], "descendants are recursive and skip follow-ups");
const recs = collectChildBranchRecords(parent, all);
assert.deepEqual(recs.map((r) => r.branch), ["swarm/backend-1", "swarm/frontend-1", "swarm/frontend-2"], "reviewer branches excluded");
assert.equal(recs[0].changedFiles[0], "server/a.js");
let st = childrenState(parent, all);
assert.equal(st.allFinished, false);
assert.deepEqual(st.active, ["msn_b"]);
all[2].status = "done";
st = childrenState(parent, all);
assert.equal(st.allDone, true);
all[2].status = "failed";
st = childrenState(parent, all);
assert.equal(st.allFinished, true);
assert.equal(st.allDone, false);
assert.equal(st.failed[0].id, "msn_b");

const prompt = integratorPrompt({ parent, records: recs, baseRef: "origin/main", branch: "swarm/msn_p-integration" });
for (const needle of ["swarm/backend-1", "swarm/frontend-2", "swarm/msn_p-integration", "gh pr create --draft", "resolve", "origin/main"]) {
  assert.ok(prompt.includes(needle), "integrator prompt mentions " + needle);
}
const nested = integratorPrompt({ parent, records: recs, baseRef: "origin/main", branch: "x", openPr: false });
assert.ok(nested.includes("Do NOT open a pull request"), "nested integrator does not open a PR");
const retry = integratorPrompt({ parent, records: recs, baseRef: "origin/main", branch: "x", feedback: "CONFLICT in a.js" });
assert.ok(retry.includes("CONFLICT in a.js"), "feedback is passed back to the integrator");

// Git verification in a temporary repo.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-rollup-"));
const g = (...args) => execFileSync("git", args, { cwd: tmp, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).toString();
try {
  g("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(tmp, "base.txt"), "base\n");
  g("add", "."); g("commit", "-qm", "base");
  g("checkout", "-qb", "swarm/child-a");
  fs.writeFileSync(path.join(tmp, "a.txt"), "a\n"); g("add", "."); g("commit", "-qm", "a");
  g("checkout", "-q", "main"); g("checkout", "-qb", "swarm/child-b");
  fs.writeFileSync(path.join(tmp, "b.txt"), "b\n"); g("add", "."); g("commit", "-qm", "b");
  g("checkout", "-q", "main"); g("checkout", "-qb", "swarm/msn_p-integration");
  g("merge", "-q", "--no-ff", "-m", "merge a", "swarm/child-a");
  let v = await verifyIntegrationBranch({ repoPath: tmp, baseRef: "main", branch: "swarm/msn_p-integration", childBranches: ["swarm/child-a", "swarm/child-b"] });
  assert.equal(v.ok, false, "missing child branch is reported");
  assert.ok(v.problems[0].includes("swarm/child-b"));
  g("merge", "-q", "--no-ff", "-m", "merge b", "swarm/child-b");
  v = await verifyIntegrationBranch({ repoPath: tmp, baseRef: "main", branch: "swarm/msn_p-integration", childBranches: ["swarm/child-a", "swarm/child-b"] });
  assert.equal(v.ok, true, "all child branches merged");
  v = await verifyIntegrationBranch({ repoPath: tmp, baseRef: "main", branch: "swarm/missing-integration", integratorBranch: "swarm/msn_p-integration", childBranches: ["swarm/child-a"] });
  assert.equal(v.ok, true, "falls back to the integrator worktree branch");
  v = await verifyIntegrationBranch({ repoPath: tmp, baseRef: "main", branch: "swarm/none", childBranches: [] });
  assert.equal(v.ok, false, "missing integration branch fails");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log("sub-mission-rollup smoke passed");

// Pure helpers for sub-mission rollup: children of a parent mission work on branches only,
// and an integrator worker in the parent merges them into ONE draft PR.

export const TERMINAL_MISSION = new Set(["done", "failed", "stopped", "cancelled", "budget_stopped", "error"]);
export const DONE_MISSION = new Set(["done"]);
export const MAX_INTEGRATOR_ATTEMPTS = 3;

// A sub-mission is spawned by a parent's supervisor (spawn_sub_mission). Follow-up missions also
// carry parentMissionId but are independent deliverables and keep opening their own PRs.
export function isSubMission(m) {
  return Boolean(m && m.parentMissionId && !m.followUp);
}

export function integrationBranchFor(parentId) {
  const id = String(parentId || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60) || "mission";
  return "swarm/" + id + "-integration";
}

function deliveredBranches(c) {
  if (Array.isArray(c.deliveredBranches) && c.deliveredBranches.length) return [...new Set(c.deliveredBranches.filter(Boolean))];
  // Only the sub-mission's own completion summary; worker transcripts mention unrelated branches.
  const text = String(c.summary || "");
  const found = [];
  const re = /(?:origin\/)?\b((?:feat|feature|fix|integration)\/[A-Za-z0-9._\/-]+)/g;
  let mm;
  while ((mm = re.exec(text))) {
    const b = mm[1].replace(/[.,;:)\]'"]+$/, "");
    if (b && !found.includes(b)) found.push(b);
  }
  const domain = String(c.domain || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (!domain) return [];
  // "automations" also matches "feat/project-automation-templates".
  const stem = domain.length > 4 && domain.endsWith("s") ? domain.slice(0, -1) : domain;
  return found.filter((b) => b.toLowerCase().split(/[^a-z0-9]+/).some((t) => t === domain || t === stem));
}

function branchesOfMission(c) {
  const out = [];
  const seen = new Set();
  const add = (branch, w) => {
    if (!branch || seen.has(branch)) return;
    seen.add(branch);
    const ds = w?.diffSummary && typeof w.diffSummary === "object" ? w.diffSummary : null;
    out.push({
      branch,
      workerId: w?.id || null,
      role: w?.role || null,
      agentName: w?.agentName || null,
      status: w?.status || null,
      changedFiles: Array.isArray(ds?.changedFiles) ? ds.changedFiles.slice(0, 50) : [],
      insertions: Number(ds?.insertions || 0),
      deletions: Number(ds?.deletions || 0),
    });
  };
  // A nested parent integrates its own children; its integration branch supersedes the raw ones.
  if (c.integration?.branch && c.integration?.status === "verified") {
    return [{ branch: c.integration.branch, workerId: c.integration.workerId || null, role: "integrator", agentName: null, status: "done", changedFiles: [], insertions: 0, deletions: 0 }];
  }
  // Workers often push finished work to a separate branch (for example feat/project-rules).
  // Prefer a branch named for this domain in the completion summary over swarm/* worktree branches.
  const delivered = deliveredBranches(c);
  if (delivered.length) {
    for (const b of delivered) add(b, (c.workers || []).find((w) => w.branch === b) || null);
    return out;
  }
  for (const w of c.workers || []) {
    if (w.role === "reviewer" || w.role === "researcher") continue;
    if (w.status === "cancelled") continue;
    add(w.branch || w.diffSummary?.branch || null, w);
  }
  return out;
}

// All sub-mission descendants of parent (recursive), excluding follow-ups.
export function subMissionDescendants(parent, all) {
  const byId = new Map((all || []).map((x) => [x.id, x]));
  const out = [];
  const seen = new Set([parent.id]);
  const visit = (m, depth) => {
    for (const cid of m.childMissionIds || []) {
      if (seen.has(cid)) continue;
      seen.add(cid);
      const c = byId.get(cid);
      if (!c || !isSubMission(c)) continue;
      out.push({ mission: c, depth });
      visit(c, depth + 1);
    }
  };
  visit(parent, 1);
  return out;
}

export function hasSubMissions(parent, all) {
  return subMissionDescendants(parent, all).length > 0;
}

// Branch records from every sub-mission descendant, with child summary and diff stats.
export function collectChildBranchRecords(parent, all) {
  const records = [];
  for (const { mission: c, depth } of subMissionDescendants(parent, all)) {
    const branches = branchesOfMission(c);
    if (!branches.length) {
      records.push({ missionId: c.id, title: c.title, domain: c.domain || null, status: c.status, depth, summary: c.summary || "", branch: null });
      continue;
    }
    for (const b of branches) {
      records.push({ missionId: c.id, title: c.title, domain: c.domain || null, status: c.status, depth, summary: c.summary || "", ...b });
    }
  }
  return records;
}

export function childrenState(parent, all) {
  const kids = subMissionDescendants(parent, all);
  const active = kids.filter(({ mission: c }) => !TERMINAL_MISSION.has(c.status));
  const failed = kids.filter(({ mission: c }) => TERMINAL_MISSION.has(c.status) && !DONE_MISSION.has(c.status));
  return {
    total: kids.length,
    active: active.map(({ mission: c }) => c.id),
    failed: failed.map(({ mission: c }) => ({ id: c.id, status: c.status, title: c.title })),
    allFinished: kids.length > 0 && active.length === 0,
    allDone: kids.length > 0 && active.length === 0 && failed.length === 0,
  };
}

function oneLine(s, n) {
  return String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
}

export function childBranchLines(records) {
  if (!records.length) return ["- (no sub-missions)"];
  return records.map((r) => {
    const stat = r.branch
      ? " | " + (r.changedFiles?.length || 0) + " files, +" + (r.insertions || 0) + "/-" + (r.deletions || 0)
        + (r.changedFiles?.length ? " | " + r.changedFiles.slice(0, 12).join(", ") : "")
      : "";
    return "- [" + (r.domain || r.title) + "] " + r.missionId + " (" + r.status + "): branch " + (r.branch || "(none recorded)") + stat
      + (r.summary ? "\n    summary: " + oneLine(r.summary, 300) : "");
  });
}

export const CHILD_NO_PR_RULE = [
  "SUB-MISSION RULES (this mission is a sub-mission of a parent mission):",
  "- Do NOT open a pull request (no `gh pr create`). The parent mission integrates all sub-mission branches and opens ONE draft PR.",
  "- Commit all work on your worker branches and push each branch to origin (`git push -u origin HEAD`) so the integrator can merge it.",
  "- Finish with a summary that lists every branch you produced and what it changes.",
].join("\n");

export function integratorPrompt({ parent, records, baseRef, branch, feedback = null, openPr = true }) {
  const base = baseRef || "origin/main";
  const lines = [
    "You are the INTEGRATOR for parent mission " + parent.id + " (" + JSON.stringify(oneLine(parent.title, 100)) + ").",
    "The sub-missions have finished. Merge their branches into ONE integration branch and open ONE draft pull request.",
    "",
    "Base ref: " + base,
    "Integration branch: " + branch,
    "",
    "CHECKLIST:",
    feedback
      ? "1. git fetch origin. Continue on the existing integration branch " + branch + " (`git checkout " + branch + "`); do NOT reset it to " + base + ", keep the merges already done."
      : "1. git fetch origin. Create the integration branch " + branch + " from " + base + ": `git checkout -B " + branch + " " + base + "`.",
    "2. Merge each sub-mission branch listed below, one at a time (`git merge --no-ff <branch>`; if a branch exists only on origin use `origin/<branch>`).",
    "3. When a merge conflicts, read both sides and the sub-mission summaries, resolve the conflict so that BOTH sides' intent is kept, then commit the merge. Never drop one side's work silently.",
    "4. Run the build and light checks (e.g. `npm run build`, `node --check` on changed files, `node scripts/ui-lint.mjs`, `node scripts/map.mjs check` where they exist). Fix integration breakage.",
    "5. Push the integration branch: `git push -u origin " + branch + "` (never force-push).",
    openPr
      ? "6. Open ONE draft PR to the base branch with `gh pr create --draft` from " + branch + ". If a draft PR for " + branch + " already exists, update it instead of opening another."
      : "6. Do NOT open a pull request: this mission is itself a sub-mission. Push " + branch + "; the parent mission integrates it.",
    openPr
      ? "7. Finish with the PR URL, the integration branch and a short summary of how conflicts were resolved."
      : "7. Finish with the integration branch and a short summary of how conflicts were resolved.",
    "Commits: keep the repository's commit author rules from the goal. Do not merge the PR.",
    "",
    "SUB-MISSION BRANCHES:",
    ...childBranchLines(records),
  ];
  if (feedback) {
    const bi = lines.indexOf("SUB-MISSION BRANCHES:");
    lines.splice(bi, 0, "PREVIOUS INTEGRATION FAILED VERIFICATION. Fix this on the integration branch, then push and make sure the draft PR is updated:", String(feedback).slice(0, 2500), "");
  }
  return lines.join("\n");
}

export const PARENT_FLOW_RULE = `- Sub-mission rollup: split large work into sub-missions with { "type": "spawn_sub_mission", "domain": ..., "title": ..., "goal": ..., "topologyId": ... }. Sub-missions never open PRs; they finish with a summary and pushed branches. When all sub-missions finish, the server spawns an integrator worker in this mission that merges their branches into one integration branch and opens ONE draft PR. Do not open a separate PR yourself and do not complete before the integrator's PR exists and the integration gate passed. If verification fails, the server sends the error back to the integrator.`;

// ---------- git helpers (local hub repos) ----------
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function git(cwd, args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || "").trim(), stderr: String(stderr || "").trim() });
    });
  });
}

async function refExists(repoPath, ref) {
  if (!ref) return false;
  return (await git(repoPath, ["rev-parse", "--verify", "--quiet", ref + "^{commit}"])).ok;
}

// Resolve a branch name to a ref that exists locally or on origin.
export async function resolveBranchRef(repoPath, branch) {
  if (!repoPath || !branch) return null;
  if (await refExists(repoPath, branch)) return branch;
  if (!branch.startsWith("origin/") && await refExists(repoPath, "origin/" + branch)) return "origin/" + branch;
  return null;
}

// Verify the integrator's result: the integration branch exists, contains every child branch,
// and merges cleanly onto baseRef. Returns { ok, branch, problems: [] }.
export async function verifyIntegrationBranch({ repoPath, baseRef, branch, integratorBranch = null, childBranches = [] }) {
  const problems = [];
  if (!repoPath || !fs.existsSync(repoPath)) return { ok: false, branch: null, problems: ["Repository path not found: " + repoPath] };
  let ref = await resolveBranchRef(repoPath, branch);
  let used = branch;
  if (!ref && integratorBranch && integratorBranch !== branch) {
    ref = await resolveBranchRef(repoPath, integratorBranch);
    used = integratorBranch;
  }
  if (!ref) return { ok: false, branch: null, problems: ["Integration branch " + branch + " was not found locally or on origin" + (integratorBranch ? " (integrator worktree branch: " + integratorBranch + ")" : "")] };
  const missing = [];
  for (const cb of [...new Set(childBranches.filter(Boolean))]) {
    const cref = await resolveBranchRef(repoPath, cb);
    if (!cref) { missing.push(cb + " (branch not found)"); continue; }
    const anc = await git(repoPath, ["merge-base", "--is-ancestor", cref, ref]);
    if (!anc.ok) missing.push(cb);
  }
  if (missing.length) problems.push("These sub-mission branches are not merged into " + used + ": " + missing.join(", "));
  // Return the ref that was actually resolved (may be origin/<branch>) so the gate checks the same commit.
  return { ok: problems.length === 0, branch: ref, name: used, ref, problems };
}

// Default build command when the mission has none: the repo's own build script, if any.
export function defaultBuildCmd(repoPath, buildCmd) {
  if (buildCmd) return buildCmd;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoPath, "package.json"), "utf8"));
    if (pkg?.scripts?.build && fs.existsSync(path.join(repoPath, "node_modules"))) return "npm run build";
  } catch {}
  return null;
}

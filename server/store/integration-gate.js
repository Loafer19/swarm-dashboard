// Integration & Merge-Conflict Gate for Supervisor Missions.
// Non-destructive dry-run merge verification across worker git branches using
// `git merge-tree --write-tree` (git >= 2.38) with a safe temporary detached
// worktree fallback (also used when a buildCmd is requested).
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { buildAgentEnv } from "./agent-env.js";
import { redactPublic } from "./pr-review-comments.js";

const nowIso = () => new Date().toISOString();

function execGit(cwd, args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: { ...buildAgentEnv({ baseEnv: process.env }), GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === "number" ? err.code : (err ? 1 : 0),
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
      });
    });
  });
}

function execShell(cwd, command, timeoutMs = 120000) {
  return new Promise((resolve) => {
    execFile("sh", ["-lc", command], { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: buildAgentEnv({ baseEnv: process.env }) }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === "number" ? err.code : (err ? 1 : 0),
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
      });
    });
  });
}

function parseMergeTreeConflicts(stdout) {
  const files = new Set();
  for (const line of String(stdout || "").split(/\r?\n/)) {
    // Format: CONFLICT (content): Merge conflict in path/to/file
    const m1 = line.match(/CONFLICT \([^)]+\):.*?(?:Merge conflict in |in )(.+?)\s*$/i);
    if (m1 && m1[1]) {
      files.add(m1[1].trim());
      continue;
    }
    // Format: <mode> <oid> <stage>\t<path> (stage 1/2/3 indicates unmerged)
    const m2 = line.match(/^\d{6}\s+[0-9a-f]{40}\s+[123]\t(.+)$/);
    if (m2 && m2[1]) files.add(m2[1].trim());
  }
  return [...files];
}

async function supportsMergeTreeWriteTree(repoPath) {
  const v = await execGit(repoPath, ["--version"]);
  const m = v.stdout.match(/(\d+)\.(\d+)/);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 2 || (major === 2 && minor >= 38);
}

async function runWorktreeCheck({ repoPath, baseRef, branches, buildCmd }) {
  const tmpDir = path.join(os.tmpdir(), "swarm-gate-" + crypto.randomBytes(6).toString("hex"));
  const conflicts = [];
  let buildOk = null;
  let buildOutput = "";

  const add = await execGit(repoPath, ["worktree", "add", "--detach", tmpDir, baseRef]);
  if (!add.ok) {
    return {
      status: "failed",
      checkedAt: nowIso(),
      baseRef,
      branchesChecked: [...branches],
      conflicts: [],
      buildOk: false,
      summary: "Failed to create temp worktree: " + (add.stderr || add.stdout).trim().slice(0, 200),
    };
  }

  try {
    // Configure local identity inside temp worktree so git merge can commit cleanly in the detached worktree
    await execGit(tmpDir, ["config", "user.name", "Swarm Gate"]);
    await execGit(tmpDir, ["config", "user.email", "gate@swarm.local"]);

    for (const branch of branches) {
      const m = await execGit(tmpDir, ["merge", "--no-ff", "-m", "gate merge " + branch, branch]);
      if (!m.ok) {
        const u = await execGit(tmpDir, ["diff", "--name-only", "--diff-filter=U"]);
        const files = u.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        conflicts.push({
          branch,
          files: files.length ? files : ["(merge failed: " + (m.stderr || m.stdout).trim().slice(0, 120) + ")"],
        });
        await execGit(tmpDir, ["merge", "--abort"]);
      }
    }

    if (!conflicts.length && buildCmd) {
      const b = await execShell(tmpDir, buildCmd);
      buildOk = b.ok;
      buildOutput = redactPublic((b.stdout + "\n" + b.stderr).trim().slice(-1500));
    }
  } finally {
    await execGit(repoPath, ["worktree", "remove", "--force", tmpDir]);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  const status = conflicts.length ? "conflicts" : (buildOk === false ? "failed" : "passed");
  const summary = conflicts.length
    ? "Merge conflicts in " + conflicts.map((c) => c.branch + " (" + c.files.join(", ") + ")").join("; ")
    : buildOk === false
      ? "Branches merge cleanly, but buildCmd failed" + (buildOutput ? ": " + buildOutput.slice(-160) : "")
      : "Clean dry-run merge across " + branches.length + " branch" + (branches.length === 1 ? "" : "es") + (buildCmd ? " + build passed" : "");

  return {
    status,
    checkedAt: nowIso(),
    baseRef,
    branchesChecked: [...branches],
    conflicts,
    buildOk,
    summary: summary.slice(0, 400),
  };
}

export async function runIntegrationGate({
  repoPath = null,
  baseRef = "HEAD",
  branches = [],
  buildCmd = null,
  adapterMode = "local",
  simulate = null,
} = {}) {
  const checkedAt = nowIso();
  const cleanBranches = [...new Set((Array.isArray(branches) ? branches : []).map((b) => String(b || "").trim()).filter(Boolean))];

  if (simulate && typeof simulate === "object") {
    const conflicts = Array.isArray(simulate.conflicts) ? simulate.conflicts : [];
    const status = simulate.status || (conflicts.length ? "conflicts" : "passed");
    return {
      status,
      checkedAt,
      baseRef,
      branchesChecked: cleanBranches,
      conflicts,
      buildOk: simulate.buildOk !== undefined ? simulate.buildOk : status === "passed",
      summary: String(simulate.summary || (conflicts.length
        ? "Simulated conflicts in " + conflicts.map((c) => c.branch + " (" + (c.files || []).join(", ") + ")").join("; ")
        : "Simulated integration gate passed")).slice(0, 400),
    };
  }

  if (!repoPath || !cleanBranches.length) {
    if (adapterMode === "demo") {
      return {
        status: "passed",
        checkedAt,
        baseRef,
        branchesChecked: cleanBranches,
        conflicts: [],
        buildOk: true,
        summary: cleanBranches.length
          ? "Demo dry-run merge passed for " + cleanBranches.length + " branch(es)"
          : "Demo integration gate passed (no local git worktrees)",
      };
    }
    return {
      status: "skipped",
      checkedAt,
      baseRef,
      branchesChecked: [],
      conflicts: [],
      buildOk: null,
      reason: "No local git worktree branches to merge",
      summary: "Skipped: no local git worktree branches to merge",
    };
  }

  if (!fs.existsSync(repoPath)) {
    return {
      status: "skipped",
      checkedAt,
      baseRef,
      branchesChecked: cleanBranches,
      conflicts: [],
      buildOk: null,
      reason: "Repository path not found: " + repoPath,
      summary: "Skipped: repository path not found",
    };
  }

  const inside = await execGit(repoPath, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok) {
    return {
      status: "skipped",
      checkedAt,
      baseRef,
      branchesChecked: cleanBranches,
      conflicts: [],
      buildOk: null,
      reason: "Not a git repository",
      summary: "Skipped: target path is not a git repository",
    };
  }

  const resolvedBase = await execGit(repoPath, ["rev-parse", "--verify", baseRef]);
  const effectiveBase = resolvedBase.ok ? resolvedBase.stdout.trim() : "HEAD";

  // Verify which branches actually exist in git
  const validBranches = [];
  for (const b of cleanBranches) {
    const v = await execGit(repoPath, ["rev-parse", "--verify", b]);
    if (v.ok) validBranches.push(b);
  }
  if (!validBranches.length) {
    return {
      status: "skipped",
      checkedAt,
      baseRef,
      branchesChecked: [],
      conflicts: [],
      buildOk: null,
      reason: "No valid git branches found to merge",
      summary: "Skipped: no valid worker git branches found",
    };
  }

  // If buildCmd is requested or git < 2.38, use the non-destructive temporary worktree path
  const canMergeTree = await supportsMergeTreeWriteTree(repoPath);
  if (!canMergeTree || buildCmd) {
    return runWorktreeCheck({ repoPath, baseRef: effectiveBase, branches: validBranches, buildCmd });
  }

  const conflicts = [];
  // 1. Check each branch against baseRef
  for (const branch of validBranches) {
    const res = await execGit(repoPath, ["merge-tree", "--write-tree", effectiveBase, branch]);
    if (!res.ok) {
      const files = parseMergeTreeConflicts(res.stdout + "\n" + res.stderr);
      conflicts.push({
        branch,
        files: files.length ? files : ["(conflict against " + baseRef + ")"],
      });
    }
  }

  // 2. Check pairwise between worker branches using baseRef as merge-base
  for (let i = 0; i < validBranches.length; i++) {
    for (let j = i + 1; j < validBranches.length; j++) {
      const a = validBranches[i];
      const b = validBranches[j];
      const res = await execGit(repoPath, ["merge-tree", "--write-tree", "--merge-base=" + effectiveBase, a, b]);
      if (!res.ok) {
        const files = parseMergeTreeConflicts(res.stdout + "\n" + res.stderr);
        conflicts.push({
          branch: a + " ↔ " + b,
          branches: [a, b],
          files: files.length ? files : ["(pairwise conflict)"],
        });
      }
    }
  }

  const status = conflicts.length ? "conflicts" : "passed";
  const summary = conflicts.length
    ? "Merge conflicts detected: " + conflicts.map((c) => c.branch + " [" + c.files.join(", ") + "]").join("; ")
    : "Clean dry-run merge across " + validBranches.length + " branch" + (validBranches.length === 1 ? "" : "es") + " onto " + baseRef;

  return {
    status,
    checkedAt,
    baseRef,
    branchesChecked: validBranches,
    conflicts,
    buildOk: null,
    summary: summary.slice(0, 400),
  };
}

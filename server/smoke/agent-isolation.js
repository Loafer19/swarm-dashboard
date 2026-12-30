#!/usr/bin/env node
// Smoke test for PR feat/agent-isolation:
// 1. Env allowlist (hub secrets absent in spawned agent child process, allowlist + project.agentEnv + SWARM_AGENT_ENV_ALLOW present)
// 2. Mission archive flag (archived rows stay in sqlite, GET by id + archived filter + follow-up lineage work)
// 3. Repo binding per mission (two concurrent runs on different repos with the SAME agent use their own repos/worktrees)
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAgentEnv, sanitizeAgentEnvMap } from "../store/agent-env.js";

let passed = 0;
function check(name, cond) {
  assert.ok(cond, "FAILED: " + name);
  passed++;
  console.log("  [ok] " + name);
}

// ---------- 1. Unit checks on buildAgentEnv ----------
console.log("1) Unit checks: buildAgentEnv");
{
  const fakeHubEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/home/tester",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    HTTP_PROXY: "http://proxy:8080",
    GH_TOKEN: "ghp_test_token",
    XAI_API_KEY: "xai_test_key",
    EXTRA_SAFE_VAR: "hello-extra",
    UNLISTED_RANDOM: "should-not-pass",
    DASHBOARD_PASSWORD: "super-secret-password",
    SWARM_WORKER_TOKEN: "super-secret-worker-token",
    TELEGRAM_BOT_TOKEN: "123:telegram-secret",
    TELEGRAM_WEBHOOK_SECRET: "tg-webhook-secret",
    DATABASE_URL: "postgres://user:pass@host/db",
    PAPERCLIP_API_KEY: "pc-secret",
    SUPERVISOR_API_KEY: "sup-secret",
    DOKPLOY_API_TOKEN: "dokploy-secret",
    SWARM_AGENT_ENV_ALLOW: "EXTRA_SAFE_VAR,DASHBOARD_PASSWORD,SWARM_WORKER_TOKEN",
  };
  const out = buildAgentEnv({
    baseEnv: fakeHubEnv,
    projectEnv: { APP_MODE: "staging", DASHBOARD_PASSWORD: "hijack-attempt", SWARM_WORKER_TOKEN: "hijack2" },
    runEnv: { SWARM_RUN_ID: "run_1", SWARM_MISSION_ID: "msn_1" },
  });
  check("PATH preserved", out.PATH === "/usr/bin:/bin");
  check("HOME preserved", out.HOME === "/home/tester");
  check("LC_ALL preserved", out.LC_ALL === "en_US.UTF-8");
  check("HTTP_PROXY preserved", out.HTTP_PROXY === "http://proxy:8080");
  check("GH_TOKEN preserved", out.GH_TOKEN === "ghp_test_token");
  check("XAI_API_KEY preserved", out.XAI_API_KEY === "xai_test_key");
  check("SWARM_AGENT_ENV_ALLOW forwards safe var", out.EXTRA_SAFE_VAR === "hello-extra");
  check("project.agentEnv forwards non-secret var", out.APP_MODE === "staging");
  check("runEnv sets SWARM_RUN_ID", out.SWARM_RUN_ID === "run_1");
  check("unlisted var dropped", out.UNLISTED_RANDOM === undefined);
  check("DASHBOARD_PASSWORD blocked even if in allow + projectEnv", out.DASHBOARD_PASSWORD === undefined);
  check("SWARM_WORKER_TOKEN blocked even if in allow + projectEnv", out.SWARM_WORKER_TOKEN === undefined);
  check("TELEGRAM_BOT_TOKEN blocked", out.TELEGRAM_BOT_TOKEN === undefined);
  check("TELEGRAM_WEBHOOK_SECRET blocked", out.TELEGRAM_WEBHOOK_SECRET === undefined);
  check("DATABASE_URL blocked", out.DATABASE_URL === undefined);
  check("PAPERCLIP_API_KEY blocked", out.PAPERCLIP_API_KEY === undefined);
  check("SUPERVISOR_API_KEY blocked", out.SUPERVISOR_API_KEY === undefined);
  check("DOKPLOY_API_TOKEN blocked", out.DOKPLOY_API_TOKEN === undefined);
  check("GIT_TERMINAL_PROMPT=0 enforced", out.GIT_TERMINAL_PROMPT === "0");
  check("GH_PROMPT_DISABLED=1 enforced", out.GH_PROMPT_DISABLED === "1");
  const san = sanitizeAgentEnvMap({ GOOD_KEY: "1", "BAD-KEY": "2", DASHBOARD_PASSWORD: "3" });
  check("sanitizeAgentEnvMap keeps only safe valid keys", san.GOOD_KEY === "1" && !san["BAD-KEY"] && !san.DASHBOARD_PASSWORD);
}

// ---------- 2 & 3. End-to-end server test (archive + spawned child env + concurrent repo isolation) ----------
console.log("2) End-to-end hub server checks: archive + spawned child env + concurrent repo isolation");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-iso-"));
const dataDir = path.join(tmpDir, "data");
const repoAlpha = path.join(tmpDir, "repo-alpha");
const repoBeta = path.join(tmpDir, "repo-beta");
fs.mkdirSync(dataDir, { recursive: true });

function initGitRepo(dir, markerFile) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Smoke"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "smoke@local"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, markerFile), "marker=" + markerFile + "\n");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

initGitRepo(repoAlpha, "ALPHA.txt");
initGitRepo(repoBeta, "BETA.txt");

// Seed 65 finished missions. The last five are archived. None are evicted.
const seededMissions = [];
for (let i = 1; i <= 65; i++) {
  const id = "msn_seed_" + String(i).padStart(3, "0");
  const archived = i > 60;
  seededMissions.push({
    id,
    title: "Seeded Mission #" + i,
    goal: "Goal for seeded mission " + i,
    status: "done",
    archived,
    archivedAt: archived ? new Date(Date.now() - i * 60000).toISOString() : undefined,
    adapterMode: "local",
    createdAt: new Date(Date.now() - i * 60000).toISOString(),
    startedAt: new Date(Date.now() - i * 60000).toISOString(),
    finishedAt: new Date(Date.now() - i * 60000 + 5000).toISOString(),
    summary: "Summary for mission #" + i,
    lastSupervisorOutput: "## Report #" + i + "\n- Finding A\n- Finding B",
    workers: [],
    decisions: [],
    childMissionIds: [],
  });
}
fs.writeFileSync(path.join(dataDir, "missions.json"), JSON.stringify(seededMissions, null, 2));

// Probe script executed by custom localCli agent
const probeScript = path.join(tmpDir, "probe.mjs");
fs.writeFileSync(probeScript, `
import fs from "node:fs";
const out = {
  cwd: process.cwd(),
  hasAlpha: fs.existsSync("ALPHA.txt"),
  hasBeta: fs.existsSync("BETA.txt"),
  hasDashboardPassword: "DASHBOARD_PASSWORD" in process.env,
  hasWorkerToken: "SWARM_WORKER_TOKEN" in process.env,
  hasTelegramToken: "TELEGRAM_BOT_TOKEN" in process.env,
  hasDatabaseUrl: "DATABASE_URL" in process.env,
  hasSupervisorKey: "SUPERVISOR_API_KEY" in process.env,
  hasPath: Boolean(process.env.PATH),
  hasHome: Boolean(process.env.HOME),
  extraAllow: process.env.EXTRA_HUB_VAR || null,
  projectFlag: process.env.PROJECT_CUSTOM_FLAG || null,
  swarmMissionId: process.env.SWARM_MISSION_ID || null,
  swarmRunId: process.env.SWARM_RUN_ID || null,
};
console.log("PROBE_JSON:" + JSON.stringify(out));
`);

const PORT = 39100 + Math.floor(Math.random() * 500);
const BASE = "http://127.0.0.1:" + PORT;
const PASSWORD = "test-hub-secret-pass";

const srv = spawn(process.execPath, ["server/index.js"], {
  cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname), "../.."),
  env: {
    ...process.env,
    PORT: String(PORT),
    SWARM_DATA_DIR: dataDir,
    SWARM_ADAPTER: "local",
    SWARM_LOCAL_ENABLED: "1",
    DASHBOARD_PASSWORD: PASSWORD,
    SWARM_ALLOW_COMMAND_EXEC: "1",
    SWARM_WORKER_TOKEN: "secret-worker-tok",
    TELEGRAM_BOT_TOKEN: "123456:secret-tg",
    DATABASE_URL: "postgres://secret",
    SUPERVISOR_API_KEY: "secret-sup",
    EXTRA_HUB_VAR: "allowed-via-env",
    SWARM_AGENT_ENV_ALLOW: "EXTRA_HUB_VAR,DASHBOARD_PASSWORD",
    SWARM_PUBLIC_URL: BASE,
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let srvErr = "";
srv.stderr.on("data", (d) => { srvErr += String(d); });

async function waitHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE + "/api/health");
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Server did not start: " + srvErr);
}

try {
  await waitHealth();

  // Authenticate
  const loginRes = await fetch(BASE + "/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(loginRes.status, 200, "login failed");
  const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] || "";
  const api = async (p, opts = {}) => {
    const r = await fetch(BASE + p, {
      ...opts,
      headers: { "Content-Type": "application/json", Cookie: cookie, ...(opts.headers || {}) },
    });
    const body = await r.json().catch(() => ({}));
    return { status: r.status, body };
  };

  // --- Archive checks ---
  const listHot = await api("/api/missions");
  check("list returns active and archived missions", listHot.status === 200 && listHot.body.missions.length === 65);
  check("archivedCount is 5", listHot.body.archivedCount === 5);
  check("sixty missions stay active", listHot.body.missions.filter((m) => m.archived === false).length === 60);

  const listArch = await api("/api/missions?archived=only");
  check("archived=only returns 5 missions", listArch.status === 200 && listArch.body.missions.length === 5);
  check("archived mission marked archived=true", listArch.body.missions.every((m) => m.archived === true));

  const archivedId = "msn_seed_065";
  const getArch = await api("/api/missions/" + archivedId);
  check("GET archived mission by id returns 200", getArch.status === 200 && getArch.body.mission?.id === archivedId && getArch.body.mission?.archived === true);

  const archArts = await api("/api/missions/" + archivedId + "/artifacts");
  check("archived mission report artifact still resolves", archArts.status === 200 && archArts.body.artifacts?.some((a) => a.id === "rep_" + archivedId));

  // Follow-up mission from archived parent
  const followUp = await api("/api/missions", {
    method: "POST",
    body: JSON.stringify({
      title: "Follow-up from archived",
      goal: "Fix finding A from archived mission",
      parentMissionId: archivedId,
      followUp: true,
      inputArtifactIds: ["rep_" + archivedId],
      inputItems: ["Finding A"],
      adapterMode: "demo",
    }),
  });
  check("follow-up from archived parent succeeds", followUp.status === 200 && followUp.body.mission?.inputs?.parentMissionId === archivedId);
  if (followUp.body.mission?.id) {
    await api("/api/missions/" + followUp.body.mission.id + "/stop", { method: "POST", body: "{}" });
  }

  // --- Create project with agentEnv + two repos ---
  const projRes = await api("/api/projects", {
    method: "POST",
    body: JSON.stringify({
      name: "Isolation Project",
      repos: [
        { path: repoAlpha, slug: "test/alpha", baseBranch: "main", isDefault: true },
        { path: repoBeta, slug: "test/beta", baseBranch: "main", isDefault: false },
      ],
      agentEnv: { PROJECT_CUSTOM_FLAG: "from-project-settings", DASHBOARD_PASSWORD: "blocked" },
    }),
  });
  check("project created with agentEnv", projRes.status === 201 || projRes.status === 200);
  const projectId = projRes.body.project.id;
  check("project.agentEnv stripped blocked key", projRes.body.project.agentEnv.PROJECT_CUSTOM_FLAG === "from-project-settings" && !projRes.body.project.agentEnv.DASHBOARD_PASSWORD);

  // --- Create a single custom localCli agent pointing to repoAlpha by default ---
  const agentRes = await api("/api/local/agents", {
    method: "POST",
    body: JSON.stringify({
      name: "Shared Worker",
      role: "coder",
      cli: "custom",
      customCommand: process.execPath + " " + probeScript,
      repoPath: repoAlpha,
      baseBranch: "main",
    }),
  });
  check("local custom agent created", agentRes.status === 200 || agentRes.status === 201);
  const agentId = agentRes.body.agent?.id || agentRes.body.id;

  // Launch TWO concurrent runs using the SAME agent on DIFFERENT repos (repoAlpha vs repoBeta)
  const [taskA, taskB] = await Promise.all([
    api("/api/control/issues", {
      method: "POST",
      body: JSON.stringify({
        title: "Mission A task",
        description: "Check repo alpha",
        assigneeAgentId: agentId,
        wake: true,
        projectId,
        repoPath: repoAlpha,
        baseBranch: "main",
        missionId: "msn_concurrent_A",
      }),
    }),
    api("/api/control/issues", {
      method: "POST",
      body: JSON.stringify({
        title: "Mission B task",
        description: "Check repo beta",
        assigneeAgentId: agentId,
        wake: true,
        projectId,
        repoPath: repoBeta,
        baseBranch: "main",
        missionId: "msn_concurrent_B",
      }),
    }),
  ]);
  const runIdA = taskA.body.result?.runId || taskA.body.runId;
  const runIdB = taskB.body.result?.runId || taskB.body.runId;
  check("concurrent task A created", taskA.status === 200 && Boolean(runIdA));
  check("concurrent task B created", taskB.status === 200 && Boolean(runIdB));

  // Wait for both runs to settle and read their logs
  async function waitProbe(runId) {
    for (let i = 0; i < 60; i++) {
      const det = await api("/api/tasks/" + runId);
      const txt = String(det.body?.stdoutTail || det.body?.result || "");
      const idx = txt.indexOf("PROBE_JSON:");
      if (idx >= 0) {
        const line = txt.slice(idx + "PROBE_JSON:".length).split(/\r?\n/)[0];
        return JSON.parse(line);
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error("Timed out waiting for probe output on " + runId);
  }

  const [probeA, probeB] = await Promise.all([waitProbe(runIdA), waitProbe(runIdB)]);
  check("Run A executed in repo-alpha worktree with ALPHA.txt", probeA.cwd.includes("repo-alpha") && probeA.hasAlpha && !probeA.hasBeta);
  check("Run B executed in repo-beta worktree with BETA.txt", probeB.cwd.includes("repo-beta") && probeB.hasBeta && !probeB.hasAlpha);
  check("Child env has NO DASHBOARD_PASSWORD", !probeA.hasDashboardPassword && !probeB.hasDashboardPassword);
  check("Child env has NO SWARM_WORKER_TOKEN", !probeA.hasWorkerToken && !probeB.hasWorkerToken);
  check("Child env has NO TELEGRAM_BOT_TOKEN", !probeA.hasTelegramToken && !probeB.hasTelegramToken);
  check("Child env has NO DATABASE_URL", !probeA.hasDatabaseUrl && !probeB.hasDatabaseUrl);
  check("Child env has NO SUPERVISOR_API_KEY", !probeA.hasSupervisorKey && !probeB.hasSupervisorKey);
  check("Child env has PATH and HOME", probeA.hasPath && probeA.hasHome);
  check("Child env has SWARM_AGENT_ENV_ALLOW var", probeA.extraAllow === "allowed-via-env");
  check("Child env has project.agentEnv var", probeA.projectFlag === "from-project-settings");
  check("Child env has SWARM_MISSION_ID per run", probeA.swarmMissionId === "msn_concurrent_A" && probeB.swarmMissionId === "msn_concurrent_B");

  console.log("\nALL " + passed + " AGENT ISOLATION CHECKS PASSED");
} finally {
  srv.kill("SIGTERM");
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

#!/usr/bin/env node
// Worker self-check before review: shared checklist in prompts by role, tolerant parsing,
// single follow-up nudge, project toggle, reviewer hand-off. Uses a fake CLI, no real agents.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseSelfCheck, selfCheckApplies, needsNudge, workerSelfCheckBlock, fitSelfCheckPrompt } from "../../server/store/self-check.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let checks = 0;
const check = (name, cond) => { assert.ok(cond, name); checks++; console.log("  ok " + name); };

// ---------- parsing ----------
const good = "Done.\n\nSELF-CHECK\n- goal: pass — all criteria\n- scope: pass — 3 files\n- edge: pass — restart ok\n- security: n.a. — none\n- checks: pass — npm run build\n- config: n.a.\n- ui: n.a. — no UI";
let p = parseSelfCheck(good);
check("parse good block -> pass", p.status === "pass" && p.reported === 7 && p.failed === 0);
p = parseSelfCheck("## Self-Check\n| item | status | evidence |\n|---|---|---|\n| **Goal** | ✅ | x |\n| scope | PASS | y |\n| restart paths | ok | z |\n| security | n/a | |\n| tests | passed | t |\n| config: N.A. |\n| UI at 390px: fail — overflow |");
check("parse malformed/markdown table block", p.reported >= 6 && p.items.find((i) => i.id === "ui")?.status === "fail" && p.status === "fail");
p = parseSelfCheck('\`\`\`json\n{ "selfCheck": [ { "id": "goal", "status": "pass" }, { "item": "scope", "status": "passed" }, { "id": "edge", "status": "n.a." }, { "id": "security", "status": "na" }, { "id": "checks", "status": "ok" }, { "id": "config", "status": "n/a" }, { "id": "ui", "status": "n/a" } ] }\n\`\`\`');
check("parse JSON block", p.status === "pass" && p.reported === 7);
p = parseSelfCheck("Implemented everything. Tests pass.");
check("parse missing block", p.status === "missing" && needsNudge(p));
p = parseSelfCheck("SELF-CHECK\n- goal: pass — ok\n- scope: pass — ok");
check("parse partial block -> incomplete, needs nudge", p.status === "incomplete" && needsNudge(p));
p = parseSelfCheck(good.replace("- edge: pass — restart ok", "- edge: fail — restart drops state"));
check("parse block with fail", p.status === "fail" && p.failed === 1 && needsNudge(p));

{
  const template = workerSelfCheckBlock().split("\nSELF-CHECK\n");
  const echoed = "SELF-CHECK\n" + template[1];
  for (const text of [
    echoed,
    echoed.replaceAll("pass|fail|n.a.", "pass | fail | n.a."),
    echoed.replaceAll("pass|fail|n.a.", "pass/fail"),
    echoed.replaceAll("pass|fail|n.a.", "pass or fail"),
    "SELF-CHECK\n| goal | pass|fail|n.a. | evidence |\n| scope | pass | fail |",
  ]) {
    const parsed = parseSelfCheck(text);
    check("unfilled template is not a self-check result", parsed.status === "missing" && needsNudge(parsed));
  }
  const mixed = parseSelfCheck(echoed.replace("- goal: pass|fail|n.a. — evidence", "- goal: pass — done"));
  check("only the filled template item is recorded", mixed.status === "incomplete" && mixed.reported === 1 && needsNudge(mixed));
  const piped = parseSelfCheck("SELF-CHECK\n- goal: pass | evidence\n- scope: fail | deploy or build failed");
  check("pipe-separated evidence remains valid", piped.reported === 2);
  for (const cap of [8000, 18000]) {
    const block = workerSelfCheckBlock();
    const fitted = fitSelfCheckPrompt("long task ".repeat(3000), block, "FOOTER", cap);
    check("long prompt keeps checklist and footer within " + cap, fitted.length <= cap && fitted.includes(block) && fitted.endsWith("FOOTER"));
  }
  check("short prompt is unchanged", fitSelfCheckPrompt("body", "check", "footer", 100) === "body\n\ncheck\nfooter");
}

// ---------- applicability ----------
check("coder applies", selfCheckApplies({ role: "coder", title: "Implement API", prompt: "Add endpoint" }));
check("reviewer skipped", !selfCheckApplies({ role: "reviewer", title: "Review" }));
check("researcher skipped", !selfCheckApplies({ role: "researcher", title: "Research" }));
check("qa skipped", !selfCheckApplies({ role: "qa", title: "QA" }));
check("report-only coder skipped", !selfCheckApplies({ role: "coder", title: "Analyze project", prompt: "Analyze the project and write a report" }, { title: "Analyze" }));

// ---------- live server with fake CLI ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-selfcheck-"));
const dataDir = path.join(tmp, "data");
const repo = path.join(tmp, "repo");
const fakeDir = path.join(tmp, "fake");
for (const d of [dataDir, repo, fakeDir]) fs.mkdirSync(d, { recursive: true });
const git = (...a) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
git("init", "-b", "main"); git("config", "user.name", "Smoke"); git("config", "user.email", "smoke@local");
fs.writeFileSync(path.join(repo, "README.md"), "x\n"); git("add", "."); git("commit", "-m", "init");

const PORT = 40200 + Math.floor(Math.random() * 400);
const BASE = "http://127.0.0.1:" + PORT;
const PASSWORD = "selfcheck-smoke-pass";
const srv = spawn(process.execPath, ["server/index.js"], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), SWARM_DATA_DIR: dataDir, SWARM_ADAPTER: "local", SWARM_LOCAL_ENABLED: "1", DASHBOARD_PASSWORD: PASSWORD, SWARM_ALLOW_COMMAND_EXEC: "1", FAKE_DIR: fakeDir, SWARM_AGENT_ENV_ALLOW: "FAKE_DIR", TELEGRAM_BOT_TOKEN: "", SUPERVISOR_API_KEY: "" },
  stdio: ["ignore", "pipe", "pipe"],
});
let srvErr = "";
srv.stderr.on("data", (d) => { srvErr += String(d); });
srv.stdout.on("data", () => {});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitHealth() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(BASE + "/api/health"); if (r.ok) return; } catch {}
    await sleep(150);
  }
  throw new Error("server did not start: " + srvErr);
}
const setCtl = (c) => fs.writeFileSync(path.join(fakeDir, "ctl.json"), JSON.stringify(c));
const calls = () => { try { return fs.readFileSync(path.join(fakeDir, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

let failed = false;
try {
  await waitHealth();
  const login = await fetch(BASE + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(login.status, 200, "login");
  const cookie = login.headers.get("set-cookie")?.split(";")[0] || "";
  const api = async (pth, opts = {}) => {
    const r = await fetch(BASE + pth, { ...opts, headers: { "Content-Type": "application/json", Cookie: cookie } });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const cmd = process.execPath + " " + path.join(root, "scripts/smoke/fixtures/self-check-fake-cli.mjs");
  const mkAgent = async (name, role) => {
    const r = await api("/api/local/agents", { method: "POST", body: JSON.stringify({ name, role, cli: "custom", customCommand: cmd, repoPath: repo, baseBranch: "main" }) });
    const id = r.body.agent?.id || r.body.id;
    assert.ok(id, "agent " + name + " created: " + JSON.stringify(r.body));
    return id;
  };
  const sup = await mkAgent("Supervisor", "supervisor");
  const coder = await mkAgent("Coder", "coder");
  const reviewer = await mkAgent("Reviewer", "reviewer");

  for (let i = 0; i < 40; i++) {
    const st = await api("/api/state");
    if (((st.body || {}).agents || []).length >= 3) break;
    await sleep(250);
  }
  const proj = await api("/api/projects", { method: "POST", body: JSON.stringify({ name: "SelfCheck A", repos: [{ path: repo, slug: "smoke/repo", baseBranch: "main", isDefault: true }] }) });
  const projectId = proj.body.project?.id;
  assert.ok(projectId, "project created");
  check("project selfCheck defaults on", proj.body.project.selfCheck === true);

  async function runMission(title) {
    const before = calls().length;
    const r = await api("/api/missions", { method: "POST", body: JSON.stringify({
      title, goal: "Implement the feature and open a PR", adapterMode: "local", supervisorAgentId: sup,
      workerAgentIds: [coder, reviewer], projectIds: [projectId], repoPath: repo, maxWorkers: 3, maxCycles: 12,
      requireHumanApproval: true, autonomyPolicy: "co_pilot",
    }) });
    const id = r.body.mission?.id;
    assert.ok(id, "mission created: " + JSON.stringify(r.body).slice(0, 300));
    let m = null;
    for (let i = 0; i < 120; i++) {
      await sleep(500);
      m = (await api("/api/missions/" + id)).body.mission;
      const ws = m?.workers || [];
      if (ws.some((w) => w.role === "reviewer" && ["succeeded", "failed"].includes(w.status))) break;
      if (["done", "failed", "stopped"].includes(m?.status)) break;
    }
    await sleep(500);
    m = (await api("/api/missions/" + id)).body.mission;
    await api("/api/missions/" + id + "/stop", { method: "POST", body: "{}" });
    return { m, calls: calls().slice(before) };
  }
  const coderOf = (m) => (m.workers || []).find((x) => x.role !== "reviewer");

  // 1. Missing block -> exactly one nudge, still missing -> review anyway
  setCtl({ worker: "missing", afterNudge: "missing" });
  let { m, calls: c } = await runMission("Self-check missing");
  let w = coderOf(m);
  check("missing: coder prompt includes checklist", c.some((x) => x.kind === "worker" && x.prompt.includes("SELF-CHECK BEFORE YOU FINISH")));
  check("missing: exactly one follow-up nudge", c.filter((x) => x.kind === "nudge").length === 1);
  check("missing: nudge runs in the same worktree", (() => { const a = c.find((x) => x.kind === "worker"); const b = c.find((x) => x.kind === "nudge"); return a && b && a.cwd === b.cwd; })());
  check("missing: stored as missing", w?.selfCheck?.status === "missing" && w?.selfCheck?.nudged === true);
  const rev = c.find((x) => x.kind === "reviewer");
  check("missing: reviewer still ran (no block)", Boolean(rev));
  check("missing: reviewer prompt has checklist + claims", Boolean(rev) && rev.prompt.includes("REVIEW CHECKLIST") && rev.prompt.includes("WORKER SELF-CHECK CLAIMS") && rev.prompt.includes("NOT proof"));
  check("missing: reviewer prompt has no worker block instruction", Boolean(rev) && !rev.prompt.includes("SELF-CHECK BEFORE YOU FINISH"));

  // 2. Fail then fixed after nudge
  setCtl({ worker: "fail", afterNudge: "good", distinctReports: true });
  ({ m, calls: c } = await runMission("Self-check fail then fix"));
  w = coderOf(m);
  check("fail: one nudge", c.filter((x) => x.kind === "nudge").length === 1);
  check("fail: nudge names failing item", c.some((x) => x.kind === "nudge" && x.prompt.includes("edge=fail")));
  check("follow-up preserves original implementation report", String(w?.output || "").includes("Original implementation report") && String(w?.output || "").includes("Follow-up correction report"));
  check("fail->good: stored pass after follow-up", w?.selfCheck?.status === "pass" && w?.selfCheck?.nudged === true);
  const rev2 = c.find((x) => x.kind === "reviewer");
  check("reviewer sees pass claims", Boolean(rev2) && /edge: pass/.test(rev2.prompt));

  // 3. Good block -> no nudge
  setCtl({ worker: "good" });
  ({ m, calls: c } = await runMission("Self-check good"));
  w = coderOf(m);
  check("good: no nudge", c.filter((x) => x.kind === "nudge").length === 0);
  check("good: stored pass", w?.selfCheck?.status === "pass" && w?.selfCheck?.nudged === false);

  // 4. Still failing after nudge -> no second nudge, review proceeds
  setCtl({ worker: "fail", afterNudge: "fail" });
  ({ m, calls: c } = await runMission("Self-check fail twice"));
  w = coderOf(m);
  check("fail twice: still only one nudge", c.filter((x) => x.kind === "nudge").length === 1);
  check("fail twice: stored fail, reviewer ran", w?.selfCheck?.status === "fail" && c.some((x) => x.kind === "reviewer"));

  // 5. Researcher worker skipped
  setCtl({ worker: "missing", workerRole: "researcher", workerTitle: "Research options", workerPrompt: "Research options and report" });
  ({ m, calls: c } = await runMission("Self-check researcher"));
  check("researcher: prompt has no checklist", c.some((x) => x.kind === "worker") && !c.some((x) => x.kind === "worker" && x.prompt.includes("SELF-CHECK BEFORE YOU FINISH")));
  check("researcher: no nudge", c.filter((x) => x.kind === "nudge").length === 0);

  // 6. Toggle off
  const off = await api("/api/projects/" + projectId, { method: "PUT", body: JSON.stringify({ selfCheck: false }) });
  check("project selfCheck can be turned off", off.body.project?.selfCheck === false);
  setCtl({ worker: "missing" });
  ({ m, calls: c } = await runMission("Self-check off"));
  w = coderOf(m);
  check("off: coder prompt has no checklist", c.some((x) => x.kind === "worker") && !c.some((x) => x.kind === "worker" && x.prompt.includes("SELF-CHECK BEFORE YOU FINISH")));
  check("off: no nudge and nothing stored", c.filter((x) => x.kind === "nudge").length === 0 && !w?.selfCheck);
  check("off: reviewer prompt has no checklist", !c.some((x) => x.kind === "reviewer" && x.prompt.includes("REVIEW CHECKLIST")));

  console.log("self-check smoke: " + checks + " checks passed");
} catch (e) {
  failed = true;
  console.error("FAIL", e && e.stack || e);
  console.error(srvErr.slice(-3000));
  try { console.error(JSON.stringify(calls(), null, 1).slice(-6000)); } catch {}
} finally {
  srv.kill("SIGTERM");
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);

#!/usr/bin/env node
// Smoke test for PR feat/pipeline-mission-steps:
// - Built-in template "Analyze -> Approve -> Fix -> Review"
// - Step types: task (backward compat), mission (launches real mission + tracks outputs), gate (human approval + report link)
// - Multi-source inputs by reference (review receives both analyze + fix reports; run token can read both!)
// - Pipeline budget = sum of step costs; each mission step gets min(stepCap, remaining)
// - Stop/cancel pipeline stops running mission steps
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let passed = 0;
function check(name, cond, detail = "") {
  assert.ok(cond, "FAILED: " + name + (detail ? " (" + detail + ")" : ""));
  passed++;
  console.log("  [ok] " + name);
}

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-pb-smoke-"));
const PORT = 39700 + Math.floor(Math.random() * 200);
const BASE = "http://127.0.0.1:" + PORT;
const PASSWORD = "pb-smoke-password";

const srv = spawn(process.execPath, ["server/index.js"], {
  cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname), "../.."),
  env: {
    ...process.env,
    PORT: String(PORT),
    SWARM_DATA_DIR: DATA,
    SWARM_FORCE_DEMO: "1",
    PLAYBOOK_DEMO_SCALE: "0.03",
    DASHBOARD_PASSWORD: PASSWORD,
    SWARM_PUBLIC_URL: BASE,
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let srvErr = "";
srv.stderr.on("data", (d) => { srvErr += String(d); });

async function waitHealth() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE + "/api/health"); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Server did not start: " + srvErr);
}

try {
  await waitHealth();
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

  // 1. Check built-in template
  const listRes = await api("/api/playbooks");
  const tpl = (listRes.body.playbooks || []).find((p) => p.id === "pb-analyze-approve-fix-review");
  check("template Analyze -> Approve -> Fix -> Review exists", Boolean(tpl));
  check("template has 4 steps (mission, gate, mission, mission)",
    tpl.steps.length === 4 && tpl.steps[0].type === "mission" && tpl.steps[1].type === "gate" && tpl.steps[2].type === "mission" && tpl.steps[3].type === "mission");

  // 2. Legacy task-only playbook still works
  const legacyRes = await api("/api/playbooks", {
    method: "POST",
    body: JSON.stringify({
      name: "Legacy Task Pipeline",
      budgetCapUsd: 10,
      approveBeforePush: false,
      steps: [
        { id: "s1", label: "Planner", promptTemplate: "{{task}}" },
        { id: "s2", label: "Coder", promptTemplate: "{{prev_output}}", dependsOn: ["s1"] },
      ],
    }),
  });
  check("legacy playbook created with default type=task", legacyRes.status === 201 && legacyRes.body.playbook.steps.every((s) => s.type === "task"));
  const legacyRun = await api("/api/playbooks/" + legacyRes.body.playbook.id + "/run", {
    method: "POST",
    body: JSON.stringify({ task: "Verify backward compatibility" }),
  });
  check("legacy playbook run started", legacyRun.status === 201);

  async function waitRun(runId, pred, timeoutMs = 45000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const r = await api("/api/playbook-runs?limit=40");
      const found = (r.body.runs || []).find((x) => x.id === runId);
      if (found && pred(found)) return found;
      await new Promise((res) => setTimeout(res, 250));
    }
    const r = await api("/api/playbook-runs?limit=40");
    const found = (r.body.runs || []).find((x) => x.id === runId);
    throw new Error("Timed out waiting for run " + runId + "; last status=" + found?.status + " steps=" + JSON.stringify(found?.steps?.map((s) => [s.id, s.status, s.missionStatus])));
  }

  const legacyDone = await waitRun(legacyRun.body.run.id, (r) => r.status === "done", 20000);
  check("legacy playbook completed cleanly", legacyDone.status === "done");

  // 3. Run Analyze -> Approve -> Fix -> Review with projectId
  const startRes = await api("/api/playbooks/pb-analyze-approve-fix-review/run", {
    method: "POST",
    body: JSON.stringify({
      task: "Audit auth middleware and fix edge cases",
      projectId: "proj-swarm-dashboard",
      budgetCapUsd: 25,
    }),
  });
  check("mission-step pipeline started", startRes.status === 201 && startRes.body.run.projectId === "proj-swarm-dashboard");
  const runId = startRes.body.run.id;

  // Wait until human gate is armed (Analyze mission done -> Approve waiting_gate)
  const atGate = await waitRun(runId, (r) => r.steps.find((s) => s.id === "approve")?.status === "waiting_gate", 45000);
  const analyzeStep = atGate.steps.find((s) => s.id === "analyze");
  const approveStep = atGate.steps.find((s) => s.id === "approve");
  check("Analyze step succeeded with missionId and Report artifact",
    analyzeStep.status === "succeeded" && Boolean(analyzeStep.missionId) && analyzeStep.outputs?.reportArtifactId === "rep_" + analyzeStep.missionId);
  check("Human gate armed with reportLink to Analyze mission",
    approveStep.status === "waiting_gate" && approveStep.gateContext?.reportLinks?.[0]?.missionId === analyzeStep.missionId);

  // Check Analyze mission budget cap = min(5, 25) = 5
  const analyzeMission = (await api("/api/missions/" + analyzeStep.missionId)).body.mission;
  check("Analyze mission received min(stepCap=5, remaining=25)=5 and pipelineRunId",
    analyzeMission.budgetCapUsd === 5 && analyzeMission.pipelineRunId === runId && analyzeMission.pipelineStepId === "analyze");

  // Approve human gate -> Fix -> Review -> Done
  const apprRes = await api("/api/playbook-runs/" + runId + "/approve", {
    method: "POST",
    body: JSON.stringify({ stepId: "approve", note: "Looks good, proceed with Fix" }),
  });
  check("Human gate approved via API", apprRes.status === 200);

  const doneRun = await waitRun(runId, (r) => r.status === "done", 60000);
  const fixStep = doneRun.steps.find((s) => s.id === "fix");
  const reviewStep = doneRun.steps.find((s) => s.id === "review");
  check("Fix step succeeded with missionId", fixStep.status === "succeeded" && Boolean(fixStep.missionId));
  check("Review step succeeded with missionId", reviewStep.status === "succeeded" && Boolean(reviewStep.missionId));

  // Verify multi-source inputs on Review mission (BOTH analyze and fix reports!)
  const reviewMission = (await api("/api/missions/" + reviewStep.missionId)).body.mission;
  const reviewInputIds = reviewMission.inputs?.artifactIds || [];
  check("Review mission received BOTH analyze and fix report artifacts by reference",
    reviewInputIds.includes("rep_" + analyzeStep.missionId) && reviewInputIds.includes("rep_" + fixStep.missionId),
    JSON.stringify(reviewInputIds));

  // Verify run token for Review mission can read BOTH upstream artifacts via HTTP
  process.env.DASHBOARD_PASSWORD = PASSWORD;
  const { mintMemoryReadToken } = await import("../store/memory-token.js");
  const revToken = mintMemoryReadToken({ missionId: reviewStep.missionId, role: "reviewer", kind: "worker" });
  const [readAna, readFix] = await Promise.all([
    fetch(BASE + "/api/artifacts/rep_" + analyzeStep.missionId, { headers: { Authorization: "Bearer " + revToken } }),
    fetch(BASE + "/api/artifacts/rep_" + fixStep.missionId, { headers: { Authorization: "Bearer " + revToken } }),
  ]);
  check("Review run token can GET Analyze report artifact (200)", readAna.status === 200, "status=" + readAna.status);
  check("Review run token can GET Fix report artifact (200)", readFix.status === 200, "status=" + readFix.status);

  // Verify pipeline cost = sum of step costs
  const stepSum = Math.round(doneRun.steps.reduce((a, s) => a + (s.costUsd || 0), 0) * 10000) / 10000;
  check("Pipeline cost equals sum of step costs", Math.abs((doneRun.costUsd || 0) - stepSum) < 0.001, doneRun.costUsd + " vs " + stepSum);

  // 4. Stop/cancel pipeline stops running mission step
  const run2Res = await api("/api/playbooks/pb-analyze-approve-fix-review/run", {
    method: "POST",
    body: JSON.stringify({ task: "Test pipeline stop propagation", projectId: "proj-swarm-dashboard" }),
  });
  const run2Id = run2Res.body.run.id;
  const run2Running = await waitRun(run2Id, (r) => Boolean(r.steps.find((s) => s.id === "analyze")?.missionId), 10000);
  const childMissionId = run2Running.steps.find((s) => s.id === "analyze").missionId;
  const stopRes = await api("/api/playbook-runs/" + run2Id + "/stop", { method: "POST", body: "{}" });
  check("Pipeline stop succeeded", stopRes.status === 200 && stopRes.body.run.status === "stopped");
  const childAfter = (await api("/api/missions/" + childMissionId)).body.mission;
  check("Stopping pipeline stopped the running child mission", childAfter.status === "stopped" || childAfter.status === "cancelled", "status=" + childAfter.status);

  console.log("\nALL " + passed + " PIPELINE MISSION-STEP CHECKS PASSED");
} finally {
  srv.kill("SIGTERM");
  fs.rmSync(DATA, { recursive: true, force: true });
}

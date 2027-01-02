#!/usr/bin/env node
import vm from "node:vm";
import { childrenState } from "../../server/store/sub-mission-rollup.js";
// A rollup parent must keep waiting while sub-missions run, and approval of a no-progress
// escalation must not finish it before the integrator has run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const phase = process.argv[2];

if (!phase) {

// Exercise the live repetition detector directly.
{
  const source = fs.readFileSync(new URL("../../server/store/missions.js", import.meta.url), "utf8");
  const start = source.indexOf("  function rollupWaitingOnWork(m)");
  const end = source.indexOf("  async function dispatchSupervisorTurn(m)");
  assert.ok(start >= 0 && end > start, "repetition detector found");
  let all = [];
  const detect = vm.runInNewContext(
    source.slice(start, end) + "; maybeEscalateRepetition",
    {
      childrenState,
      rollupMissions: () => all,
      REPETITION_CYCLE_LIMIT: 3,
      isActiveWorker: (w) => w.status === "running",
      missionPrUrl: () => null,
      recordDecision() {},
      escalateToHuman(m) { m.status = "waiting_human"; m.escalation = {}; },
    }
  );
  const makeParent = () => ({ id: "p", rollupParent: true, childMissionIds: ["c"], status: "running", workers: [], integration: { status: "waiting_children" }, _repetition: { sig: "same", stagnantCycles: 5 } });
  const parent = makeParent();
  const child = { id: "c", parentMissionId: "p", status: "running" };
  all = [parent, child];
  assert.equal(detect(parent), false, "waiting for children is not a stall");
  child.status = "done";
  parent.integration.status = "running";
  parent._repetition.stagnantCycles = 5;
  assert.equal(detect(parent), false, "running integration is not a stall");
  parent.integration.status = "failed";
  parent._repetition.stagnantCycles = 5;
  assert.equal(detect(parent), true, "a truly stalled parent still escalates");
  const plain = { id: "plain", status: "running", workers: [], _repetition: { sig: "same", stagnantCycles: 5 } };
  assert.equal(detect(plain), true, "ordinary stalled missions still escalate");
}


  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rollup-waiting-"));
  try {
    const dir = path.join(tmp, "run");
    fs.mkdirSync(dir);
    for (const p of ["setup", "plain", "approve", "approve", "approve-done", "late-child"]) {
      const r = spawnSync(process.execPath, [self, p], {
        env: { ...process.env, SWARM_DATA_DIR: p === "plain" ? path.join(tmp, "plain") : dir },
        encoding: "utf8",
        timeout: 30000,
      });
      if (r.status !== 0) {
        process.stderr.write(r.stdout + r.stderr);
        throw new Error("rollup waiting test failed in " + p);
      }
    }
    console.log("rollup-parent-waiting smoke passed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
} else {
  fs.mkdirSync(process.env.SWARM_DATA_DIR, { recursive: true });
  const { createMissions } = await import("../../server/store/missions.js");
  const { readJson, writeJson } = await import("../../server/store/data-dir.js");
  const { openDatabase } = await import("../../server/store/db.js");
  openDatabase();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const make = () => createMissions({ memory: { state: { agents: [
    { id: "agt_570f2c064408", name: "Architect", role: "architect" },
    { id: "agt_3c221addb2a6", name: "Backend", role: "backend" },
  ], runs: [] }, sendAll() {} } });

  if (phase === "setup") {
    const eng = make();
    const p = eng.create({ title: "Parent", goal: "Build X and open a draft PR", adapterMode: "demo", baseRef: "origin/main", budgetCapUsd: 10, maxCycles: 30 });
    await eng.applyAction(p.id, { type: "spawn_sub_mission", domain: "backend", title: "BE" });
    await eng.applyAction(p.id, { type: "spawn_sub_mission", domain: "frontend", title: "FE" });
    const all = readJson("missions.json", []);
    writeJson("fixture.json", all);
    process.exit(0);
  }

  if (phase === "plain") {
    const e0 = make();
    const p = e0.create({ title: "Plain", goal: "Plain mission", adapterMode: "demo", maxCycles: 30 });
    const all = readJson("missions.json", []);
    const m = all.find((x) => x.id === p.id);
    m.status = "waiting_human";
    m.escalation = { kind: "no_progress", question: "?", reason: "?", requestedAt: new Date().toISOString(), resolvedAt: null };
    m._pendingCompleteSummary = "Completed after no-progress check (approved by owner).";
    writeJson("missions.json", all);
    const eng = make();
    eng.approve(p.id);
    assert.equal(eng.get(p.id).status, "done", "ordinary missions still complete on approval");
    process.exit(0);
  }

  const all = readJson("fixture.json", []);
  const parent = all.find((m) => m.rollupParent);
  const kids = all.filter((m) => m.parentMissionId === parent.id);
  assert.equal(kids.length, 2);
  parent.status = "running";
  parent.cycle = 3;
  parent.workers = [];
  parent._needsDecision = true;
  kids[0].status = "done";
  kids[0].summary = "Backend done";
  kids[1].status = "waiting_human";
  kids[1].workers = [];
  parent._repetition = { sig: "", stagnantCycles: 5 };

  const marker = path.join(process.env.SWARM_DATA_DIR, "approved-once");
  const escalate = () => {
    parent.status = "waiting_human";
    parent.escalation = { kind: "no_progress", question: "Approve to complete?", reason: "Repeated supervisor cycles without progress", requestedAt: new Date().toISOString(), resolvedAt: null };
    parent._pendingCompleteSummary = "Completed after no-progress check (approved by owner).";
  };

  if (phase === "approve" && !fs.existsSync(marker)) {
    fs.writeFileSync(marker, "1");
    parent._repetition = null;
    writeJson("missions.json", all);
    const eng = make();
    for (let i = 0; i < 6; i++) {
      eng.nudge(parent.id, "status " + i);
      await eng.tick();
      await sleep(100);
      const v = eng.get(parent.id);
      assert.notEqual(v.escalation?.kind && !v.escalation.resolvedAt ? v.escalation.kind : null, "no_progress", "no no-progress escalation while a child is active");
      assert.equal(v.decisions.some((d) => d.action === "repetition_detected"), false);
    }
    process.exit(0);
  }

  if (phase === "approve") escalate();
  if (phase === "approve-done") {
    kids[1].status = "done";
    escalate();
  }
  if (phase === "late-child") { kids[1].status = "running"; escalate(); }
  writeJson("missions.json", all);
  const eng = make();

  if (phase === "approve") {
    eng.approve(parent.id, "keep waiting");
    const v = eng.get(parent.id);
    assert.equal(v.status, "running", "approval keeps the parent running");
    assert.equal(v.integration?.status, "waiting_children");
    assert.equal(v.workers.filter((w) => w.integrator).length, 0);
  } else if (phase === "approve-done") {
    eng.approve(parent.id);
    const v = eng.get(parent.id);
    assert.equal(v.status, "running", "approval does not skip integration");
    assert.equal(v.workers.filter((w) => w.integrator).length, 1, "integrator starts if all children already finished");
  } else if (phase === "late-child") {
    await eng.applyAction(kids[1].id, { type: "complete", summary: "frontend done" });
    assert.equal(eng.get(kids[1].id).status, "done");
    assert.equal(eng.get(kids[1].id).prUrl || null, null);
    await sleep(100);
    const v = eng.get(parent.id);
    assert.equal(v.status, "running", "parent resumes when the last child finishes");
    assert.equal(v.workers.filter((w) => w.integrator).length, 1, "last child starts the integrator");
  }
  process.exit(0);
}

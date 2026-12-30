#!/usr/bin/env node
// Playbook coder and reviewer steps use the files actually changed by coder steps.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ownDir = process.argv[2] ? null : fs.mkdtempSync(path.join(os.tmpdir(), "memory-checks-playbooks-"));
if (ownDir) {
  process.env.SWARM_DATA_DIR = ownDir;
  process.on("exit", () => fs.rmSync(ownDir, { recursive: true, force: true }));
} else process.env.SWARM_DATA_DIR = process.argv[2];
delete process.env.DATABASE_URL;
process.env.SWARM_FORCE_DEMO = "0";
process.env.SWARM_ADAPTER = "local";

const adapter = {
  id: "local",
  runs: [],
  tasks: [],
  diffs: new Map(),
  async createTask({ title, description }) {
    const n = this.tasks.length + 1;
    const run = { id: "run_" + n, issueId: "issue_" + n, status: "running", title, description, createdAt: new Date().toISOString() };
    this.runs.push(run);
    this.tasks.push(run);
    return { id: run.issueId, identifier: "T-" + n, runId: run.id };
  },
  peekRuns() { return this.runs; },
  async getRunLog(id) { return [{ message: this.runs.find((r) => r.id === id)?.output || "" }]; },
  async getRunDiff(id) {
    const files = this.diffs.get(id);
    if (files instanceof Error) throw files;
    return { diffSummary: files ? { changedFiles: files } : null };
  },
  async steerAgent(_agentId, message, { issueId } = {}) {
    const original = this.runs.find((r) => r.issueId === issueId);
    const n = this.tasks.length + 1;
    const run = { id: "run_" + n, issueId, status: "running", title: original.title, description: message, nudge: true, createdAt: new Date().toISOString() };
    this.runs.push(run);
    this.tasks.push(run);
    return { runId: run.id };
  },
  async stopRun() {},
};

const { openDatabase } = await import("../../server/store/db.js");
openDatabase();
const { createMemoryScopes } = await import("../../server/store/memory-scopes.js");
const { createPlaybooks } = await import("../../server/store/playbooks.js");
const { DEFAULT_CHECKS } = await import("../../server/store/memory-checks.js");

const scopes = createMemoryScopes();
const custom = scopes.appendItem("handbook-coder", { type: "check", key: "note", text: "UI contrast fails on dark buttons" });
assert.equal(custom.checkId, "ui-contrast-fails-on");
const domain = scopes.appendItem("domain-ui", { type: "check", key: "focus-visible", text: "Keyboard focus remains visible" });
const otherDomain = scopes.appendItem("domain-qa", { type: "check", key: "test-data-clean", text: "Tests clean up generated data" });

const baseIds = [...DEFAULT_CHECKS.map((d) => d.id), custom.checkId];
const report = (ids) => "Done.\nSELF-CHECK\n" + ids.map((id) => "- " + id + ": pass — ok").join("\n");

const memory = { state: { agents: [{ id: "agent-1", name: "Coder", role: "coder", status: "idle" }], runs: [], issues: [] }, sendAll() {} };
const { initRegistry } = await import("../../server/adapters/registry.js");
initRegistry({ demoStore: memory, memory }).local = adapter;
const engine = createPlaybooks({ memory, refresh() {} });
engine.setMemoryScopes(scopes);

const pb = engine.create({
  name: "Domain checks",
  steps: [
    { id: "code", label: "Coder", promptTemplate: "Implement the requested change." },
    { id: "audit", label: "Analyst", promptTemplate: "Summarize the result.", dependsOn: ["code"] },
    { id: "review", label: "Reviewer", promptTemplate: "Review the result.", dependsOn: ["audit"] },
  ],
});

async function waitFor(fn, name) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  const runs = engine.listRuns().runs;
  throw new Error("Timed out waiting for " + name + "\n" + JSON.stringify(runs.map((r) => ({ status: r.status, error: r.error, steps: r.steps?.map((s) => ({ label: s.label, status: s.status, error: s.error })) }))));
}
const taskFor = (runId, label, nudge = false) => [...adapter.tasks].reverse().find((t) =>
  (t.description.includes(runId) || (nudge && t.nudge)) && t.title.includes(" " + label + "]") && Boolean(t.nudge) === nudge);
function finish(task, output, files) {
  task.output = output;
  if (files !== undefined) adapter.diffs.set(task.id, files);
  task.status = "succeeded";
}
let checks = 0;
const check = (name, cond) => { assert.ok(cond, name); checks++; console.log("  ok " + name); };
const required = (prompt, id) => new RegExp("^\\d+\\. " + id + " — ", "m").test(prompt.split("DOMAIN CHECKS")[0]);

async function scenario(files) {
  const started = engine.start(pb.id, { task: "Make the change" });
  const coder = await waitFor(() => taskFor(started.id, "Coder"), "coder");
  check("playbook coder starts with conditional domain check", !required(coder.description, domain.checkId) && coder.description.includes(domain.checkId));
  finish(coder, report(baseIds), files);

  if ((Array.isArray(files) && files.includes("web/src/App.jsx"))) {
    const nudge = await waitFor(() => adapter.tasks.find((t) => t.nudge && t.issueId === coder.issueId), "follow-up");
    const state = engine.getRun(started.id).steps[0];
    check("playbook stores coder diff", JSON.stringify(state.diffSummary?.changedFiles) === JSON.stringify(files));
    check("changed domain file makes domain check required after work", state.selfCheck?.status === "incomplete" && state.selfCheck.missingIds.includes(domain.checkId));
    check("follow-up lists the required domain check", nudge.description.includes("- " + domain.checkId + ": pass|fail|n.a."));
    finish(nudge, report([...baseIds, domain.checkId]), []);
  }

  const audit = await waitFor(() => taskFor(started.id, "Analyst"), "analyst");
  const state = engine.getRun(started.id).steps[0];
  check("playbook coder self-check passes", state.selfCheck?.status === "pass");
  if (!(Array.isArray(files) && files.includes("web/src/App.jsx"))) {
    check("unrelated or unavailable diff needs no follow-up", !adapter.tasks.some((t) => t.nudge && t.issueId === coder.issueId));
  }
  finish(audit, "Summary.");
  const reviewer = await waitFor(() => taskFor(started.id, "Reviewer"), "reviewer");
  if ((Array.isArray(files) && files.includes("web/src/App.jsx"))) {
    check("playbook reviewer gets required domain check from upstream diff", required(reviewer.description, domain.checkId));
    check("playbook reviewer drops domains not touched", !reviewer.description.includes(otherDomain.checkId));
  } else if (Array.isArray(files) && files.length) {
    check("playbook reviewer drops unmatched domain checks", !reviewer.description.includes(domain.checkId));
  } else {
    check("playbook reviewer keeps conditional checks when diff is unavailable", reviewer.description.includes("DOMAIN CHECKS") && reviewer.description.includes(domain.checkId));
  }
  finish(reviewer, "Approve.");
  await waitFor(() => !["running"].includes(engine.getRun(started.id).status), "completion");
}

await scenario(["web/src/App.jsx"]);
await scenario(["server/index.js"]);
await scenario(new Error("diff unavailable"));
console.log("memory-checks playbooks: " + checks + " checks passed");
process.exit(0);

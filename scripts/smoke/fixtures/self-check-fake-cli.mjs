// Fake CLI for the self-check smoke. Never a real agent.
import fs from "node:fs";
import path from "node:path";
const dir = process.env.FAKE_DIR;
const prompt = process.argv.slice(2).join(" ");
const ctl = JSON.parse(fs.readFileSync(path.join(dir, "ctl.json"), "utf8"));
const log = (row) => fs.appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify(row) + "\n");
const GOOD = ["SELF-CHECK", "- goal: pass — criteria met", "- scope: pass — 2 files", "- edge: pass — restart ok", "- security: n.a. — no auth change", "- checks: pass — node --check", "- config: n.a.", "- ui: n.a."].join("\n");
const FAIL = ["SELF-CHECK", "- goal: pass — ok", "- scope: pass — ok", "- edge: fail — restart drops state", "- security: n.a.", "- checks: pass — ok", "- config: n.a.", "- ui: n.a."].join("\n");

if (prompt.includes("Supervisor Orchestrator")) {
  const ids = [...prompt.matchAll(/^- (wrk_\w+) \| (\w+) \|[^|]*\|[^|]*\| (\w+)/gm)].map((m) => ({ id: m[1], role: m[2], status: m[3] }));
  const coders = ids.filter((w) => w.role === "coder");
  const reviewers = ids.filter((w) => w.role === "reviewer");
  let actions = [];
  if (!coders.length) actions = [{ type: "spawn_worker", role: ctl.workerRole || "coder", title: ctl.workerTitle || "Implement feature", prompt: ctl.workerPrompt || "Implement the feature and open a PR." }];
  else if (coders.some((w) => ["succeeded", "completed", "done"].includes(w.status)) && !reviewers.length) actions = [{ type: "request_review", workerId: coders[0].id, title: "Review implementation" }];
  else if (reviewers.some((w) => ["succeeded", "completed", "done"].includes(w.status))) actions = [{ type: "escalate_to_human", question: "Approve?", reason: "review done" }];
  log({ kind: "supervisor", ledger: ids, actions });
  console.log(JSON.stringify({ summary: "fake supervisor", actions }));
} else if (/Worker role: reviewer/.test(prompt)) {
  log({ kind: "reviewer", prompt });
  console.log("**Approve** the change. Review complete.");
} else {
  const nudge = prompt.includes("Self-check follow-up");
  log({ kind: nudge ? "nudge" : "worker", prompt, cwd: process.cwd() });
  const mode = nudge ? (ctl.afterNudge || "missing") : (ctl.worker || "missing");
  const body = mode === "good" ? GOOD : mode === "fail" ? FAIL : "Implemented the feature. Build passes.";
  if (ctl.distinctReports) console.log(nudge ? "Follow-up correction report.\n\n" + body : "Original implementation report.\n\n" + body);
  else console.log(body);
}

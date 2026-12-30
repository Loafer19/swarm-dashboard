#!/usr/bin/env node
// Self-check items as memory entries: scope resolution, domain globs, files known only after work,
// disabled/edited defaults persisting across restart, worker/reviewer parity, soft cap,
// suggestion threshold and accept/reject.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let checks = 0;
const check = (name, cond) => { assert.ok(cond, name); checks++; console.log("  ok " + name); };

async function unit(dir) {
  process.env.SWARM_DATA_DIR = dir;
  const { openDatabase } = await import("../../server/store/db.js");
  openDatabase();
  const { createMemoryScopes } = await import("../../server/store/memory-scopes.js");
  const { resolveChecks, isDefaultResolution, CHECK_SOFT_CAP } = await import("../../server/store/memory-checks.js");
  const { workerSelfCheckBlock, reviewerSelfCheckBlock, parseSelfCheck } = await import("../../server/store/self-check.js");
  const s = createMemoryScopes();
  const hb = s.get("handbook-coder");
  const defaults = hb.items.filter((i) => i.type === "check");
  check("7 default checks seeded into Coder Handbook", defaults.length === 7 && defaults.every((d) => d.defaultCheck && d.enabled));

  let res = resolveChecks({ scopes: s.list(), projectScopeIds: [], files: null, hints: [] });
  check("fresh install resolves to the built-in 7 (default behaviour)", isDefaultResolution(res) && res.applied.length === 7);
  check("default worker block unchanged", workerSelfCheckBlock(null) === workerSelfCheckBlock(isDefaultResolution(res) ? null : res));

  // project + domain checks
  const pc = s.appendItem("project-swarm-dashboard", { type: "check", key: "note", text: "Check all 5 themes" });
  const dc = s.appendItem("domain-ui", { type: "check", key: "note", text: "Check focus rings are visible" });
  check("new checks get report ids", pc.type === "check" && pc.checkId && dc.checkId && pc.checkId !== dc.checkId);

  res = resolveChecks({ scopes: s.list(), projectScopeIds: [], files: null, hints: [] });
  check("project check not applied to other projects", !res.applied.some((c) => c.entryId === pc.id));
  res = resolveChecks({ scopes: s.list(), projectScopeIds: ["project-swarm-dashboard"], files: null, hints: [] });
  check("project check applied to its project", res.applied.some((c) => c.entryId === pc.id));
  check("domain check conditional while files unknown and no hint", res.conditional.some((c) => c.entryId === dc.id) && !res.applied.some((c) => c.entryId === dc.id));
  const wb = workerSelfCheckBlock(res);
  check("conditional domain check shown with its globs", wb.includes(dc.checkId) && /only if files match: web\/src/.test(wb));

  res = resolveChecks({ scopes: s.list(), projectScopeIds: ["project-swarm-dashboard"], files: null, hints: ["web/src/App.jsx"] });
  check("domain check required when task hints mention domain files", res.applied.some((c) => c.entryId === dc.id));

  res = resolveChecks({ scopes: s.list(), projectScopeIds: ["project-swarm-dashboard"], files: ["server/store/db.js"], hints: ["web/src/App.jsx"] });
  check("after work: changed files decide, domain not touched -> not applied", !res.applied.some((c) => c.entryId === dc.id) && !res.conditional.some((c) => c.entryId === dc.id));
  res = resolveChecks({ scopes: s.list(), projectScopeIds: ["project-swarm-dashboard"], files: ["web/src/views/MemoryView.jsx"], hints: [] });
  check("after work: domain touched -> required", res.applied.some((c) => c.entryId === dc.id));

  // worker / reviewer parity: same resolution -> same checklist lines
  const wBlock = workerSelfCheckBlock(res);
  const rBlock = reviewerSelfCheckBlock([], res);
  const lines = (b) => b.split("\n").filter((l) => /^\d+\. /.test(l) || /^DOMAIN CHECKS|^OVER THE/.test(l));
  check("worker and reviewer get the same checklist", JSON.stringify(lines(wBlock)) === JSON.stringify(lines(rBlock)) && lines(wBlock).length >= 9);

  // parsing custom ids
  const expected = [...res.applied, ...res.conditional].map((c) => ({ id: c.id }));
  const report = "SELF-CHECK\n" + expected.map((e) => "- " + e.id + ": pass — ok").join("\n");
  const parsed = parseSelfCheck(report, expected);
  check("custom check ids are parsed", parsed.status === "pass" && parsed.reported === expected.length);
  const partial = parseSelfCheck("SELF-CHECK\n" + expected.slice(0, 7).map((e) => "- " + e.id + ": pass — ok").join("\n"), expected);
  check("missing custom check -> incomplete", partial.status === "incomplete" && partial.missingIds.includes(pc.checkId));
  const condExpected = expected.map((e) => ({ ...e, conditional: e.id === dc.checkId }));
  const noCond = parseSelfCheck("SELF-CHECK\n" + expected.filter((e) => e.id !== dc.checkId).map((e) => "- " + e.id + ": pass — ok").join("\n"), condExpected);
  check("unreported conditional check does not fail the self-check", noCond.status === "pass");

  // disable / edit defaults
  s.updateItem("handbook-coder", "mi_check_ui", { enabled: false });
  s.updateItem("handbook-coder", "mi_check_goal", { text: "Goal edited by owner" });
  s.removeItem("handbook-coder", "mi_check_config");
  return { s };
}

async function afterRestart(dir) {
  process.env.SWARM_DATA_DIR = dir;
  const { openDatabase } = await import("../../server/store/db.js");
  openDatabase();
  const { createMemoryScopes } = await import("../../server/store/memory-scopes.js");
  const { resolveChecks } = await import("../../server/store/memory-checks.js");
  const s = createMemoryScopes();
  const items = s.get("handbook-coder").items.filter((i) => i.type === "check");
  check("disabled default stays disabled after restart", items.find((i) => i.checkId === "ui")?.enabled === false);
  check("edited default keeps its text after restart", items.find((i) => i.checkId === "goal")?.text === "Goal edited by owner");
  check("deleted default is not re-seeded after restart", !items.some((i) => i.checkId === "config"));
  const res = resolveChecks({ scopes: s.list(), projectScopeIds: [], files: [], hints: [] });
  check("disabled and deleted defaults are not applied", !res.applied.some((c) => c.id === "ui" || c.id === "config") && res.applied.some((c) => c.id === "goal" && c.text === "Goal edited by owner"));

  // soft cap
  for (let i = 0; i < 8; i++) s.appendItem("handbook-reviewer", { type: "check", key: "note", text: "Extra handbook check number " + i + " unique" + i });
  const capped = resolveChecks({ scopes: s.list(), projectScopeIds: [], files: [], hints: [] });
  check("soft cap keeps 12 and lists the rest as over cap", capped.applied.length === 12 && capped.overCap.length === capped.total - 12 && capped.overCap.length > 0);
  const again = resolveChecks({ scopes: s.list(), projectScopeIds: [], files: [], hints: [] });
  check("cap selection is deterministic", JSON.stringify(again.applied.map((c) => c.id)) === JSON.stringify(capped.applied.map((c) => c.id)));
  check("defaults come first in cap order", capped.applied[0].id === "goal");

  // suggestions
  const { createCheckSuggestions, reasonKey, extractFindings } = await import("../../server/store/check-suggestions.js");
  const sug = createCheckSuggestions({ memoryScopes: s });
  check("reason categories are keyword based", reasonKey("Pagination cursor is dropped").key.startsWith("words:") && reasonKey("Layout overflow on mobile").category === "ui");
  const review = (n, text) => ({ mission: { id: "msn_" + n, title: "M" + n, projectIds: ["proj-swarm-dashboard"], projectScopeId: "project-swarm-dashboard" }, reviewer: { id: "w_rev", iteration: 1, output: text }, coders: [{ diffSummary: { changedFiles: ["server/a.js"] } }] });
  const rej = "Verdict: Request changes\n\nBlockers:\n- Pagination cursor is dropped on the second page\n- Minor: naming";
  let created = sug.recordReview(review(1, rej));
  check("one rejection does not suggest", created.length === 0 && sug.list().length === 0);
  created = sug.recordReview(review(1, rej));
  check("same review recorded once", sug.list().length === 0);
  created = sug.recordReview(review(2, "Request changes\n- The pagination cursor disappears after page two"));
  const pend = sug.list();
  check("second rejection for the same reason suggests a check", created.length === 1 && pend.length === 1 && pend[0].count === 2);
  check("suggestion targets the project memory", pend[0].targetScopeId === "project-swarm-dashboard");
  created = sug.recordReview(review(3, "Request changes\n- pagination cursor lost again"));
  check("no duplicate suggestion while pending", created.length === 0 && sug.list().length === 1);
  sug.recordReview(review(4, "Verdict: Approve\n- pagination cursor fine"));
  check("approvals are not counted", sug.list().length === 1);

  const acc = sug.accept(pend[0].id, { actor: "test" });
  const added = s.get("project-swarm-dashboard").items.find((i) => i.id === acc.item.id);
  check("accept adds a check to the target scope", added && added.type === "check" && sug.list().length === 0);

  // reject remembered
  const rej2 = "Verdict: Request changes\n- Webhook signature comparison is not constant time";
  sug.recordReview(review(5, rej2));
  sug.recordReview(review(6, rej2));
  const p2 = sug.list();
  check("second distinct reason suggested", p2.length === 1);
  sug.reject(p2[0].id, { actor: "test" });
  check("reject removes from pending", sug.list().length === 0);
  sug.recordReview(review(7, rej2));
  check("rejected suggestion is not proposed again", sug.list().length === 0);
  check("extractFindings reads bullets", extractFindings(rej).length === 1);
}

const mode = process.argv[2];
const dir = process.env.SWARM_DATA_DIR;
if (mode === "restart") await afterRestart(dir);
else {
  await unit(dir);
  execFileSync(process.execPath, [fileURLToPath(import.meta.url), "restart"], { stdio: "inherit", env: process.env });
  console.log("memory-checks smoke: " + checks + " checks passed (plus restart checks)");
}

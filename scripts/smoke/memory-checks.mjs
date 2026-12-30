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

  // Custom ids that start with a default id keep their own identity.
  const prefixIds = [{ id: "goal" }, { id: "ui" }, { id: "ui-contrast" }, { id: "ui-contrast-fails-on" }, { id: "goal-2" }];
  const prefixReport = "SELF-CHECK\n- goal: pass — g\n- ui: fail — horizontal overflow\n- ui-contrast: pass — short custom\n- ui-contrast-fails-on: pass — custom\n- goal-2: pass — second\n- ui-unknown-check: fail — ignored";
  const prefixParsed = parseSelfCheck(prefixReport, prefixIds);
  const statusOf = Object.fromEntries(prefixParsed.items.map((i) => [i.id, i.status + ":" + i.evidence]));
  check("longest check id wins over a shorter prefix", prefixParsed.reported === 5
    && statusOf.ui === "fail:horizontal overflow" && statusOf["ui-contrast"] === "pass:short custom"
    && statusOf["ui-contrast-fails-on"] === "pass:custom" && statusOf.goal === "pass:g" && statusOf["goal-2"] === "pass:second");
  const prefixJson = parseSelfCheck('SELF-CHECK\n' + String.fromCharCode(96).repeat(3) + 'json\n' + JSON.stringify({ selfCheck: [
    { id: "ui-contrast-fails-on", status: "pass", evidence: "json custom" },
    { id: "ui", status: "fail", evidence: "json default" },
  ] }) + "\n" + String.fromCharCode(96).repeat(3), prefixIds);
  check("JSON reports keep prefixed custom ids", prefixJson.items.find((i) => i.id === "ui-contrast-fails-on")?.evidence === "json custom"
    && prefixJson.items.find((i) => i.id === "ui")?.evidence === "json default");
  const removedCustom = parseSelfCheck("SELF-CHECK\n- ui: pass — default\n- ui-deleted-check: fail — unrelated");
  check("unknown hyphenated id does not overwrite a default", removedCustom.reported === 1 && removedCustom.items[0].status === "pass");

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
  created = sug.recordReview(review(2, "Request changes\n**P1** The pagination cursor is dropped after page two"));
  const pend = sug.list();
  check("second rejection for the same reason suggests a check", created.length === 1 && pend.length === 1 && pend[0].count === 2);
  check("suggestion targets the project memory", pend[0].targetScopeId === "project-swarm-dashboard");
  created = sug.recordReview(review(3, "Request changes\n- **P1** Pagination cursor is dropped again"));
  check("no duplicate suggestion while pending", created.length === 0 && sug.list().length === 1);
  sug.recordReview(review(4, "Verdict: Approve\n- pagination cursor fine"));
  check("approvals are not counted", sug.list().length === 1);

  const acc = sug.accept(pend[0].id, { actor: "test" });
  const added = s.get("project-swarm-dashboard").items.find((i) => i.id === acc.item.id);
  check("accept adds a check to the target scope", added && added.type === "check" && sug.list().length === 0);

  // reject remembered
  const rej2 = "Verdict: Request changes\n\n## Blockers\n**Webhook signature comparison is not constant time.**";
  sug.recordReview(review(5, rej2));
  sug.recordReview(review(6, rej2));
  const p2 = sug.list();
  check("second distinct reason suggested", p2.length === 1);
  sug.reject(p2[0].id, { actor: "test" });
  check("reject removes from pending", sug.list().length === 0);
  sug.recordReview(review(7, rej2));
  check("rejected suggestion is not proposed again", sug.list().length === 0);
  check("extractFindings reads bullets", extractFindings(rej).length === 1);


  // Shapes from the #57 and #58 reviews: nested details, bold findings and quoted parser examples.
  const pr57 = "PR #57: Request changes.\n\n## Blockers\n\n- **P1** — `server/store/pr-review-comments.js:440` (also `:438` and `:444`). **Confirmed.** `withCommentLock` does not keep overlapping processes out of the comment write. After 20 seconds waiting on an existing lock it `break`s.\n  - **Impact:** The deploy overlap this PR targets can still leave two status comments, or delete both.\n  - **Suggested fix:** If the lock is not acquired, skip this tick and retry later. Unlink a lock only when the recorded pid is dead. In `finally`, unlink only if the file still contains this process's pid.\n\n- **P1** — `server/store/triggers.js:871`. **Confirmed.** `storedMission` catches every error, including a busy SQLite read, and returns `null`. The wrapper at `:884`–`:886` then calls `missionsRef.get`, which throws 404 when that.\n  - **Impact:** A transient read failure during the overlap is published as \"Місію рев'ю видалено\", which is the bug this PR is fixing.\n\n## Non-blocking\n\n- **P2** — `server/store/pr-review-comments.js:585`. **Confirmed.** `reconcileDuplicates` is never called. `reconcilePublished` already covers the duplicate case.\n  - **Impact:** Dead code. The next edit can \"fix\" the unused copy and leave the live path wrong.";
  const pr58 = "PR #58: Request changes.\n\n\n## Blockers\n\n**P1** `server/store/review-report.js:61` — an explicit verdict is dropped when the same line later contains `if`, `unless`, `after`, `once`, or `pending`. Confirmed. Impact: a finished reviewer that wrote a real verdict settles as inconclusive, and its blockers are never published. `settleReview` in `server/store/missions.js` only keeps a report when `extractReview` returns a verdict. Suggested fix: delete the unanchored scan on line 61 and keep the start-of-tail check on line 60. The stated cases (`Verdict: Approve the deployment`, `Verdict: Approve the patch if the tests passed`, `Verdict: Approve if CI passes`) are already rejected by the prose gate on line 57 and the anchored check on line 60.\n\nConfirmed against the PR file:\n\n- `Verdict: Request changes. The retry runs once.` → null\n- `PR #58: Request changes. Blockers: server/a.js:12 — fails if empty` → null\n- `## Verdict` / `Request changes. The route 500s if the body is empty.` / `## Blockers` / `**P1** server/a.js:12 — bug` → null\n\n## Non-blocking\n\n**P2** `server/store/review-report.js:144` — a later `## Request changes` heading no longer replaces an earlier Approve, but it is not a scan boundary. Confirmed: `PR #55: Approve.` followed by `## Request changes`, `## Blockers`, and `**P1** server/a.js:1 — bug` returns Approve and still includes that P1. Suggested fix: stop the report at a heading-only verdict so findings under that heading are not copied onto the earlier verdict.\n\n**P2** `server/store/review-report.js:100` — a non-indented, non-bullet line under a blocker becomes its own blocker. Confirmed: an impact sentence under a P1 is published separately from the following bullet. Suggested fix: keep a new bullet separate, and append a following plain line that is not a new heading.\n\n**P2** `scripts/smoke/pr-review-comments.mjs:27` — the CI `test` job failed before `scripts/smoke/review-verdict.mjs` ran. Confirmed: `JSON.parse` threw `Unexpected end of JSON input` while polling the gh stub state file at line 131. The stub writes that file in place, so a concurrent read can see an empty file. This smoke does not import `server/store/missions.js` or `server/store/review-report.js`. The latest CI on `main` is green. Assumption: this failure is a pre-existing flake, not caused by the diff. Suggested fix: re-run CI, and make the stub write atomic if it flakes again.\n\n**P2** `server/store/review-report.js:57` — the new prose gate also returns null for `Verdict: Request changes to the parser`. Assumption: that is broader than the intended rejection of `Approve the deployment`. Suggested fix: allow a short object after `Request changes`, or only reject when the tail is a condition.\n\n## Checks\n\nRead PR #58 metadata, the diff, and the CI logs with read-only `gh` calls. Ran `extractReview` from the PR head of `server/store/review-report.js` against the cases above. Did not run `npm test`. The diff does not change route bodies, mission `archived`, backup or rollback, the data-dir startup check, or a mission eviction cap. No UI change.\n- P1: This verification note must not become a suggestion.\n> **P1** Quoted verification finding must be ignored.";
  const f57 = extractFindings(pr57), f58 = extractFindings(pr58);
  check("PR 57 extracts listed findings without nested details", f57.length === 3 && ["withCommentLock", "storedMission", "reconcileDuplicates"].every((name, i) => f57[i].includes(name)));
  check("PR 58 extracts bold findings without examples or checks", f58.length === 5 && f58[0].includes("explicit verdict is dropped") && f58.every((f) => !/server\/a\.js:12|verification note|Quoted verification/.test(f)));
  check("unmarked reviews do not produce findings", extractFindings("Request changes\n- Pagination cursor is dropped on the second page\nThe callback is missing.").length === 0);
  check("code and quoted findings are ignored", extractFindings("Request changes\n## Blockers\n> P1: Pagination cursor is dropped.\n- `P1: pagination cursor is dropped`\n```\nP1: Pagination cursor is dropped.\n```").length === 0);
  const regression = (n, text) => ({ ...review("regression-" + n, text), mission: { id: "regression-" + n, projectIds: ["proj-regression"], projectScopeId: "project-swarm-dashboard" } });
  check("PR 57 first review creates no suggestion", sug.recordReview(regression(57, pr57)).length === 0);
  check("unrelated PR 58 review does not group with PR 57", sug.recordReview(regression(58, pr58)).length === 0);
  check("unrelated word-based findings stay separate",
    sug.recordReview(regression(59, "Request changes\nP1: server/store/orders.js returns null when the invoice recipient is empty.")).length === 0 &&
    sug.recordReview(regression(60, "Request changes\nP1: server/store/users.js returns null when the invitation expires.")).length === 0);
  const repeated = sug.recordReview(regression(61, "Request changes\n\n## Non-blocking\n\n**P2** — `server/store/other.js:9`. `storedMission` catches every error, including a busy SQLite read, and returns `null`."));
  check("a repeated finding in another file creates a suggestion", repeated.length === 1 && repeated[0].count === 2);


  check("findings resume after examples but stay out of verification sections", JSON.stringify(extractFindings("Request changes\n## Blockers\n**P1** Pagination cursor is dropped on the second page.\nConfirmed against the PR file:\n- `input → null`\n**P1** Invoice recipient is replaced during export.\n## Checks\nNotes:\n- **P1** Invitation expires before delivery.\n")) === "[\"Pagination cursor is dropped on the second page.\",\"Invoice recipient is replaced during export.\"]");
  check("impact and suggested fixes do not change finding categories", JSON.stringify(extractFindings("Request changes\n## Blockers\n**P1** Webhook signature comparison is not constant time.\nImpact: the tests never cover this branch.\nSuggested fix: add a regression test.\n**P2** `server/orders.js:4`. Confirmed.\n\n    Invoice recipient is replaced during export.")) === "[\"Webhook signature comparison is not constant time.\",\"`server/orders.js:4`. Confirmed. Invoice recipient is replaced during export.\"]");
  check("distinct findings with a shared prefix remain separate", JSON.stringify(extractFindings("Request changes\n## Blockers\n- P1: Pagination cursor is dropped\n- P1: Pagination cursor is dropped after the filter changes")) === "[\"Pagination cursor is dropped\",\"Pagination cursor is dropped after the filter changes\"]");

  // Delete every handbook check, including all default checks, through the real store.
  const { workerSelfCheckBlock, reviewerSelfCheckBlock, parseSelfCheck, mergeFollowUpSelfCheck, needsNudge } = await import("../../server/store/self-check.js");
  const { expectedChecks, isDefaultResolution } = await import("../../server/store/memory-checks.js");
  for (const sc of s.list().filter((x) => x.scopeType === "handbook")) {
    for (const it of sc.items.filter((x) => x.type === "check")) s.removeItem(sc.id, it.id);
  }
  const hidden = s.list();
  check("deleted defaults stay hidden on the Memory page", !hidden.some((sc) => sc.scopeType === "handbook" && sc.items.some((it) => it.type === "check")));
  const remaining = resolveChecks({ scopes: hidden, projectScopeIds: ["project-swarm-dashboard"], files: [] });
  check("deleting all handbook checks does not restore defaults", remaining.applied.length > 0
    && remaining.applied.every((c) => c.scopeType !== "handbook") && !isDefaultResolution(remaining));
  for (const sc of s.list()) for (const it of sc.items.filter((x) => x.type === "check")) s.removeItem(sc.id, it.id);
  const empty = resolveChecks({ scopes: s.list(), files: [] });
  check("deleting every check leaves an empty checklist", empty.applied.length === 0 && empty.total === 0);
  check("empty checklist prompts do not restore default checks", workerSelfCheckBlock(empty).includes("no checks")
    && reviewerSelfCheckBlock([], empty).includes("no checks") && !workerSelfCheckBlock(empty).includes("- goal:"));
  const emptyParsed = parseSelfCheck("Done.", expectedChecks(empty));
  check("empty checklist needs no follow-up", emptyParsed.status === "pass" && !needsNudge(emptyParsed)
    && mergeFollowUpSelfCheck({ status: "fail", items: [] }, "", []).status === "pass");
  check("memory never loaded through the store still uses built-in defaults", resolveChecks({ scopes: [] }).applied.length === 7);

}

const mode = process.argv[2];
if (mode === "restart") {
  await afterRestart(process.env.SWARM_DATA_DIR);
} else if (mode === "deleted") {
  const { openDatabase } = await import("../../server/store/db.js");
  openDatabase();
  const { createMemoryScopes } = await import("../../server/store/memory-scopes.js");
  const { resolveChecks } = await import("../../server/store/memory-checks.js");
  const s = createMemoryScopes();
  check("deleted checks stay deleted after another restart", resolveChecks({ scopes: s.list() }).total === 0);
} else {
  // Always isolated: never write into a caller-provided data directory or ./undefined.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-memory-checks-"));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  process.on("exit", cleanup);
  process.env.SWARM_DATA_DIR = dir;
  try {
    await unit(dir);
    for (const next of ["restart", "deleted"]) {
      execFileSync(process.execPath, [fileURLToPath(import.meta.url), next], { stdio: "inherit", env: { ...process.env, SWARM_DATA_DIR: dir } });
    }
    const playbookDir = path.join(dir, "playbooks");
    fs.mkdirSync(playbookDir);
    execFileSync(process.execPath, [path.join(root, "scripts/smoke/memory-checks-playbooks.mjs"), playbookDir], {
      stdio: "inherit", env: { ...process.env, SWARM_DATA_DIR: playbookDir },
    });
    console.log("memory-checks smoke: " + checks + " checks passed (plus restart and playbook checks)");
  } finally {
    cleanup();
  }
}

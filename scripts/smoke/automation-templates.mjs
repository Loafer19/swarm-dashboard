#!/usr/bin/env node
// Project automation templates: create scoped PR review and weekly audit triggers,
// detect a trigger that already covers the repo, and never rewrite or delete one we did not create.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-automations-"));
process.env.SWARM_DATA_DIR = tmp;
process.env.SWARM_ADAPTER = "demo";
delete process.env.SWARM_TRIGGERS_PAUSED;

const { openDatabase } = await import("../../server/store/db.js");
openDatabase();
const { createProjects } = await import("../../server/store/projects.js");
const { createTriggers } = await import("../../server/store/triggers.js");
const { createMissions } = await import("../../server/store/missions.js");
const { createAutomationTemplates } = await import("../../server/store/automationTemplates.js");
const { mountProjectAutomations } = await import("../../server/routes/projectAutomations.js");
const express = (await import("express")).default;

const projects = createProjects();
const missions = createMissions({ memory: { state: { agents: [], runs: [] }, sendAll() {} }, projects });
const triggers = createTriggers({ memory: { sendAll() {} }, missions, projects });
missions.setTriggers(triggers);
const api = createAutomationTemplates({ projects, triggers });

function insertTrigger(row) {
  const db = openDatabase();
  const pos = Number(db.prepare("SELECT COALESCE(MAX(position), -1) AS m FROM triggers").get().m) + 1;
  const data = JSON.stringify(row);
  db.prepare("INSERT INTO triggers (id, enabled, position, data) VALUES (?, ?, ?, ?)").run(row.id, row.enabled ? 1 : 0, pos, data);
  return data;
}

function readStored(id) {
  const row = openDatabase().prepare("SELECT enabled, data FROM triggers WHERE id = ?").get(id);
  return row ? { enabled: row.enabled, data: row.data } : null;
}

function countTriggers() {
  return openDatabase().prepare("SELECT COUNT(*) AS n FROM triggers").get().n;
}

const acme = projects.create({
  name: "Acme",
  id: "acme",
  defaultTopologyId: "",
  repos: [{ slug: "Acme/Widgets", path: "/tmp/acme", baseBranch: "origin/develop", isDefault: true }],
});
assert.equal(acme.id, "proj-acme");

const bare = projects.create({ name: "Bare", id: "bare", repos: [] });
const swarm = projects.list().find((p) => p.id === "proj-swarm-dashboard");
assert.ok(swarm, "seeded swarm-dashboard project");
assert.equal(swarm.repos.find((r) => r.isDefault).slug, "Loafer19/swarm-dashboard");

// A trigger created outside the template has no stamp.
const plain = triggers.create({
  name: "Plain",
  kind: "webhook",
  webhook: { filter: { headerEvent: "issues" } },
  target: { type: "mission", missionTemplate: { goal: "Say hello" } },
});
assert.equal(plain.origin, undefined);
assert.equal(plain.templateKey, undefined);

const before = countTriggers();
let failed = null;
try {
  api.enable(bare.id, "pr-review");
} catch (e) {
  failed = e;
}
assert.equal(failed && failed.status, 400);
assert.match(failed.message, /repository slug/);
assert.equal(countTriggers(), before, "rejected enable does not create a trigger");

let unknown = null;
try { api.enable(acme.id, "drop-table"); } catch (e) { unknown = e; }
assert.equal(unknown && unknown.status, 400);

let missing = null;
try { api.list("proj-missing"); } catch (e) { missing = e; }
assert.equal(missing && missing.status, 404);

const empty = api.list(acme.id);
assert.deepEqual(empty.automations.map((a) => a.templateKey), ["pr-review", "weekly-audit"]);
assert.equal(empty.automations[0].label, "PR review");
assert.equal(empty.automations[1].label, "Weekly audit");
assert.equal(empty.automations[0].enabled, false);
assert.equal(empty.automations[0].managed, true);
assert.equal(empty.automations[0].triggerId, null);
assert.equal(empty.automations[0].editPath, null);
assert.equal(empty.automations[0].lastRun, null);

const enabledPr = api.enable(acme.id, "pr-review");
const pr = triggers.get(enabledPr.automation.triggerId);
assert.equal(enabledPr.automation.templateKey, "pr-review");
assert.equal(enabledPr.automation.managed, true);
assert.equal(enabledPr.automation.enabled, true);
assert.equal(enabledPr.automation.editPath, "/?view=triggers&edit=" + encodeURIComponent(pr.id));
assert.equal(pr.origin, "project-template");
assert.equal(pr.templateKey, "pr-review");
assert.equal(pr.projectId, acme.id);
assert.equal(pr.kind, "webhook");
assert.equal(pr.approval.required, true);
assert.equal(pr.approval.expiresHours, 24, "expiresHours falls back when the canonical trigger is absent");
assert.equal(pr.webhook.filter.headerEvent, "pull_request");
assert.equal(pr.webhook.filter.pathEquals.find((r) => r.path === "repository.full_name").value, "Acme/Widgets");
assert.equal(pr.webhook.filter.pathEquals.find((r) => r.path === "pull_request.base.ref").value, "develop");
assert.equal(pr.webhook.filter.pathEquals.some((r) => r.path === "pull_request.draft" && r.value === "false"), true);
assert.equal(pr.target.missionTemplate.projectId, acme.id);
assert.equal(pr.target.missionTemplate.reviewOnly, true);
assert.equal(pr.target.missionTemplate.requireIntegrationGate, false);
assert.ok(pr.target.missionTemplate.goal.includes("Acme/Widgets"));
assert.ok(pr.target.missionTemplate.goal.includes("origin/develop"));
assert.ok(pr.target.missionTemplate.goal.includes("Review only"));
assert.ok(pr.target.missionTemplate.goal.includes("No edits"));
assert.ok(pr.target.missionTemplate.goal.includes("END UNTRUSTED PR TITLE"));
assert.equal(pr.target.missionTemplate.goal.includes("__REPO__"), false);
assert.equal(pr.target.missionTemplate.goal.includes("Loafer19/swarm-dashboard"), false);
assert.equal(pr.webhook.secret, undefined, "listed trigger does not return the webhook secret");

const enabledWeekly = api.enable(acme.id, "weekly-audit");
const weekly = triggers.get(enabledWeekly.automation.triggerId);
assert.notEqual(weekly.id, pr.id);
assert.equal(weekly.origin, "project-template");
assert.equal(weekly.templateKey, "weekly-audit");
assert.equal(weekly.projectId, acme.id);
assert.equal(weekly.kind, "cron");
assert.equal(weekly.cron.expr, "0 10 * * 5");
assert.equal(weekly.cron.tz, "Europe/Kiev");
assert.equal(weekly.approval.required, false);
assert.equal(weekly.target.missionTemplate.projectId, acme.id);
assert.equal(weekly.target.missionTemplate.reviewOnly, false);
assert.equal(weekly.target.missionTemplate.requireIntegrationGate, false);
assert.ok(weekly.target.missionTemplate.goal.includes("Acme/Widgets"));
assert.ok(weekly.target.missionTemplate.goal.includes("origin/develop"));
assert.ok(weekly.target.missionTemplate.goal.includes("REPORT ONLY"));
assert.ok(weekly.target.missionTemplate.goal.includes("No code changes"));
assert.equal(weekly.target.missionTemplate.goal.includes("__BASE__"), false);

const again = api.enable(acme.id, "pr-review");
assert.equal(again.automation.triggerId, pr.id, "enabling an active template does not insert a duplicate");
assert.equal(countTriggers(), before + 2);

const fired = triggers.fireManual(pr.id, {
  payload: {
    number: 7,
    action: "opened",
    repository: { full_name: "Acme/Widgets" },
    pull_request: { number: 7, title: "Add widgets", html_url: "https://github.com/Acme/Widgets/pull/7", draft: false, base: { ref: "develop" } },
  },
});
assert.equal(fired.run.status, "fired");
const mission = missions.get(fired.run.missionId);
assert.deepEqual(mission.projectIds, [acme.id], "fired mission is attached to the project");
assert.equal(mission.reviewOnly, true);
assert.ok(mission.goal.includes("Acme/Widgets"));
assert.ok(mission.goal.includes("origin/develop"));
assert.ok(mission.goal.includes("No edits"));
missions.stop(mission.id, "smoke");

const weeklyFired = triggers.fireManual(weekly.id, { payload: {} });
assert.equal(weeklyFired.run.status, "fired");
const audit = missions.get(weeklyFired.run.missionId);
assert.deepEqual(audit.projectIds, [acme.id]);
assert.ok(audit.goal.includes("Acme/Widgets"));
assert.ok(audit.goal.includes("origin/develop"));
assert.ok(audit.goal.includes("No code changes"));
missions.stop(audit.id, "smoke");

const listed = api.list(acme.id);
const listedPr = listed.automations.find((a) => a.templateKey === "pr-review");
assert.equal(listedPr.enabled, true);
assert.equal(listedPr.managed, true);
assert.equal(listedPr.lastRun.status, "fired");
assert.equal(listedPr.lastRun.missionId, mission.id);
assert.equal(listedPr.lastRun.missionPath, "/?view=missions&mission=" + encodeURIComponent(mission.id));
assert.equal(JSON.stringify(listed).includes("secret"), false);

const turnedOff = api.disable(acme.id, "pr-review");
assert.equal(turnedOff.automation.enabled, false);
assert.equal(turnedOff.automation.managed, true);
assert.equal(turnedOff.automation.triggerId, pr.id);
assert.equal(triggers.get(pr.id).enabled, false);
assert.equal(triggers.get(pr.id).origin, "project-template");
assert.ok(readStored(pr.id), "disable does not delete the trigger");
assert.equal(countTriggers(), before + 2);

const restored = api.enable(acme.id, "pr-review");
assert.equal(restored.automation.triggerId, pr.id, "re-enabling a stamped trigger does not insert a duplicate");
assert.equal(restored.automation.enabled, true);
assert.equal(triggers.get(pr.id).templateKey, "pr-review");
assert.equal(triggers.get(pr.id).projectId, acme.id);
assert.equal(countTriggers(), before + 2);

// A fresh engine reads the same stamps from storage.
const reloaded = createTriggers({ memory: { sendAll() {} }, missions, projects });
const reloadedApi = createAutomationTemplates({ projects, triggers: reloaded });
const reloadedList = reloadedApi.list(acme.id);
assert.equal(reloadedList.automations[0].triggerId, pr.id);
assert.equal(reloadedList.automations[0].enabled, true);
assert.equal(reloaded.get(pr.id).origin, "project-template");

// Canonical swarm-dashboard triggers, plus decoys that must not count as coverage.
const prCanonical = {
  id: "trg_mya2lq7g_1a9e42",
  name: "PR review",
  kind: "webhook",
  enabled: true,
  concurrency: "queue",
  cooldownSec: 0,
  approval: { required: true, expiresHours: 48 },
  webhook: {
    githubComments: true,
    secret: "canonical-pr-secret-do-not-leak",
    rateLimitPerMin: 30,
    filter: {
      headerEvent: "pull_request",
      pathEquals: [
        { path: "action", value: "opened, ready_for_review, reopened" },
        { path: "pull_request.draft", value: "false" },
        { path: "pull_request.base.ref", value: "main" },
        { path: "repository.full_name", value: "Loafer19/swarm-dashboard" },
      ],
    },
  },
  target: {
    type: "mission",
    missionTemplate: {
      title: "PR review #{{payload.number}}",
      goal: "Review only: read-only review of Loafer19/swarm-dashboard. No edits.",
      projectId: "proj-swarm-dashboard",
      reviewOnly: true,
      requireIntegrationGate: false,
      budgetCapUsd: 5,
      maxTokens: 3000000,
      maxCycles: 4,
      maxWorkers: 1,
      autonomyPolicy: "guardrailed",
    },
  },
  sentinel: "canonical-pr-untouched",
};
const weeklyCanonical = {
  id: "trg_mya2lqhc_b7459c",
  name: "Weekly audit",
  kind: "cron",
  enabled: true,
  concurrency: "skip",
  cooldownSec: 86400,
  cron: { expr: "0 10 * * 5", tz: "Europe/Kiev", catchUp: "skip" },
  target: {
    type: "mission",
    missionTemplate: {
      title: "Weekly audit {{date}}",
      goal: "Weekly REPORT ONLY audit of Loafer19/swarm-dashboard on origin/main. No code changes.",
      projectId: "proj-swarm-dashboard",
      budgetCapUsd: 10,
      maxTokens: 6000000,
      maxCycles: 4,
      maxWorkers: 1,
      autonomyPolicy: "guardrailed",
      requireIntegrationGate: false,
    },
  },
  sentinel: "canonical-weekly-untouched",
};
const prBytes = insertTrigger(prCanonical);
const weeklyBytes = insertTrigger(weeklyCanonical);

const textOnly = projects.create({
  name: "Text",
  id: "text",
  repos: [{ slug: "Text/Only", path: "/tmp/text", baseBranch: "origin/main", isDefault: true }],
});
insertTrigger({
  id: "trg_text_weekly",
  name: "Weekly by prose",
  kind: "cron",
  enabled: true,
  cron: { expr: "0 10 * * 5", tz: "Europe/Kiev", catchUp: "skip" },
  target: { type: "mission", missionTemplate: { goal: "REPORT ONLY audit of Text/Only. No code changes.", projectId: "" } },
});
const linked = projects.create({
  name: "Linked",
  id: "linked",
  repos: [{ slug: "Linked/App", path: "/tmp/linked", baseBranch: "origin/main", isDefault: true }],
});
insertTrigger({
  id: "trg_linked_weekly",
  name: "Weekly by project",
  kind: "cron",
  enabled: false,
  cron: { expr: "0 10 * * 5", tz: "Europe/Kiev", catchUp: "skip" },
  target: { type: "mission", missionTemplate: { goal: "REPORT ONLY audit with no repository slug in the text.", projectId: linked.id } },
});
insertTrigger({
  id: "trg_wrong_kind",
  name: "Issues hook",
  kind: "webhook",
  enabled: true,
  webhook: { filter: { headerEvent: "issues", pathEquals: [{ path: "repository.full_name", value: "Linked/App" }] } },
  target: { type: "mission", missionTemplate: { goal: "Not a pull request review", projectId: linked.id } },
});
insertTrigger({
  id: "trg_wrong_cron",
  name: "Morning",
  kind: "cron",
  enabled: true,
  cron: { expr: "0 9 * * 1", tz: "Europe/Kiev", catchUp: "skip" },
  target: { type: "mission", missionTemplate: { goal: "Audit Linked/App on a different schedule", projectId: linked.id } },
});

const countAfterSeed = countTriggers();
const swarmList = api.list(swarm.id);
assert.equal(swarmList.automations[0].triggerId, "trg_mya2lq7g_1a9e42");
assert.equal(swarmList.automations[0].enabled, true);
assert.equal(swarmList.automations[0].managed, false);
assert.equal(swarmList.automations[0].editPath, "/?view=triggers&edit=" + encodeURIComponent("trg_mya2lq7g_1a9e42"));
assert.equal(swarmList.automations[1].triggerId, "trg_mya2lqhc_b7459c");
assert.equal(swarmList.automations[1].enabled, true);
assert.equal(swarmList.automations[1].managed, false);

const swarmEnable = api.enable(swarm.id, "pr-review");
assert.equal(swarmEnable.automation.triggerId, "trg_mya2lq7g_1a9e42");
assert.equal(swarmEnable.automation.managed, false);
assert.equal(swarmEnable.automation.enabled, true);
const swarmWeekly = api.enable(swarm.id, "weekly-audit");
assert.equal(swarmWeekly.automation.triggerId, "trg_mya2lqhc_b7459c");
assert.equal(swarmWeekly.automation.managed, false);
assert.equal(countTriggers(), countAfterSeed, "detecting a covering trigger does not create another");

let swarmDisable = null;
try { api.disable(swarm.id, "pr-review"); } catch (e) { swarmDisable = e; }
assert.equal(swarmDisable && swarmDisable.status, 409);
assert.match(swarmDisable.message, /pre-existing/);
let swarmWeeklyDisable = null;
try { api.disable(swarm.id, "weekly-audit"); } catch (e) { swarmWeeklyDisable = e; }
assert.equal(swarmWeeklyDisable && swarmWeeklyDisable.status, 409);

assert.deepEqual(readStored("trg_mya2lq7g_1a9e42"), { enabled: 1, data: prBytes });
assert.deepEqual(readStored("trg_mya2lqhc_b7459c"), { enabled: 1, data: weeklyBytes });

const textList = api.list(textOnly.id);
assert.equal(textList.automations[1].triggerId, "trg_text_weekly");
assert.equal(textList.automations[1].enabled, true);
assert.equal(textList.automations[1].managed, false);
assert.equal(textList.automations[0].triggerId, null, "a weekly cron is not a PR review");

const linkedList = api.list(linked.id);
assert.equal(linkedList.automations[1].triggerId, "trg_linked_weekly");
assert.equal(linkedList.automations[1].enabled, false, "enabled comes from the covering trigger");
assert.equal(linkedList.automations[1].managed, false);
assert.equal(linkedList.automations[0].triggerId, null, "an issues webhook is not a PR review");
const linkedEnable = api.enable(linked.id, "weekly-audit");
assert.equal(linkedEnable.automation.triggerId, "trg_linked_weekly");
assert.equal(linkedEnable.automation.enabled, false, "enable does not turn a pre-existing trigger on");
assert.equal(readStored("trg_linked_weekly").enabled, 0);
let linkedDisable = null;
try { api.disable(linked.id, "weekly-audit"); } catch (e) { linkedDisable = e; }
assert.equal(linkedDisable && linkedDisable.status, 409);
assert.equal(readStored("trg_linked_weekly").data, JSON.stringify({
  id: "trg_linked_weekly",
  name: "Weekly by project",
  kind: "cron",
  enabled: false,
  cron: { expr: "0 10 * * 5", tz: "Europe/Kiev", catchUp: "skip" },
  target: { type: "mission", missionTemplate: { goal: "REPORT ONLY audit with no repository slug in the text.", projectId: linked.id } },
}));

const beta = projects.create({
  name: "Beta",
  id: "beta",
  repos: [{ slug: "Beta/Service", path: "/tmp/beta", baseBranch: "origin/main", isDefault: true }],
});
const betaPr = api.enable(beta.id, "pr-review");
const betaTrigger = triggers.get(betaPr.automation.triggerId);
assert.equal(betaTrigger.approval.required, true);
assert.equal(betaTrigger.approval.expiresHours, 48, "expiresHours is read from the canonical PR review trigger");
assert.equal(betaTrigger.target.missionTemplate.budgetCapUsd, 5);
assert.equal(betaTrigger.target.missionTemplate.maxTokens, 3000000);
assert.equal(betaTrigger.webhook.filter.pathEquals.find((r) => r.path === "repository.full_name").value, "Beta/Service");
assert.equal(betaTrigger.webhook.filter.pathEquals.find((r) => r.path === "pull_request.base.ref").value, "main");
assert.ok(betaTrigger.target.missionTemplate.goal.includes("Beta/Service"));
assert.ok(betaTrigger.target.missionTemplate.goal.includes("origin/main"));
assert.notEqual(betaTrigger.id, "trg_mya2lq7g_1a9e42");
const betaWeekly = triggers.get(api.enable(beta.id, "weekly-audit").automation.triggerId);
assert.equal(betaWeekly.cron.expr, "0 10 * * 5");
assert.equal(betaWeekly.cron.tz, "Europe/Kiev");
assert.equal(betaWeekly.target.missionTemplate.budgetCapUsd, 10);
assert.deepEqual(readStored("trg_mya2lq7g_1a9e42"), { enabled: 1, data: prBytes });
assert.deepEqual(readStored("trg_mya2lqhc_b7459c"), { enabled: 1, data: weeklyBytes });

const app = express();
app.use(express.json());
mountProjectAutomations(app, { projects, triggers });
const server = await new Promise((resolve) => {
  const s = app.listen(0, "127.0.0.1", () => resolve(s));
});
try {
  const base = "http://127.0.0.1:" + server.address().port;
  const ok = await fetch(base + "/api/projects/" + encodeURIComponent(acme.id) + "/automations");
  const body = await ok.json();
  assert.equal(ok.status, 200);
  assert.equal(Object.keys(body).join(), "automations");
  assert.equal(body.automations.length, 2);
  const off = await fetch(base + "/api/projects/" + encodeURIComponent(swarm.id) + "/automations/pr-review/disable", { method: "POST" });
  const offBody = await off.json();
  assert.equal(off.status, 409);
  assert.deepEqual(Object.keys(offBody), ["error"]);
  assert.equal(typeof offBody.error, "string");
  const bad = await fetch(base + "/api/projects/" + encodeURIComponent(acme.id) + "/automations/nope/enable", { method: "POST" });
  const badBody = await bad.json();
  assert.equal(bad.status, 400);
  assert.deepEqual(Object.keys(badBody), ["error"]);
  const gone = await fetch(base + "/api/projects/proj-missing/automations");
  assert.equal(gone.status, 404);
  assert.deepEqual(Object.keys(await gone.json()), ["error"]);
  const created = await fetch(base + "/api/projects/" + encodeURIComponent(beta.id) + "/automations/weekly-audit/enable", { method: "POST" });
  const createdBody = await created.json();
  assert.equal(created.status, 200);
  assert.deepEqual(Object.keys(createdBody), ["automation"]);
  assert.equal(createdBody.automation.triggerId, betaWeekly.id);
  assert.equal(JSON.stringify(createdBody).includes("canonical-pr-secret"), false);
} finally {
  await new Promise((resolve) => server.close(resolve));
}

assert.deepEqual(readStored("trg_mya2lq7g_1a9e42"), { enabled: 1, data: prBytes });
assert.deepEqual(readStored("trg_mya2lqhc_b7459c"), { enabled: 1, data: weeklyBytes });
assert.equal(JSON.stringify(readStored("trg_mya2lq7g_1a9e42")).includes("canonical-pr-secret-do-not-leak"), true);

fs.rmSync(tmp, { recursive: true, force: true });
console.log("automation templates smoke: ok");

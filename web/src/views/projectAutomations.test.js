import test from "node:test";
import assert from "node:assert/strict";
import {
  automationsWhenListFails,
  friendlyAutomationError,
  mergeAutomation,
  presentAutomation,
  safeAppPath,
  toggleRequest,
} from "./projectAutomations.js";

const pr = {
  templateKey: "pr-review",
  label: "PR review",
  enabled: false,
  managed: true,
  triggerId: null,
  editPath: null,
  lastRun: null,
};

const weekly = {
  templateKey: "weekly-audit",
  label: "Weekly audit",
  enabled: false,
  managed: true,
  triggerId: null,
  editPath: null,
  lastRun: null,
};

test("enable and disable call the template action", () => {
  assert.equal(toggleRequest(pr, true), "enable");
  assert.equal(toggleRequest({ ...pr, enabled: true, triggerId: "trg_new" }, false), "disable");
  assert.equal(toggleRequest({ ...pr, enabled: true }, true), null);
  assert.equal(toggleRequest(pr, false), null);
  assert.equal(toggleRequest({ ...weekly, enabled: true }, false), "disable");
});

test("pre-existing trigger is not toggled", () => {
  const covered = {
    ...pr,
    enabled: true,
    managed: false,
    triggerId: "trg_mya2lq7g_1a9e42",
    editPath: "/?view=triggers&edit=trg_mya2lq7g_1a9e42",
  };
  assert.equal(toggleRequest(covered, false), null);
  assert.equal(toggleRequest(covered, true), null);
  assert.equal(toggleRequest({ ...weekly, enabled: false, managed: false, triggerId: "trg_mya2lqhc_b7459c" }, true), null);
  assert.equal(toggleRequest({ ...pr, managed: false, enabled: false }, true), null);
});

test("last run keeps the mission link and drops an unsafe link", () => {
  const shown = presentAutomation({
    ...pr,
    enabled: true,
    triggerId: "trg_new",
    editPath: "/?view=triggers&edit=" + encodeURIComponent("trg_new"),
    lastRun: {
      at: "2026-01-02T08:00:00.000Z",
      status: "fired",
      missionId: "msn_1",
      missionPath: "/?view=missions&mission=" + encodeURIComponent("msn_1"),
    },
  });
  assert.equal(shown.enabled, true);
  assert.equal(shown.locked, false);
  assert.equal(shown.hasRun, true);
  assert.equal(shown.statusLabel, "Ran");
  assert.equal(shown.editHref, "/?view=triggers&edit=" + encodeURIComponent("trg_new"));
  assert.equal(shown.missionHref, "/?view=missions&mission=" + encodeURIComponent("msn_1"));
  assert.ok(shown.timeText);

  const unsafe = presentAutomation({
    ...pr,
    enabled: true,
    managed: false,
    editPath: "javascript:alert(1)",
    lastRun: {
      at: "2026-01-02T08:00:00.000Z",
      status: "error",
      missionId: "msn_1",
      missionPath: "https://evil.example/phish",
    },
  });
  assert.equal(unsafe.locked, true);
  assert.equal(unsafe.editHref, null);
  assert.equal(unsafe.missionHref, null);
  assert.equal(unsafe.statusLabel, "Failed");
  assert.equal(safeAppPath("//evil.example"), null);
  assert.equal(safeAppPath("/\\evil"), null);
});

test("merge keeps the other template when one automation updates", () => {
  const next = mergeAutomation([pr, weekly], {
    ...pr,
    enabled: true,
    managed: true,
    triggerId: "trg_created",
    editPath: "/?view=triggers&edit=trg_created",
  });
  assert.equal(next[0].triggerId, "trg_created");
  assert.equal(next[0].enabled, true);
  assert.equal(next[1].templateKey, "weekly-audit");
  assert.equal(next[1].enabled, false);
  const untouched = mergeAutomation([pr, weekly], { templateKey: "missing", enabled: true });
  assert.equal(untouched[0], pr);
  assert.equal(untouched[1], weekly);
});

test("a project without a repository still offers both switches", () => {
  const missing = automationsWhenListFails("project has no default repository slug");
  assert.equal(missing.notice, "Add a repository slug first.");
  assert.deepEqual(missing.automations.map((row) => row.templateKey), ["pr-review", "weekly-audit"]);
  assert.equal(missing.automations.every((row) => row.enabled === false && row.managed === true), true);
  const branch = automationsWhenListFails("project base branch is not usable");
  assert.equal(branch.notice, "Set a base branch on the default repository.");
  assert.equal(automationsWhenListFails("socket hang up"), null);
});

test("repository and pre-existing errors stay short", () => {
  assert.match(friendlyAutomationError("project has no default repository slug"), /repository slug/i);
  assert.match(friendlyAutomationError("pre-existing trigger is not a project template"), /existing trigger/i);
  assert.equal(friendlyAutomationError("no project template trigger to disable"), "Nothing to turn off.");
  assert.equal(friendlyAutomationError("project base branch is not usable"), "Set a base branch on the default repository.");
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  ciSummary,
  ciTooltip,
  environmentRows,
  healthTone,
  latestDeploy,
  missionsSummary,
  missionsTooltip,
  overviewErrorText,
  presentOverview,
} from "./projectHealth.js";

const NOW = Date.parse("2027-01-02T12:00:00.000Z");

test("status colours follow the health vocabulary", () => {
  for (const word of ["healthy", "up", "ok", "pass", "passing", "success", "SUCCESS", "in-progress"]) {
    const tone = healthTone(word);
    assert.ok(tone === "good" || tone === "active", word + " -> " + tone);
  }
  assert.equal(healthTone("in_progress"), "active");
  assert.equal(healthTone("in progress"), "active");
  assert.equal(healthTone("queued"), "active");
  assert.equal(healthTone("running"), "active");
  assert.equal(healthTone("waiting"), "active");
  assert.equal(healthTone("pending"), "active");
  for (const word of ["unhealthy", "down", "fail", "failing", "error", "failure", "failed", "startup_failure"]) {
    assert.equal(healthTone(word), "bad", word);
  }
  for (const word of ["unknown", "unavailable", "cancelled", "canceled", "not_configured", "skipped", "mystery"]) {
    assert.equal(healthTone(word), "neutral", word);
  }
});

test("environment rows keep name, status, and latency only", () => {
  const rows = environmentRows([
    {
      id: "env_secret_1",
      externalId: "dokploy_app_9",
      name: "Production",
      health: { status: "ok", latencyMs: 41.2, checkedAt: "2027-01-02T11:00:00.000Z", error: "timeout" },
      deploy: { status: "success", at: "2027-01-02T10:00:00.000Z" },
    },
    { name: "", health: { status: "down", latencyMs: null } },
    { name: "Edge", health: { status: "ok", latencyMs: 0 } },
  ]);
  assert.deepEqual(rows, [
    { name: "Production", status: "ok", tone: "good", latencyMs: 41 },
    { name: "Environment", status: "down", tone: "bad", latencyMs: null },
    { name: "Edge", status: "ok", tone: "good", latencyMs: 0 },
  ]);
  assert.equal(JSON.stringify(rows).includes("env_secret_1"), false);
  assert.equal(JSON.stringify(rows).includes("dokploy_app_9"), false);
  assert.equal(JSON.stringify(rows).includes("checkedAt"), false);
  assert.equal(JSON.stringify(rows).includes("timeout"), false);
  assert.deepEqual(environmentRows(null), []);
});

test("CI degrades to unavailable and otherwise shows base run plus worst PR", () => {
  assert.equal(ciSummary(null).unavailable, true);
  assert.equal(ciSummary({ availability: "unavailable", baseBranch: "main", baseRun: { status: "completed", conclusion: "success" }, openPrs: [{ number: 4, title: "Secret", status: "failure" }] }).unavailable, true);
  assert.equal(ciTooltip(ciSummary({ availability: "unavailable" })), "CI status is unavailable.");

  const ci = ciSummary({
    availability: "ok",
    baseBranch: "main",
    baseRun: { status: "completed", conclusion: "success" },
    openPrs: [
      { number: 12, title: "Fix health\ncards", status: "success" },
      { number: 18, title: "Wait on CI", status: "pending" },
      { number: 21, title: "Broken build", status: "FAILURE" },
    ],
  });
  assert.equal(ci.unavailable, false);
  assert.equal(ci.baseBranch, "main");
  assert.equal(ci.baseLabel, "success");
  assert.equal(ci.baseTone, "good");
  assert.equal(ci.prCount, 3);
  assert.equal(ci.prCountLabel, "3 PRs");
  assert.equal(ci.worstLabel, "failure");
  assert.equal(ci.worstTone, "bad");
  assert.equal(ci.prs[0].title, "Fix health cards");
  assert.equal(ci.prs[0].number, "12");
  assert.match(ciTooltip(ci), /#12 · Fix health cards · success/);
  assert.match(ciTooltip(ci), /#21 · Broken build · failure/);
  assert.equal(ciTooltip(ci).includes("http"), false);

  const quiet = ciSummary({ availability: "ok", baseBranch: "main", baseRun: null, openPrs: [] });
  assert.equal(quiet.baseLabel, "none");
  assert.equal(quiet.prCountLabel, "0 PRs");
  assert.equal(quiet.worstLabel, "none");

  const running = ciSummary({ availability: "available", baseBranch: "develop", baseRun: { status: "in_progress", conclusion: "" }, openPrs: [] });
  assert.equal(running.baseLabel, "in progress");
  assert.equal(running.baseTone, "active");
});

test("last deploy picks the newest readable status", () => {
  assert.equal(latestDeploy([]).kind, "not_configured");
  assert.equal(latestDeploy([{ name: "Staging", deploy: { status: "not_configured", at: null } }]).label, "not configured");
  assert.equal(latestDeploy([
    { name: "Staging", deploy: { status: "unavailable", at: null } },
    { name: "Production", deploy: { status: "not_configured", at: null } },
  ]).kind, "unavailable");

  const latest = latestDeploy([
    { id: "env_old", name: "Staging", externalId: "ext_1", deploy: { status: "success", at: "2027-01-01T00:00:00.000Z" } },
    { id: "env_new", name: "Production", deploy: { status: "failure", at: "2027-01-02T09:00:00.000Z" } },
    { name: "Preview", deploy: { status: "unavailable", at: "2027-01-02T11:00:00.000Z" } },
  ], NOW);
  assert.equal(latest.kind, "status");
  assert.equal(latest.label, "failure");
  assert.equal(latest.tone, "bad");
  assert.equal(latest.name, "Production");
  assert.equal(latest.timeLabel, "3h ago");
  assert.equal(JSON.stringify(latest).includes("env_new"), false);
  assert.equal(JSON.stringify(latest).includes("ext_1"), false);

  const onlyNullTimes = latestDeploy([
    { name: "A", deploy: { status: "running", at: null } },
    { name: "B", deploy: { status: "success", at: null } },
  ], NOW);
  assert.equal(onlyNullTimes.name, "B");
  assert.equal(onlyNullTimes.timeLabel, "");
});

test("mission success and spend windows", () => {
  const empty = missionsSummary({ successRate: null, done: 0, failed: 0, stopped: 0, spend7dUsd: 0, spend30dUsd: 0 });
  assert.equal(empty.percentLabel, "—");
  assert.equal(empty.tone, "neutral");
  assert.equal(empty.spend7dLabel, "$0.00");
  assert.equal(empty.spend30dLabel, "$0.00");

  const mixed = missionsSummary({ successRate: 0.666, done: 2, failed: 1, stopped: 0, spend7dUsd: 1.2, spend30dUsd: 4 });
  assert.equal(mixed.percentLabel, "67%");
  assert.equal(mixed.tone, "active");
  assert.equal(mixed.spend7dLabel, "$1.20");
  assert.equal(mixed.spend30dLabel, "$4.00");
  assert.equal(missionsTooltip(mixed), "2 done · 1 failed · 0 stopped\n7d $1.20 · 30d $4.00");

  assert.equal(missionsSummary({ successRate: 1, done: 3, failed: 0, stopped: 0 }).tone, "good");
  assert.equal(missionsSummary({ successRate: 0, done: 0, failed: 2, stopped: 1 }).percentLabel, "0%");
  assert.equal(missionsSummary({ successRate: 0, done: 0, failed: 2, stopped: 1 }).tone, "bad");
  assert.equal(missionsSummary({}).percentLabel, "—");
  assert.equal(missionsSummary({ spend7dUsd: "nope", spend30dUsd: null }).spend7dLabel, "$0.00");
});

test("overview presentation drops ids, secrets, and cache timestamps", () => {
  const view = presentOverview({
    id: "prj_internal",
    fetchedAt: "2027-01-02T11:59:00.000Z",
    environments: [{
      id: "env_1",
      externalId: "app_tok_123",
      name: "Production",
      health: { status: "ok", latencyMs: 12, checkedAt: "2027-01-02T11:59:00.000Z" },
      deploy: { status: "success", at: "2027-01-02T08:00:00.000Z" },
    }],
    ci: {
      availability: "ok",
      baseBranch: "main",
      baseRun: { status: "completed", conclusion: "success", url: "https://github.com/acme/repo/actions/1" },
      openPrs: [{ number: 7, title: "Ship it", status: "pending", id: "pr_node_1" }],
    },
    missions: { successRate: 0.5, done: 1, failed: 1, stopped: 0, spend7dUsd: 0.5, spend30dUsd: 2.5 },
  }, NOW);
  const blob = JSON.stringify(view);
  for (const hidden of ["prj_internal", "env_1", "app_tok_123", "fetchedAt", "checkedAt", "pr_node_1", "github.com"]) {
    assert.equal(blob.includes(hidden), false, hidden);
  }
  assert.equal(view.environments[0].latencyMs, 12);
  assert.equal(view.deploy.label, "success");
  assert.equal(view.deploy.timeLabel, "4h ago");
  assert.equal(view.ci.prs[0].number, "7");
  assert.equal(view.missions.percentLabel, "50%");
});

test("corrupt overview input degrades without throwing", () => {
  const view = presentOverview({ environments: "nope", ci: "nope", missions: "nope" });
  assert.deepEqual(view.environments, []);
  assert.equal(view.ci.unavailable, true);
  assert.equal(view.deploy.kind, "not_configured");
  assert.equal(view.missions.percentLabel, "—");
  assert.equal(presentOverview(null).missions.spend7dLabel, "$0.00");
  assert.equal(presentOverview(["nope"]).ci.baseLabel, "unavailable");
});

test("overview errors stay short and never echo a dump", () => {
  assert.equal(overviewErrorText(new Error("Project not found")), "Project not found");
  assert.equal(overviewErrorText(new Error("HTTP 404")), "HTTP 404");
  assert.equal(overviewErrorText(new Error("dokploy token sk-live at /srv/app.js:12")), "Overview unavailable");
  assert.equal(overviewErrorText(new Error("Bearer secret in gh stderr")), "Overview unavailable");
  assert.equal(overviewErrorText(new Error("x".repeat(200))), "Overview unavailable");
  assert.equal(overviewErrorText(""), "Overview unavailable");
});

test("open PR CI uses the conclusion returned by the overview API", () => {
  const summary = ciSummary({
    availability: "available",
    openPrs: [
      { number: 1, title: "Running", status: "in_progress", conclusion: null },
      { number: 2, title: "Failing", status: "completed", conclusion: "failure" },
      { number: 3, title: "Passing", status: "completed", conclusion: "success" },
    ],
  });
  assert.deepEqual(summary.prs.map((p) => [p.status, p.tone]), [
    ["in progress", "active"],
    ["failure", "bad"],
    ["success", "good"],
  ]);
  assert.equal(summary.worstTone, "bad");
});

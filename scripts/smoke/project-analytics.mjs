
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SWARM_DATA_DIR = mkdtempSync(join(tmpdir(), "swarm-analytics-smoke-"));
import express from "express";
import { getProjectAnalytics, clearProjectOverviewCache } from "../../server/store/project-overview.js";
import { mountProjects } from "../../server/routes/projects.js";

const now = () => Date.parse("2027-01-02T12:00:00Z");
const project = {
  id: "p1",
  repos: [{ slug: "owner/repo", isDefault: true }],
  environments: [{ provider: "Dokploy", externalId: "external-secret-id" }],
};
const missions = [
  { projectIds: ["p1"], title: "Build feature", prUrl: "https://github.com/owner/repo/pull/1", createdAt: "2027-01-01T22:30:00Z", startedAt: "2027-01-01T22:30:00Z", finishedAt: "2027-01-01T22:40:00Z", status: "done", tokens: 120 },
  { projectIds: ["p1"], title: "PR review #2", createdAt: "2027-01-02T10:00:00Z", status: "running", tokens: 30 },
  { projectIds: ["other"], title: "Other", createdAt: "2027-01-02T10:00:00Z", tokens: 999 },
];
const execGh = async (args) => {
  if (args[0] === "pr") return JSON.stringify([{ number: 1, headRefName: "feat/build", state: "MERGED", createdAt: "2027-01-01T10:00:00Z", mergedAt: "2027-01-01T11:00:00Z", closedAt: "2027-01-01T11:00:00Z" }]);
  if (args[0] === "run") return JSON.stringify([{ databaseId: 7, headBranch: "feat/build", status: "completed", conclusion: "success", createdAt: "2027-01-01T10:00:00Z", startedAt: "2027-01-01T10:00:00Z", updatedAt: "2027-01-01T10:02:00Z" }]);
  throw new Error("unexpected command");
};
const deployments = async () => ({
  ok: true,
  text: async () => JSON.stringify([{ status: "done", createdAt: "2027-01-01T12:00:00Z", logPath: "/secret/log", deploymentId: "secret-deployment" }]),
});
const deps = {
  getProject: (id) => id === "p1" ? project : id === "empty" ? { id: "empty" } : null,
  listMissions: () => missions,
  execGh, now,
  env: { DOKPLOY_API_URL: "https://dokploy.example.test", DOKPLOY_API_TOKEN: "secret-token" },
  fetchImpl: deployments,
};

clearProjectOverviewCache();
const result = await getProjectAnalytics("p1", deps);
assert.equal(result.missions.length, 2);
assert.deepEqual(result.missions.map((m) => m.type), ["code", "review"]);
assert.equal(result.missions[0].durationSec, 600);
assert.equal(result.missions[1].durationSec, null);
assert.equal(result.pulls.items[0].state, "merged");
assert.equal(result.runs.items[0].durationSec, 120);
assert.deepEqual(result.deploys, { availability: "ok", items: [{ at: "2027-01-01T12:00:00.000Z", status: "done" }] });
assert.doesNotMatch(JSON.stringify(result), /secret|logPath|external-secret-id/);

const empty = await getProjectAnalytics("empty", { ...deps, execGh: async () => { throw new Error("should not call"); } });
assert.deepEqual(empty.missions, []);
assert.equal(empty.pulls.availability, "no_repo");
assert.equal(empty.deploys.availability, "not_configured");

const app = express();
mountProjects(app, { analytics: (id) => getProjectAnalytics(id, { ...deps, force: true, execGh: async () => { throw new Error("gh stderr secret-token"); } }) });
const server = await new Promise((resolve) => {
  const s = app.listen(0, "127.0.0.1", () => resolve(s));
});
try {
  const base = "http://127.0.0.1:" + server.address().port;
  const response = await fetch(base + "/api/projects/p1/analytics");
  assert.equal(response.status, 200);
  const body = await response.json();
  // GitHub failed on refresh: the previously loaded data stays.
  assert.equal(body.pulls.availability, "ok");
  assert.equal(body.runs.availability, "ok");
  assert.equal(body.runs.items.length, 1);
  assert.doesNotMatch(JSON.stringify(body), /secret|stderr/);
  assert.equal((await fetch(base + "/api/projects/missing/analytics")).status, 404);
} finally {
  await new Promise((resolve) => server.close(resolve));
}
clearProjectOverviewCache();
{
  const failed = await getProjectAnalytics("p2", {
    ...deps,
    getProject: (id) => id === "p2" ? { ...project, id: "p2", repos: [{ slug: "owner/other", isDefault: true }] } : null,
    execGh: async () => { throw new Error("gh down"); },
  });
  assert.equal(failed.pulls.availability, "unavailable");
  assert.equal(failed.runs.availability, "unavailable");
}

console.log("project analytics aggregation: ok");

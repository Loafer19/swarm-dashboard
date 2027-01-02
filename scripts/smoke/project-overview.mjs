#!/usr/bin/env node
// Project overview aggregation. gh and Dokploy are stubbed: no live calls.
// project overview aggregation
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { mountProjects } from "../../server/routes/projects.js";
import {
  clearProjectOverviewCache,
  getProjectOverview,
  githubBranchName,
  readDokployDeployment,
  rollupPrCi,
} from "../../server/store/project-overview.js";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const TOKEN = "dokploy-test-token";
const GH_SECRET = "ghs_SECRET";
const EXTERNAL_ID = "app_123";

function iso(ms) {
  return new Date(ms).toISOString();
}

function assertKeys(obj, keys) {
  assert.deepEqual(Object.keys(obj).sort(), [...keys].sort());
}

function walkKeys(value, bad, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  const entries = Array.isArray(value) ? value.entries() : Object.entries(value);
  for (const [key, child] of entries) {
    if (!Array.isArray(value) && /token|authorization|externalid|secret|stderr|password|api[-_]?key|logpath|deploymentid|^error$/i.test(String(key))) {
      bad.push(String(key));
    }
    walkKeys(child, bad, seen);
  }
}

function assertClean(body, fragments) {
  const raw = JSON.stringify(body);
  const bad = [];
  walkKeys(body, bad);
  assert.deepEqual(bad, [], "forbidden keys");
  for (const fragment of fragments) {
    assert.equal(raw.includes(fragment), false, "payload contains " + fragment);
  }
}

function missionsFor(projectId, now, extra = []) {
  return [
    {
      id: "m-done",
      status: "done",
      archived: true,
      projectIds: [projectId],
      finishedAt: iso(now - 2 * DAY),
      costUsd: 4,
      secret: GH_SECRET,
      cycleMetrics: [
        { cycle: 1, at: iso(now - 2 * DAY), totalCostUsd: 1.5, cycleCostUsd: 1.5 },
        // cycleCostUsd is deliberately too high. Spend must follow totalCostUsd deltas.
        { cycle: 2, at: iso(now - 1 * DAY), totalCostUsd: 4, cycleCostUsd: 4 },
      ],
    },
    {
      id: "m-failed",
      status: "failed",
      projectIds: [projectId],
      finishedAt: iso(now - 10 * DAY),
      costUsd: 6,
    },
    {
      id: "m-running",
      status: "running",
      projectIds: [projectId],
      createdAt: iso(now - 1 * DAY),
      updatedAt: iso(now - 1 * DAY),
      finishedAt: null,
      costUsd: 2,
    },
    {
      id: "m-budget",
      status: "budget_stopped",
      projectIds: [projectId],
      finishedAt: iso(now - 1 * DAY),
      costUsd: 0,
    },
    {
      id: "m-cancelled",
      status: "cancelled",
      projectIds: [projectId],
      finishedAt: iso(now - 3 * DAY),
      costUsd: 0,
    },
    {
      id: "m-error",
      status: "error",
      projectIds: [projectId],
      finishedAt: iso(now - 1 * DAY),
      costUsd: 0,
    },
    {
      id: "m-old",
      status: "running",
      projectIds: [projectId],
      createdAt: iso(now - 40 * DAY),
      updatedAt: iso(now - 40 * DAY),
      costUsd: 50,
    },
    {
      id: "m-other",
      status: "done",
      projectIds: ["proj-other"],
      finishedAt: iso(now - 1 * DAY),
      costUsd: 100,
      note: TOKEN,
    },
    ...extra,
  ];
}

function projectFixture(id = "p1") {
  return {
    id,
    name: "Overview",
    repos: [{ slug: "ok/repo", baseBranch: "origin/main", isDefault: true, path: "/data/repos/example" }],
    environments: [
      { id: "env_production", name: "Production", provider: "Dokploy", externalId: EXTERNAL_ID, healthzUrl: "http://example.test/health" },
      { id: "env_preview", name: "Preview", provider: "Vercel", externalId: "ext-preview", healthzUrl: "" },
      { id: "env_staging", name: "Staging", provider: "Dokploy", externalId: "", healthzUrl: "" },
    ],
  };
}

function checkedAt() {
  return "2026-12-30T11:59:00.000Z";
}

function healthFixture() {
  return {
    projectId: "p1",
    checkedAt: checkedAt(),
    environments: [
      {
        envId: "env_production",
        name: "Production",
        status: "ok",
        latencyMs: 42,
        checkedAt: checkedAt(),
        externalId: EXTERNAL_ID,
        error: "probe-should-stay-server-side",
        provider: "Dokploy",
        healthzUrl: "http://example.test/health",
      },
      { envId: "env_preview", name: "Preview", status: "unknown", latencyMs: null, checkedAt: checkedAt() },
      { envId: "env_staging", name: "Staging", status: "down", latencyMs: 10, checkedAt: checkedAt(), error: "timeout" },
    ],
  };
}

function ghPayloads() {
  const runs = JSON.stringify([{
    name: "CI",
    status: "completed",
    conclusion: "success",
    url: "https://github.com/ok/repo/actions/runs/99?token=" + GH_SECRET,
    updatedAt: "2026-12-30T11:00:00.000Z",
    databaseId: 99,
    headBranch: "main",
  }]);
  const prs = JSON.stringify([
    {
      number: 12,
      title: "Overview\ninternal",
      url: "javascript:alert(1)",
      statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "test" }],
    },
    ...Array.from({ length: 24 }, (_, i) => ({
      number: 100 + i,
      title: "extra " + i,
      url: "https://github.com/ok/repo/pull/" + (100 + i),
      statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
    })),
  ]);
  return { runs, prs };
}

function createRouter() {
  const routes = [];
  const app = {
    get(route, handler) { routes.push(["GET", route, handler]); },
    post(route, handler) { routes.push(["POST", route, handler]); },
    put(route, handler) { routes.push(["PUT", route, handler]); },
    delete(route, handler) { routes.push(["DELETE", route, handler]); },
  };
  async function request(method, urlPath) {
    const pathname = urlPath.split("?")[0];
    const got = pathname.split("/");
    const found = routes.find(([m, route]) => {
      if (m !== method) return false;
      const want = route.split("/");
      return want.length === got.length && want.every((seg, i) => seg.startsWith(":") || seg === got[i]);
    });
    if (!found) return { status: 404, body: { error: "not_found" } };
    const params = {};
    found[1].split("/").forEach((seg, i) => {
      if (seg.startsWith(":")) params[seg.slice(1)] = decodeURIComponent(got[i]);
    });
    let status = 200;
    let payload;
    const res = {
      status(code) { status = code; return res; },
      json(body) { payload = body; },
    };
    await found[2]({ params, query: {}, body: {} }, res);
    return { status, body: payload };
  }
  return { app, request };
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

clearProjectOverviewCache();

assert.equal(githubBranchName("origin/main"), "main");
assert.equal(githubBranchName("origin/../main"), null);
assert.deepEqual(rollupPrCi([{ status: "COMPLETED", conclusion: "FAILURE" }]), { status: "completed", conclusion: "failure" });
assert.deepEqual(rollupPrCi([{ status: "IN_PROGRESS", conclusion: "" }]), { status: "in_progress", conclusion: null });
assert.deepEqual(rollupPrCi([]), { status: null, conclusion: null });

{
  const calls = [];
  let fetches = 0;
  const { runs, prs } = ghPayloads();
  const fetched = [];
  const body = await getProjectOverview("p1", {
    now: () => NOW,
    ttlMs: 60_000,
    getProject: () => projectFixture("p1"),
    checkHealth: async () => healthFixture(),
    listMissions: () => missionsFor("p1", NOW),
    execGh: async (args) => {
      calls.push(args);
      if (args[0] === "run") return runs;
      if (args[0] === "pr") return prs;
      throw new Error("unexpected gh");
    },
    readDeploy: (externalId) => readDokployDeployment(externalId, {
      env: { DOKPLOY_API_URL: "https://dokploy.example.test", DOKPLOY_API_TOKEN: TOKEN },
      fetchImpl: async (url, opts) => {
        fetches += 1;
        fetched.push({ url, key: opts.headers["x-api-key"] });
        assert.equal(String(url).includes(TOKEN), false);
        assert.equal(url, "https://dokploy.example.test/api/deployment.all?applicationId=" + EXTERNAL_ID);
        return {
          ok: true,
          async text() {
            return JSON.stringify([
              { status: "running", createdAt: "2026-12-01T00:00:00.000Z", logPath: "/logs/old", deploymentId: "dep_old" },
              {
                status: "success",
                createdAt: "2026-12-30T10:00:00.000Z",
                completedAt: "2026-12-30T10:05:00.000Z",
                deploymentId: "dep_secret",
                applicationId: EXTERNAL_ID,
                logPath: "/logs/dep_secret.log",
              },
            ]);
          },
        };
      },
    }),
  });

  assertKeys(body, ["environments", "ci", "missions"]);
  assert.equal(body.environments.length, 3);
  const prod = body.environments[0];
  assert.equal(prod.id, "env_production");
  assert.equal(prod.name, "Production");
  assertKeys(prod, ["id", "name", "health", "deploy"]);
  assertKeys(prod.health, ["status", "latencyMs", "checkedAt"]);
  assert.equal(prod.health.status, "ok");
  assert.equal(prod.health.latencyMs, 42);
  assert.equal(prod.health.checkedAt, checkedAt());
  assert.deepEqual(prod.deploy, { status: "success", at: "2026-12-30T10:05:00.000Z" });
  assert.equal(body.environments[1].health.status, "unknown");
  assert.equal(body.environments[1].health.latencyMs, null);
  assert.deepEqual(body.environments[1].deploy, { status: "not_configured", at: null });
  assert.equal(body.environments[2].health.status, "down");
  assert.equal(body.environments[2].health.latencyMs, 10);
  assert.deepEqual(body.environments[2].deploy, { status: "not_configured", at: null });

  assert.equal(body.ci.availability, "ok");
  assert.equal(body.ci.baseBranch, "main");
  assert.deepEqual(body.ci.baseRun, {
    name: "CI",
    status: "completed",
    conclusion: "success",
    url: "https://github.com/ok/repo/actions/runs/99",
    updatedAt: "2026-12-30T11:00:00.000Z",
  });
  assert.equal(body.ci.openPrs.length, 20);
  assert.equal(body.ci.openPrs[0].number, 12);
  assert.equal(body.ci.openPrs[0].title, "Overview internal");
  assert.equal(body.ci.openPrs[0].url, null);
  assert.equal(body.ci.openPrs[0].status, "completed");
  assert.equal(body.ci.openPrs[0].conclusion, "success");
  assert.equal(body.ci.openPrs.some((pr) => pr.number === 100 + 19), false);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes("--branch") && calls[0].includes("main") && calls[0].includes("--limit") && calls[0][calls[0].indexOf("--limit") + 1] === "1");
  assert.ok(calls[1].includes("--limit") && calls[1][calls[1].indexOf("--limit") + 1] === "20");
  assert.equal(fetches, 1);
  assert.equal(fetched[0].key, TOKEN);

  assert.equal(body.missions.done, 1);
  assert.equal(body.missions.failed, 1);
  assert.equal(body.missions.stopped, 0);
  assert.equal(body.missions.successRate, 0.5);
  assert.equal(body.missions.spend7dUsd, 6);
  assert.equal(body.missions.spend30dUsd, 12);
  assertClean(body, [TOKEN, GH_SECRET, EXTERNAL_ID, "ext-preview", "dep_secret", "/logs/old", "x-api-key", "Authorization", "probe-should-stay-server-side"]);

  const again = await getProjectOverview("p1", {
    now: () => NOW + 1000,
    ttlMs: 60_000,
    getProject: () => projectFixture("p1"),
    checkHealth: async () => { throw new Error("cache miss"); },
    listMissions: () => { throw new Error("cache miss"); },
    execGh: async () => { throw new Error("cache miss"); },
  });
  assert.equal(again.missions.successRate, 0.5);
  again.environments[0].name = "hacked";
  again.ci.openPrs.push({ number: 1 });
  const cached = await getProjectOverview("p1", {
    now: () => NOW + 2000,
    ttlMs: 60_000,
    getProject: () => projectFixture("p1"),
    checkHealth: async () => { throw new Error("cache miss"); },
    execGh: async () => { throw new Error("cache miss"); },
  });
  assert.equal(cached.environments[0].name, "Production");
  assert.equal(cached.ci.openPrs.length, 20);
}

clearProjectOverviewCache();

{
  let t = 0;
  let checks = 0;
  const deps = {
    now: () => t,
    getProject: () => ({ id: "p-ttl", repos: [], environments: [] }),
    checkHealth: async () => { checks += 1; return { environments: [] }; },
    listMissions: () => [],
    execGh: async () => "[]",
  };
  await getProjectOverview("p-ttl", deps);
  t = 29_999;
  await getProjectOverview("p-ttl", deps);
  assert.equal(checks, 1, "default overview cache is 30s");
  t = 30_000;
  await getProjectOverview("p-ttl", deps);
  assert.equal(checks, 2);
  clearProjectOverviewCache("p-ttl");
  checks = 0;
  t = 0;
  await getProjectOverview("p-ttl", { ...deps, ttlMs: 60_000 });
  t = 59_999;
  await getProjectOverview("p-ttl", { ...deps, ttlMs: 60_000 });
  assert.equal(checks, 1, "explicit TTL matches the health cache");
  t = 60_000;
  await getProjectOverview("p-ttl", { ...deps, ttlMs: 60_000 });
  assert.equal(checks, 2);
}

clearProjectOverviewCache();

{
  let gets = 0;
  const missing = async () => getProjectOverview("missing", {
    getProject: () => { gets += 1; const error = new Error("project not found"); error.status = 404; throw error; },
    checkHealth: async () => { throw new Error("probed a missing project"); },
    execGh: async () => { throw new Error("gh ran for a missing project"); },
  });
  await assert.rejects(missing, (error) => error.status === 404 && error.message === "project not found");
  await assert.rejects(missing, (error) => error.status === 404);
  assert.equal(gets, 2, "404 is not cached");
}

{
  let checks = 0;
  const down = () => getProjectOverview("p-down", {
    now: () => NOW,
    getProject: () => projectFixture("p-down"),
    checkHealth: async () => { checks += 1; const error = new Error("store down"); error.status = 503; throw error; },
    listMissions: () => [],
    execGh: async () => "[]",
  });
  await assert.rejects(down, (error) => error.status === 503 && error.message === "store down");
  await assert.rejects(down, (error) => error.status === 503);
  assert.equal(checks, 2, "failed overview is not cached");
}

{
  const router = createRouter();
  mountProjects(router.app, {
    overview: (id) => getProjectOverview(id, {
      now: () => NOW,
      ttlMs: 0,
      getProject: (pid) => {
        if (pid !== "p-http") { const error = new Error("project not found"); error.status = 404; throw error; }
        return { ...projectFixture("p-http"), repos: [] };
      },
      checkHealth: async () => ({ environments: [{ envId: "env_production", status: "ok", latencyMs: 7, checkedAt: checkedAt() }, { envId: "env_preview", status: "unknown", latencyMs: null, checkedAt: null }, { envId: "env_staging", status: "down", latencyMs: null, checkedAt: null }] }),
      listMissions: () => [],
      execGh: async () => { throw new Error("no repo"); },
      env: {},
    }),
  });
  const missing = await router.request("GET", "/api/projects/missing/overview");
  assert.equal(missing.status, 404);
  assert.equal(typeof missing.body.error, "string");
  assert.equal(missing.body.environments, undefined);
  const ok = await router.request("GET", "/api/projects/p-http/overview");
  assert.equal(ok.status, 200);
  assertKeys(ok.body, ["environments", "ci", "missions"]);
  assert.equal(ok.body.ci.availability, "unavailable");
  assert.equal(ok.body.ci.baseBranch, null);
  assert.equal(ok.body.ci.baseRun, null);
  assert.deepEqual(ok.body.ci.openPrs, []);
  assert.equal(ok.body.missions.successRate, null);
  assert.equal(ok.body.missions.spend7dUsd, 0);
  assert.equal(ok.body.missions.spend30dUsd, 0);
  assert.equal(ok.body.environments[0].health.latencyMs, 7);
  assert.equal(ok.body.environments[1].deploy.status, "not_configured");
  assert.equal(ok.body.environments[2].deploy.status, "not_configured");
}

clearProjectOverviewCache();

{
  let fetches = 0;
  const body = await getProjectOverview("p-gh", {
    now: () => NOW,
    ttlMs: 0,
    getProject: () => projectFixture("p-gh"),
    checkHealth: async () => healthFixture(),
    listMissions: () => missionsFor("p-gh", NOW),
    execGh: async () => { const error = new Error("API rate limit exceeded " + GH_SECRET + "\nCommand failed: gh pr list"); error.code = "GH_FAILED"; throw error; },
    readDeploy: async () => { fetches += 1; return { status: "success", at: "2026-12-30T10:05:00.000Z", externalId: EXTERNAL_ID, token: TOKEN }; },
  });
  assert.equal(body.ci.availability, "unavailable");
  assert.equal(body.ci.baseBranch, null);
  assert.equal(body.ci.baseRun, null);
  assert.deepEqual(body.ci.openPrs, []);
  assert.equal(body.environments.length, 3);
  assert.equal(body.environments[0].deploy.status, "success");
  assert.equal(body.environments[0].health.latencyMs, 42);
  assert.equal(body.missions.successRate, 0.5);
  assert.equal(body.missions.spend7dUsd, 6);
  assert.equal(body.missions.spend30dUsd, 12);
  assert.equal(fetches, 1);
  assertClean(body, [GH_SECRET, "rate limit", "Command failed", TOKEN, EXTERNAL_ID]);
}

{
  let fetches = 0;
  const noCreds = await readDokployDeployment(EXTERNAL_ID, {
    env: {},
    fetchImpl: async () => { fetches += 1; throw new Error("network"); },
  });
  assert.deepEqual(noCreds, { status: "unavailable", at: null });
  const badId = await readDokployDeployment("../" + TOKEN, {
    env: { DOKPLOY_API_URL: "https://dokploy.example.test", DOKPLOY_API_TOKEN: TOKEN },
    fetchImpl: async () => { fetches += 1; throw new Error("network"); },
  });
  assert.deepEqual(badId, { status: "unavailable", at: null });
  const empty = await readDokployDeployment(EXTERNAL_ID, {
    env: { DOKPLOY_API_URL: "https://dokploy.example.test", DOKPLOY_API_TOKEN: TOKEN },
    fetchImpl: async () => ({ ok: true, async text() { return "[]"; } }),
  });
  assert.deepEqual(empty, { status: "unavailable", at: null });
  const httpFail = await readDokployDeployment(EXTERNAL_ID, {
    env: { DOKPLOY_API_URL: "http://169.254.169.254", DOKPLOY_API_TOKEN: TOKEN },
    fetchImpl: async () => { fetches += 1; throw new Error("metadata"); },
  });
  assert.deepEqual(httpFail, { status: "unavailable", at: null });
  assert.equal(fetches, 0, "Dokploy is not called without a safe base, id and token");
}

{
  const body = await getProjectOverview("p-empty", {
    now: () => NOW,
    ttlMs: 0,
    getProject: () => ({ id: "p-empty", repos: [{ slug: "", baseBranch: "origin/main" }], environments: [] }),
    checkHealth: async () => ({ environments: [] }),
    listMissions: () => [{ id: "run", status: "running", projectIds: ["p-empty"], costUsd: 3, updatedAt: iso(NOW - DAY) }],
    execGh: async () => { throw new Error("gh should not run without a repo slug"); },
  });
  assert.equal(body.ci.availability, "unavailable");
  assert.equal(body.missions.successRate, null);
  assert.equal(body.missions.done, 0);
  assert.equal(body.missions.spend7dUsd, 3);
  assert.equal(body.missions.spend30dUsd, 3);
}

// Real store, real checkHealth cache, fake gh binary and a local Dokploy/health stub.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-overview-"));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-overview-gh-"));
  const ghLog = path.join(dir, "gh.log");
  const prev = {
    data: process.env.SWARM_DATA_DIR,
    path: process.env.PATH,
    private: process.env.SWARM_HEALTHCHECK_ALLOW_PRIVATE,
    url: process.env.DOKPLOY_API_URL,
    token: process.env.DOKPLOY_API_TOKEN,
  };
  const hits = { health: 0, deploy: 0 };
  const stub = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/health") {
      hits.health += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    if (url.pathname === "/api/deployment.all") {
      hits.deploy += 1;
      if (req.headers["x-api-key"] !== TOKEN) {
        res.writeHead(401);
        res.end("unauthorized");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([
        { status: "running", createdAt: "2026-12-01T00:00:00.000Z", logPath: "/logs/old" },
        { status: "success", completedAt: "2026-12-30T10:05:00.000Z", deploymentId: "dep_secret", applicationId: url.searchParams.get("applicationId") },
      ]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh
printf '%s\\n' "$*" >> ${ghLog}
repo=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--repo" ]; then repo=$arg; fi
  prev=$arg
done
if [ "$repo" = "fail/repo" ]; then
  echo "API rate limit exceeded ${GH_SECRET}" >&2
  exit 1
fi
case "$1" in
  run) printf '%s\\n' '[{"name":"CI","status":"completed","conclusion":"success","url":"https://github.com/ok/repo/actions/runs/99","updatedAt":"2026-12-30T11:00:00.000Z"}]' ;;
  pr) printf '%s\\n' '[{"number":12,"title":"Overview","url":"https://github.com/ok/repo/pull/12","statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"}]}]' ;;
  *) echo "unexpected gh" >&2; exit 1 ;;
esac
`, { mode: 0o755 });
  try {
    const stubPort = await listen(stub);
    process.env.SWARM_DATA_DIR = dir;
    process.env.PATH = bin + path.delimiter + (process.env.PATH || "");
    process.env.SWARM_HEALTHCHECK_ALLOW_PRIVATE = "1";
    process.env.DOKPLOY_API_URL = "http://127.0.0.1:" + stubPort;
    process.env.DOKPLOY_API_TOKEN = TOKEN;
    const { createProjects, HEALTH_TTL_MS } = await import("../../server/store/projects.js");
    assert.equal(HEALTH_TTL_MS, 60_000);
    const projects = createProjects();
    const created = projects.create({
      name: "Overview Live",
      repos: [{ slug: "ok/repo", baseBranch: "origin/main", isDefault: true }],
      environments: [
        { id: "env_production", name: "Production", url: "http://127.0.0.1:" + stubPort, healthzUrl: "http://127.0.0.1:" + stubPort + "/health", provider: "Dokploy", externalId: EXTERNAL_ID },
        { id: "env_preview", name: "Preview", provider: "Vercel", externalId: "ext-preview" },
        { id: "env_staging", name: "Staging", provider: "Dokploy", externalId: "" },
      ],
    });
    const failed = projects.create({
      name: "Overview Fail",
      repos: [{ slug: "fail/repo", baseBranch: "origin/main", isDefault: true }],
      environments: [{ id: "env_other", name: "Other", provider: "Vercel", externalId: "ext-other" }],
    });
    const now = Date.now();
    projects.setMissions({
      list: () => missionsFor(created.id, now, [{ id: "m-fail-run", status: "running", projectIds: [failed.id], costUsd: 0, updatedAt: iso(now) }]),
    });
    clearProjectOverviewCache();
    const router = createRouter();
    mountProjects(router.app, projects);
    const call = (id) => router.request("GET", "/api/projects/" + id + "/overview");
    const first = await call(created.id);
    assert.equal(first.status, 200);
    const prod = first.body.environments.find((env) => env.name === "Production");
    assert.equal(prod.health.status, "ok");
    assert.equal(typeof prod.health.latencyMs, "number");
    assert.ok(prod.health.latencyMs >= 0 && prod.health.latencyMs < 4000);
    assert.equal(typeof prod.health.checkedAt, "string");
    assert.deepEqual(prod.deploy, { status: "success", at: "2026-12-30T10:05:00.000Z" });
    assert.equal(first.body.environments.find((env) => env.name === "Preview").deploy.status, "not_configured");
    assert.equal(first.body.environments.find((env) => env.name === "Staging").deploy.status, "not_configured");
    assert.equal(first.body.ci.availability, "ok");
    assert.equal(first.body.ci.baseBranch, "main");
    assert.equal(first.body.ci.baseRun.name, "CI");
    assert.equal(first.body.ci.baseRun.conclusion, "success");
    assert.equal(first.body.ci.openPrs.length, 1);
    assert.equal(first.body.ci.openPrs[0].number, 12);
    assert.equal(first.body.missions.successRate, 0.5);
    assert.equal(first.body.missions.done, 1);
    assert.equal(first.body.missions.failed, 1);
    assert.equal(first.body.missions.stopped, 0);
    assert.equal(first.body.missions.spend7dUsd, 6);
    assert.equal(first.body.missions.spend30dUsd, 12);
    assertClean(first.body, [TOKEN, GH_SECRET, EXTERNAL_ID, "ext-preview", "dep_secret", "/logs/old", "x-api-key", "Authorization"]);
    assert.equal(hits.health, 1);
    assert.equal(hits.deploy, 1);

    const second = await call(created.id);
    assert.equal(second.body.ci.baseRun.name, "CI");
    assert.equal(hits.health, 1, "overview cache does not probe again");
    assert.equal(hits.deploy, 1);

    clearProjectOverviewCache(created.id);
    const third = await call(created.id);
    assert.equal(third.body.environments.find((env) => env.name === "Production").health.status, "ok");
    assert.equal(hits.health, 1, "second aggregate reuses checkHealth cache");
    assert.equal(hits.deploy, 2);

    projects.update(created.id, { name: "Overview Live 2" });
    const fourth = await call(created.id);
    assert.equal(fourth.body.ci.availability, "ok");
    assert.equal(hits.health, 1);
    assert.equal(hits.deploy, 3);

    const ghFail = await call(failed.id);
    assert.equal(ghFail.status, 200);
    assert.equal(ghFail.body.ci.availability, "unavailable");
    assert.equal(ghFail.body.ci.baseBranch, null);
    assert.equal(ghFail.body.ci.baseRun, null);
    assert.deepEqual(ghFail.body.ci.openPrs, []);
    assert.equal(ghFail.body.environments[0].deploy.status, "not_configured");
    assert.equal(ghFail.body.missions.successRate, null);
    assert.equal(ghFail.body.missions.spend7dUsd, 0);
    assertClean(ghFail.body, [GH_SECRET, "rate limit", "Command failed", TOKEN, "ext-other"]);

    const missing = await call("missing");
    assert.equal(missing.status, 404);
    assert.equal(typeof missing.body.error, "string");
    const missingAgain = await call("missing");
    assert.equal(missingAgain.status, 404);

    const log = fs.readFileSync(ghLog, "utf8");
    assert.match(log, /run list --repo ok\/repo --branch main --limit 1/);
    assert.match(log, /pr list --repo ok\/repo --state open --limit 20/);
    assert.match(log, /--repo fail\/repo/);
  } finally {
    await close(stub);
    if (prev.data == null) delete process.env.SWARM_DATA_DIR;
    else process.env.SWARM_DATA_DIR = prev.data;
    if (prev.path == null) delete process.env.PATH;
    else process.env.PATH = prev.path;
    if (prev.private == null) delete process.env.SWARM_HEALTHCHECK_ALLOW_PRIVATE;
    else process.env.SWARM_HEALTHCHECK_ALLOW_PRIVATE = prev.private;
    if (prev.url == null) delete process.env.DOKPLOY_API_URL;
    else process.env.DOKPLOY_API_URL = prev.url;
    if (prev.token == null) delete process.env.DOKPLOY_API_TOKEN;
    else process.env.DOKPLOY_API_TOKEN = prev.token;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

console.log("project overview aggregation: ok");

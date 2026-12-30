import { test, expect } from "@playwright/test";

const PASSWORD = process.env.E2E_PASSWORD || "e2e-pass";
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function prepare(page) {
  await page.addInitScript(() => {
    localStorage.setItem("swarm.onboarding.dismissed", "1");
    localStorage.setItem("swarm.onboarding.cardDismissed", "1");
    window.__loginSeen = false;
    new MutationObserver(() => {
      if (document.querySelector('input[type="password"]')) window.__loginSeen = true;
    }).observe(document, { childList: true, subtree: true });
  });
}

async function signIn(page) {
  const r = await page.request.post("/api/login", { data: { password: PASSWORD } });
  expect(r.ok()).toBeTruthy();
}

test("initial session check shows loading, then login or the signed-in dashboard", async ({ page }) => {
  await prepare(page);
  let release;
  let gate = new Promise((r) => { release = r; });
  await page.route("**/api/session", async (route) => {
    await gate;
    await route.continue();
  });
  await page.goto("/");
  await expect(page.getByRole("status").filter({ hasText: "Loading" })).toBeVisible();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  release();
  await expect(page.locator('input[type="password"]')).toBeVisible();

  await signIn(page);
  gate = new Promise((r) => { release = r; });
  await page.reload();
  await expect(page.getByRole("status").filter({ hasText: "Loading" })).toBeVisible();
  release();
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  expect(await page.evaluate(() => window.__loginSeen)).toBe(false);

  await page.unroute("**/api/session");
  await page.route("**/api/session", (route) => route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"auth_required"}' }));
  await page.reload();
  await expect(page.locator('input[type="password"]')).toBeVisible();
});

test("unreachable server shows retry without signing the user out", async ({ page }) => {
  await prepare(page);
  await signIn(page);
  let mode = "network";
  await page.route("**/api/session", (route) => {
    if (mode === "network") return route.abort("connectionrefused");
    if (mode === "503") return route.fulfill({ status: 503, contentType: "text/html", body: "Service unavailable" });
    return route.continue();
  });
  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText("Server unreachable");
  await expect(page.locator('input[type="password"]')).toHaveCount(0);

  mode = "503";
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("alert")).toContainText("Server unreachable");

  mode = "ok";
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  expect(await page.evaluate(() => window.__loginSeen)).toBe(false);

  await page.context().setOffline(true);
  await pause(300);
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Settings" })).toBeAttached();
  await page.context().setOffline(false);
});

test("3D graph updates statuses in place and rebuilds for added or removed agents", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-1440", "3D is enabled by default on desktop");
  await prepare(page);
  await signIn(page);
  await page.request.put("/api/plugins", { data: { "swarm-3d": true } });

  const now = new Date().toISOString();
  const state = await (await page.request.get("/api/state?slim=1")).json();
  Object.assign(state, {
    company: { id: "c", name: "Test" },
    projects: [{ id: "p1", name: "Test project" }],
    agents: [
      { id: "a1", name: "Alpha", status: "idle", reportsTo: "a2", projectIds: ["p1"] },
      { id: "a2", name: "Beta", status: "running", reportsTo: null, projectIds: ["p1"] },
    ],
    issues: [{ id: "i1", identifier: "T-1", title: "Task", status: "todo", assigneeAgentId: "a1", projectId: "p1" }],
    runs: [], relations: [], handoffs: [], generatedAt: now,
  });
  let socket;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    socket = ws;
    const server = ws.connectToServer();
    server.onMessage((msg) => {
      const m = JSON.parse(String(msg));
      if (m.type !== "state") ws.send(msg);
      else ws.send(JSON.stringify({ ...m, state }));
    });
  });
  await page.route(/\/api\/state\?slim=1/, (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify(state) }));

  try {
    await page.goto("/?view=projects");
    await page.getByRole("tab", { name: "Swarm", exact: true }).click();
    await page.getByRole("button", { name: "3D", exact: true }).click();
    const hub = page.locator(".node-label.hub");
    await expect(hub).toHaveCount(1);
    await page.evaluate(() => {
      window.__oldHub = document.querySelector(".node-label.hub");
      window.__canvas = document.querySelector(".graph-stage canvas");
    });
    const send = () => socket.send(JSON.stringify({ type: "state", state }));
    const alpha = page.locator(".node-label").filter({ has: page.locator(".nm", { hasText: /^Alpha$/ }) });

    for (const status of ["running", "paused", "error", "idle"]) {
      state.agents[0].status = status;
      send();
      await expect(alpha).toContainText(status);
      expect(await page.evaluate(() => window.__oldHub === document.querySelector(".node-label.hub") && window.__oldHub.isConnected)).toBe(true);
    }

    state.runs = [{ id: "r1", issueId: "i1", agentId: "a1", status: "running" }];
    state.issues[0].status = "in_progress";
    send();
    await expect(page.locator(".node-label.mini")).toHaveText("T-1");
    state.issues[0].identifier = "T-2";
    send();
    await expect(page.locator(".node-label.mini")).toHaveText("T-2");
    state.runs = [];
    send();
    await expect(page.locator(".node-label.mini")).toHaveCount(0);
    expect(await page.evaluate(() => window.__oldHub.isConnected)).toBe(true);

    state.agents.push({ id: "a3", name: "Gamma", status: "idle", reportsTo: null, projectIds: ["p1"] });
    send();
    await expect(page.locator(".node-label .nm").filter({ hasText: /^Gamma$/ })).toHaveCount(1);
    expect(await page.evaluate(() => window.__oldHub.isConnected)).toBe(false);

    state.agents.pop();
    send();
    await expect(page.locator(".node-label .nm").filter({ hasText: /^Gamma$/ })).toHaveCount(0);
    expect(await page.evaluate(() => window.__canvas === document.querySelector(".graph-stage canvas"))).toBe(true);
  } finally {
    await page.request.put("/api/plugins", { data: { "swarm-3d": false } });
  }
});

test("3D graph rebuilds changed dependency and handoff connections", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-1440", "3D is enabled by default on desktop");
  await prepare(page);
  await signIn(page);
  await page.request.put("/api/plugins", { data: { "swarm-3d": true } });
  await page.addInitScript(() => {
    localStorage.setItem("swarm_theme", "graphite");
    window.__scenes = [];
    window.__cameras = [];
    window.__THREE_DEVTOOLS__ = new EventTarget();
    window.__THREE_DEVTOOLS__.addEventListener("observe", (e) => {
      if (e.detail?.isScene) window.__scenes.push(e.detail);
      if (e.detail?.isPerspectiveCamera) window.__cameras.push(e.detail);
    });
  });

  const state = await (await page.request.get("/api/state?slim=1")).json();
  Object.assign(state, {
    company: { id: "c", name: "Test" },
    projects: [{ id: "p1", name: "Test project" }],
    agents: [
      { id: "a1", name: "Alpha", status: "idle", reportsTo: null, projectIds: ["p1"] },
      { id: "a2", name: "Beta", status: "idle", reportsTo: null, projectIds: ["p1"] },
      { id: "a3", name: "Gamma", status: "idle", reportsTo: null, projectIds: ["p1"] },
    ],
    issues: [1, 2, 3].map((n) => ({ id: "i" + n, identifier: "T-" + n, title: "Task " + n, status: "todo", assigneeAgentId: "a" + n, projectId: "p1" })),
    runs: [], relations: [], handoffs: [], replayAt: null,
  });
  let socket;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    socket = ws;
    const server = ws.connectToServer();
    server.onMessage((msg) => {
      const m = JSON.parse(String(msg));
      if (m.type !== "state") ws.send(msg);
      else ws.send(JSON.stringify({ ...m, state }));
    });
  });
  await page.route(/\/api\/state\?slim=1/, (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify(state) }));
  const send = () => socket.send(JSON.stringify({ type: "state", state }));

  const graph = () => page.evaluate(() => {
    const scene = window.__scenes.findLast((s) => {
      let found = false;
      s.traverse((o) => { if (o.element?.isConnected) found = true; });
      return found;
    });
    if (!scene) return null;
    const g = scene.children.find((o) => o.isGroup && o.children.some((c) => c.userData?.pick));
    if (!g) return null;
    const nodes = g.children.filter((o) => o.userData?.pick);
    const endpoint = (point) => {
      const node = nodes.find((n) => Math.abs(n.userData.baseY - point.y) < 0.001 &&
        Math.abs(n.position.x - point.x) < 0.001 && Math.abs(n.position.z - point.z) < 0.001);
      return node ? node.userData.pick.id : "unknown";
    };
    const relations = [];
    const handoffs = [];
    for (const o of g.children) {
      if (o.isLine) {
        const a = o.geometry.attributes.position;
        const from = endpoint({ x: a.getX(0), y: a.getY(0), z: a.getZ(0) });
        const last = a.count - 1;
        const to = endpoint({ x: a.getX(last), y: a.getY(last), z: a.getZ(last) });
        if (from.startsWith("i") && to.startsWith("i")) relations.push(from + "->" + to);
      }
      if (o.userData?.pick?.kind === "handoff") {
        const p = o.userData.pick;
        handoffs.push({ from: p.fromName, to: p.toName, kind: p.kindName, title: p.title, issue: p.issueIdentifier, color: o.material.color.getHexString() });
      }
    }
    return { relations, handoffs };
  });
  const mark = () => page.evaluate(() => { window.__oldHub = document.querySelector(".node-label.hub"); });
  const unchanged = () => page.evaluate(() => window.__oldHub === document.querySelector(".node-label.hub") && window.__oldHub.isConnected);

  try {
    await page.goto("/?view=projects");
    await page.getByRole("tab", { name: "Swarm", exact: true }).click();
    await page.getByRole("button", { name: "3D", exact: true }).click();
    await expect(page.locator(".node-label.hub")).toHaveCount(1);
    await expect.poll(async () => (await graph())?.relations).toEqual([]);

    const relation = (to, type = "blocks") => ({ id: "rel1", type, issueId: "i1", relatedIssueId: to });
    state.relations = [relation("i2")];
    send();
    await expect.poll(async () => (await graph())?.relations).toEqual(["i1->i2"]);

    state.relations = [relation("i3")];
    send();
    await expect.poll(async () => (await graph())?.relations).toEqual(["i1->i3"]);

    state.relations = [];
    send();
    await expect.poll(async () => (await graph())?.relations).toEqual([]);

    await mark();
    state.relations = [relation("i2", "relates")];
    state.issues[0].status = "in_progress";
    state.agents[0].status = "paused";
    send();
    const alpha = page.locator(".node-label").filter({ has: page.locator(".nm", { hasText: /^Alpha$/ }) });
    await expect(alpha).toContainText("paused");
    expect((await graph()).relations).toEqual([]);
    expect(await unchanged()).toBe(true);
    state.relations = [relation("i2")];
    send();
    await expect.poll(async () => (await graph())?.relations).toEqual(["i1->i2"]);
    state.relations[0].type = "relates";
    send();
    await expect.poll(async () => (await graph())?.relations).toEqual([]);

    state.handoffs = [{ id: "h1", fromAgentId: "a1", toAgentId: "a2", kind: "handoff", issueId: "i1", issueIdentifier: "T-1", title: "First handoff", at: new Date().toISOString() }];
    send();
    await expect.poll(async () => (await graph())?.handoffs).toEqual([
      { from: "Alpha", to: "Beta", kind: "handoff", title: "First handoff", issue: "T-1", color: "f5c542" },
    ]);

    const h = state.handoffs[0];
    for (const [change, expected] of [
      [{ toAgentId: "a3" }, { to: "Gamma" }],
      [{ fromAgentId: "a2" }, { from: "Beta" }],
      [{ kind: "review" }, { kind: "review", color: "a78bfa" }],
      [{ title: "Updated handoff" }, { title: "Updated handoff" }],
      [{ issueId: "i2", issueIdentifier: "T-2" }, { issue: "T-2" }],
    ]) {
      Object.assign(h, change);
      send();
      await expect.poll(async () => {
        const actual = (await graph())?.handoffs[0] || {};
        return Object.fromEntries(Object.keys(expected).map((k) => [k, actual[k]]));
      }).toEqual(expected);
    }

    await mark();
    state.agents[0].status = "running";
    state.issues[1].status = "blocked";
    send();
    await expect(alpha).toContainText("running");
    expect(await unchanged()).toBe(true);
  } finally {
    await page.request.put("/api/plugins", { data: { "swarm-3d": false } });
  }
});

test("fallback polling skips unchanged snapshots and receives changes", async ({ page }) => {
  test.setTimeout(45000);
  await prepare(page);
  await signIn(page);
  await page.routeWebSocket(/\/ws$/, (ws) => ws.close());

  const polls = [];
  page.on("response", (response) => {
    if (response.url().includes("/api/state?slim=1")) polls.push(response.status());
  });

  try {
    await page.goto("/");
    await expect.poll(() => polls.includes(200)).toBe(true);
    await expect.poll(() => polls.includes(304), { timeout: 20000 }).toBe(true);

    const changed = await page.request.put("/api/local/adapter", { data: { mode: "demo" } });
    expect(changed.ok()).toBeTruthy();
    await expect(page.getByText(/^fable swarm$/i).first()).toBeAttached({ timeout: 12000 });

  } finally {
    await page.request.put("/api/local/adapter", { data: { mode: "local" } });
  }
});

test("first fallback poll reuses the initial HTTP snapshot ETag", async ({ page }) => {
  test.setTimeout(45000);
  await prepare(page);
  await signIn(page);
  await page.routeWebSocket(/\/ws$/, (ws) => ws.close());
  const state = await (await page.request.get("/api/state?slim=1")).json();
  const requests = [];
  await page.route(/\/api\/state\?slim=1/, async (route) => {
    const etag = route.request().headers()["x-swarm-state"] || null;
    requests.push(etag);
    const headers = { ETag: 'W/"initial-slim"', "Cache-Control": "no-store" };
    if (etag === headers.ETag) return route.fulfill({ status: 304, headers });
    return route.fulfill({ status: 200, headers, contentType: "application/json", body: JSON.stringify(state) });
  });
  await page.goto("/");
  await expect.poll(() => requests.length, { timeout: 15000 }).toBeGreaterThanOrEqual(2);
  expect(requests[0]).toBeNull();
  expect(requests[1]).toBe('W/"initial-slim"');
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
});

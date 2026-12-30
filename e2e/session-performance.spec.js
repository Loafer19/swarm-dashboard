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

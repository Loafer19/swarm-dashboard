import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  const login = await page.request.post("/api/login", { data: { password: process.env.E2E_PASSWORD || "e2e-pass" } });
  expect(login.ok()).toBeTruthy();
  await page.goto("/?view=projects");
  const modal = page.locator('[data-onboarding="1"]');
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  // Onboarding appears on the first visit and stays dismissed for later tests.
  await modal.waitFor({ state: "visible", timeout: 2000 }).catch(() => {});
  if (await modal.isVisible()) {
    await modal.locator('[data-ob-skip="1"]').click();
    await expect(modal).toBeHidden();
  }
});

async function open(page, view) {
  await page.goto("/?view=" + view);
}

test("memory checks show loading, error and retry", async ({ page }) => {
  let release;
  const held = new Promise((r) => { release = r; });
  let fail = true;
  await page.route(/\/api\/memory-checks(?:\?|$)/, async (route) => {
    if (fail) {
      await held;
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Test failure" }) });
    } else await route.continue();
  });
  await open(page, "memory");
  const panel = page.locator('[data-memory-checks="1"]');
  await expect(panel.locator("[data-memory-checks-loading]")).toBeVisible();
  release();
  await expect(panel.getByRole("alert")).toContainText("Could not load self-checks");
  fail = false;
  await panel.locator('[data-action="retry-load"]').click();
  await expect(panel.locator("[data-memory-checks-cap]")).toBeVisible();
  await expect(panel.getByRole("alert")).toHaveCount(0);
});

test("memory check rows align and the per-task counter explains itself", async ({ page }) => {
  await page.route(/\/api\/memory-checks(?:\?|$)/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const base = body.checks[0];
    const custom = { ...base, id: "mi_e2e_custom", checkId: "ui-contrast-fails-on-very-long", defaultCheck: false, text: "Custom contrast check" };
    body.checks.push(custom);
    body.resolved.applied.push({ id: custom.checkId, entryId: custom.id, text: custom.text, scopeId: custom.scopeId, scopeName: custom.scopeName, scopeType: custom.scopeType });
    body.resolved.conditional.push({ id: "domain-e2e", entryId: "mi_e2e_domain", text: "Domain check" });
    await route.fulfill({ response, json: body });
  });
  await open(page, "memory");
  const panel = page.locator('[data-memory-checks="1"]');
  await expect(panel.locator('[data-memory-check="ui-contrast-fails-on-very-long"]')).toBeVisible();
  await expect(panel.locator('[data-memory-check="ui-contrast-fails-on-very-long"]')).not.toContainText("ui-contrast-fails-on-very-long");
  const lefts = await panel.locator(".mchk-body").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().left)));
  expect(new Set(lefts).size).toBe(1);
  const cap = panel.locator("[data-memory-checks-cap]");
  await expect(cap).toHaveAttribute("data-memory-checks-cap", "8/12");
  await expect(cap).toContainText("+1");
  await cap.focus();
  await expect(page.locator("[data-memory-checks-help]")).toContainText("Coder Handbook: 8");
  await expect(page.locator("[data-memory-checks-help]")).toContainText("domain check");
});

test("mission self-check treats unreported conditional checks as not applicable", async ({ page }) => {
  const ids = ["goal", "scope", "edge", "security", "checks", "config", "ui"];
  const expected = [
    ...ids.map((id) => ({ id, text: id, conditional: false })),
    { id: "domain-reported", text: "Reported domain", conditional: true },
    { id: "domain-silent", text: "Silent domain", conditional: true },
  ];
  const worker = {
    id: "wrk_e2e_checks", role: "coder", title: "Implement feature", status: "succeeded",
    selfCheck: {
      status: "incomplete",
      items: [...ids.slice(0, 6), "domain-reported"].map((id) => ({ id, status: "pass", evidence: "ok" })),
      missingIds: ["ui"], failed: 0, expected,
    },
  };
  await page.route(/\/api\/missions\/msn_e2e_1(?:\?|$)/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.mission.workers = [worker];
    await route.fulfill({ response, json: body });
  });
  await open(page, "missions&mission=msn_e2e_1");
  const sc = page.locator('[data-worker-selfcheck="wrk_e2e_checks"]');
  await expect(sc.locator("summary")).toContainText("Self-check 7/8");
  await sc.locator("summary").click();
  await expect(sc.locator('[data-selfcheck-item="domain-silent"] .msn-selfcheck-status')).toHaveText("n.a.");
  await expect(sc.locator('[data-selfcheck-item="domain-reported"] .msn-selfcheck-status')).toHaveText("pass");
  await expect(sc.locator('[data-selfcheck-item="ui"] .msn-selfcheck-status')).toHaveText("not reported");
});

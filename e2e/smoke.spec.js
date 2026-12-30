import { test, expect } from "@playwright/test";

const PASSWORD = process.env.E2E_PASSWORD || "e2e-pass";

async function login(page) {
  await page.goto("/");
  const pw = page.locator('input[type="password"]');
  await expect(pw).toBeVisible();
  await pw.fill(PASSWORD);
  await pw.press("Enter");
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
}

async function dismissOnboarding(page) {
  const modal = page.locator('[data-onboarding="1"]');
  if (await modal.isVisible().catch(() => false)) {
    await modal.locator('[data-ob-skip="1"]').click();
    await expect(modal).toBeHidden();
  }
}

async function gotoView(page, view) {
  await page.goto("/?view=" + view);
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  await dismissOnboarding(page);
}

test("health endpoint is public", async ({ request }) => {
  const res = await request.get("/api/health");
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(body.ok).toBe(true);
  expect(body.db).toBe("ok");
});

test("login rejects a wrong password and accepts the right one", async ({ page }) => {
  await page.goto("/");
  const pw = page.locator('input[type="password"]');
  await pw.fill("wrong");
  await pw.press("Enter");
  await expect(page.getByText("Wrong password")).toBeVisible();
  await pw.fill(PASSWORD);
  await pw.press("Enter");
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
});

test("onboarding modal opens on first visit and Skip closes it", async ({ page }) => {
  await login(page);
  const modal = page.locator('[data-onboarding="1"]');
  await expect(modal).toBeVisible();
  await modal.locator('[data-ob-skip="1"]').click();
  await expect(modal).toBeHidden();
  await page.getByRole("button", { name: "Help" }).click();
  await page.locator('[data-help-item="getting-started"]').click();
  await expect(modal).toBeVisible();
  await modal.getByRole("button", { name: "Close onboarding" }).click();
  await expect(modal).toBeHidden();
});

test("projects page lists seeded projects", async ({ page }) => {
  await login(page);
  await gotoView(page, "projects");
  await expect(page.locator('[data-projects-view]').first()).toBeVisible();
  await expect(page.getByText("E2E Alpha").first()).toBeVisible();
});

test("missions list and detail", async ({ page }) => {
  await login(page);
  await gotoView(page, "missions");
  const list = page.getByRole("list", { name: "Missions list" });
  await expect(list).toBeVisible();
  const row = page.locator('[data-mission-list-item="msn_e2e_1"] .msn-list-row');
  await expect(row).toBeVisible();
  await row.click();
  await expect(page).toHaveURL(/mission=msn_e2e_1/);
  await expect(page.getByText("E2E mission 1").first()).toBeVisible();
});

test("playbook editor opens and saves", async ({ page }) => {
  await login(page);
  await gotoView(page, "playbooks");
  const edit = page.getByRole("button", { name: /^Edit / }).first();
  await expect(edit).toBeVisible();
  await edit.click();
  const general = page.locator('[data-mobile-editor-tab="general"]');
  if (await general.isVisible().catch(() => false)) await general.click();
  const name = page.locator('[data-field="playbook-name"]');
  await expect(name).toBeVisible();
  const next = "E2E renamed " + test.info().project.name;
  await name.fill(next);
  await page.locator('[data-action="save-playbook"]').click();
  await expect(name).toBeHidden();
  await expect(page.getByText(next).first()).toBeVisible();
});

test("triggers page renders", async ({ page }) => {
  await login(page);
  await gotoView(page, "triggers");
  await expect(page.locator('[data-triggers-view="1"]')).toBeVisible();
});

test("settings shows storage stats", async ({ page }) => {
  await login(page);
  await dismissOnboarding(page);
  await page.getByRole("button", { name: "Settings" }).click();
  const storage = page.locator('[data-settings-storage="1"]');
  await storage.scrollIntoViewIfNeeded();
  await expect(storage.locator("[data-storage-stats]")).toBeVisible();
});

test("theme switch changes the document theme", async ({ page }, testInfo) => {
  await login(page);
  await dismissOnboarding(page);
  const before = await page.evaluate(() => document.documentElement.dataset.theme);
  const trigger = page.locator(".theme-trigger");
  if (await trigger.isVisible().catch(() => false)) {
    await trigger.click();
    await page.locator('.theme-option[aria-checked="false"]').first().click();
  } else {
    // Narrow screens: the header switcher is hidden, Settings has the theme picker.
    await page.getByRole("button", { name: "Settings" }).click();
    const options = page.locator('[data-settings-theme="1"] [data-theme-option]');
    await expect(options.first()).toBeVisible();
    const count = await options.count();
    for (let i = 0; i < count; i++) {
      if ((await options.nth(i).getAttribute("aria-checked")) !== "true") { await options.nth(i).click(); break; }
    }
  }
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).not.toBe(before);
  expect(testInfo.project.name).toBeTruthy();
});

test("topology studio: toggle a cell, move the head, save", async ({ page }) => {
  await login(page);
  await gotoView(page, "playbooks");
  const studioTab = page.getByText("Topology Studio", { exact: true }).first();
  if (await studioTab.isVisible().catch(() => false)) await studioTab.click();
  else {
    const sub = page.locator('[data-subnav="topology"]');
    if (await sub.isVisible().catch(() => false)) await sub.click();
  }
  await expect(page.locator("[data-topology-studio]")).toBeVisible();
  await page.locator('[data-topology="preset-hierarchy"]').click();
  const cell = page.locator('[data-cell="agent-architect|mem-project"]');
  const mobileChip = page.locator('.tm-mchip[data-agent="agent-architect"][data-mem="mem-project"]');
  const target = (await cell.isVisible().catch(() => false)) ? cell : mobileChip;
  await expect(target).toBeVisible();
  const before = await target.getAttribute("data-access");
  await target.click();
  await expect(target).not.toHaveAttribute("data-access", before || "");

  // move the head to a lead (projects share one server, so pick a lead that is not the head yet)
  const headIsBackend = (await page.locator('.tm-mcard[data-agent="agent-be-lead"]').innerText().catch(() => "")).length >= 0
    && (await page.locator('[data-agent="agent-be-lead"] .tm-head').count()) > 0;
  const leadId = headIsBackend ? "agent-fe-lead" : "agent-be-lead";
  const rowButton = page.locator('[data-row-agent="' + leadId + '"]');
  const mobileName = page.locator('.tm-mcard[data-agent="' + leadId + '"] .tm-mname');
  if (await rowButton.isVisible().catch(() => false)) await rowButton.click();
  else await mobileName.click();
  await page.locator('[data-action="make-head"]').click();
  await expect(page.locator('[data-head-state="1"]')).toBeVisible();

  await page.locator('[data-action="save-topology"]').click();
  await expect(page.locator('[data-action="save-topology"]')).toBeDisabled();
  const saved = await page.request.get("/api/topologies");
  const body = await saved.json();
  const hierarchy = body.topologies.find((t) => t.id === "preset-hierarchy");
  expect(hierarchy.headNodeId).toBe(leadId);
});

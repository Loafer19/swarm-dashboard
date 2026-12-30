import { test, expect } from "@playwright/test";

let created = [];

async function openStudio(page, large = false) {
  const cookie = await page.request.post("/api/login", { data: { password: process.env.E2E_PASSWORD || "e2e-pass" } });
  expect(cookie.ok()).toBeTruthy();

  const nodes = [{ id: "head", kind: "agent", label: "Architect", role: "architect", x: 0, y: 0 }];
  const edges = [];
  const workers = large ? 5 : 1;
  for (let i = 0; i < workers; i++) {
    nodes.push({ id: "worker-" + i, kind: "agent", label: "Worker " + (i + 1), role: "worker", x: 0, y: 0 });
    edges.push({ id: "control-" + i, from: "head", to: "worker-" + i, kind: "control" });
  }
  const memories = large ? 6 : 1;
  for (let i = 0; i < memories; i++) {
    nodes.push({ id: "memory-" + i, kind: "memory", label: "Memory " + (i + 1), scopeType: "mission", x: 0, y: 0 });
    edges.push({ id: "access-" + i, from: "head", to: "memory-" + i, kind: "memory", access: "RW" });
  }
  const res = await page.request.post("/api/topologies", { data: { name: large ? "E2E large tree" : "E2E small topology", headNodeId: "head", nodes, edges } });
  expect(res.ok()).toBeTruthy();
  const { topology } = await res.json();
  created.push(topology.id);

  await page.goto("/?view=playbooks");
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  const modal = page.locator('[data-onboarding="1"]');
  await modal.waitFor({ state: "visible", timeout: 1500 }).catch(() => {});
  if (await modal.isVisible()) {
    await modal.locator('[data-ob-skip="1"]').click();
    await expect(modal).toBeHidden();
  }
  const studioTab = page.getByText("Topology Studio", { exact: true }).first();
  if (await studioTab.isVisible().catch(() => false)) await studioTab.click();
  else await page.locator('[data-subnav="topology"]').click();
  await page.locator('[data-topology="' + topology.id + '"]').click();
  await expect(page.locator(".tm-stage")).toBeVisible();
}

test.afterEach(async ({ page }) => {
  for (const id of created) await page.request.delete("/api/topologies/" + id);
  created = [];
});

async function panelState(page) {
  return page.evaluate(() => {
    const rect = (s) => {
      const e = document.querySelector(s);
      if (!e) return null;
      const r = e.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
    };
    return {
      stage: rect(".tm-stage"),
      chart: rect(".tm-chart-pane"),
      matrix: rect(".tm-matrix-pane"),
      panel: rect("[data-inspector]"),
      view: rect(".pb-view"),
      scroll: document.querySelector(".pb-view").scrollTop,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      innerOverflow: document.querySelector(".pb-view").scrollWidth - document.querySelector(".pb-view").clientWidth,
    };
  });
}

async function expectBelow(page) {
  await expect(page.locator("[data-inspector]")).toBeVisible();
  const s = await panelState(page);
  expect(Math.abs(s.panel.left - s.stage.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(s.panel.right - s.stage.right)).toBeLessThanOrEqual(1);
  expect(s.panel.top).toBeGreaterThanOrEqual(s.matrix.bottom - 1);
  if (s.chart.width > 0) expect(s.panel.top).toBeGreaterThanOrEqual(s.chart.bottom - 1);
  expect(s.overflow).toBeLessThanOrEqual(0);
  expect(s.innerOverflow).toBeLessThanOrEqual(0);
  const tabs = await page.locator("[data-inspector] [role=tab]").evaluateAll((els) => els.map((e) => {
    const r = e.getBoundingClientRect();
    return { top: r.top, height: r.height };
  }));
  expect(Math.abs(tabs[0].top - tabs[1].top)).toBeLessThanOrEqual(1);
  expect(s.panel.top).toBeLessThan(s.view.bottom - 100);
  expect(s.panel.bottom).toBeGreaterThan(s.view.top);
}

for (const large of [false, true]) {
  test("topology settings open below " + (large ? "a large tree" : "a small topology"), async ({ page }, testInfo) => {
    await openStudio(page, large);
    const mobile = testInfo.project.name === "mobile-390";
    const initial = await panelState(page);
    if (!mobile && !large) {
      expect(Math.abs(initial.chart.top - initial.matrix.top)).toBeLessThanOrEqual(1);
      expect(Math.abs(initial.chart.left - initial.stage.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(initial.matrix.right - initial.stage.right)).toBeLessThanOrEqual(1);
    }

    const agent = mobile
      ? page.locator('.tm-mcard[data-agent="head"] .tm-mname')
      : page.locator('.tm-node[data-node="head"]');
    await agent.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator('[data-selected-node="head"]')).toBeVisible();
    await expect(agent).toBeFocused();
    await expectBelow(page);

    const opened = await panelState(page);
    expect(Math.abs(opened.matrix.width - initial.matrix.width)).toBeLessThanOrEqual(1);

    // Switching the selected element while its settings are visible must not jump.
    if (!mobile) {
      // Put the panel near the top so its visible settings remain in place.
      await page.evaluate(() => {
        const view = document.querySelector(".pb-view");
        const panel = document.querySelector("[data-inspector]");
        view.scrollTop += panel.getBoundingClientRect().top - view.getBoundingClientRect().top - 160;
      });
      const beforeSwitch = await panelState(page);
      await page.locator('[data-row-agent="worker-0"]').dispatchEvent("click");
      await expect(page.locator('[data-selected-node="worker-0"]')).toBeVisible();
      const afterSwitch = await panelState(page);
      expect(Math.abs(afterSwitch.scroll - beforeSwitch.scroll)).toBeLessThanOrEqual(1);

      await page.locator('[data-access-matrix] [data-mem="memory-0"]').dispatchEvent("click");
      await expect(page.locator('[data-selected-node="memory-0"]')).toBeVisible();

      await page.locator('[data-link="control-0"]').dispatchEvent("click");
      await expect(page.locator("[data-inspector]")).toContainText("EDGE · CONTROL");
      await expectBelow(page);
    }

    await page.locator('[data-inspector-tab="scopes"]').click();
    const cards = page.locator("[data-inspector] .mchk-item");
    await expect(cards.first()).toBeVisible();
    const first = await cards.nth(0).boundingBox();
    const second = await cards.nth(1).boundingBox();
    if (mobile) {
      expect(Math.abs(first.x - second.x)).toBeLessThanOrEqual(1);
      expect(second.y).toBeGreaterThan(first.y);
    } else {
      expect(second.x).toBeGreaterThan(first.x + first.width - 1);
      expect(Math.abs(first.y - second.y)).toBeLessThanOrEqual(1);
    }

    await page.getByRole("button", { name: "Close settings" }).click();
    await expect(page.locator("[data-inspector]")).toHaveCount(0);

    if (!mobile) {
      await page.setViewportSize({ width: 1024, height: 768 });
      await page.locator('[data-row-agent="head"]').click();
      await expectBelow(page);
      await page.getByRole("button", { name: "Close settings" }).click();
      await page.locator('[data-action="memory-scopes"]').click();
      await expect(page.locator('[data-inspector-tab="scopes"]')).toHaveAttribute("aria-selected", "true");
      await expectBelow(page);
    }
  });
}

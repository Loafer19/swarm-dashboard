import { test, expect } from "@playwright/test";

let created = [];

async function expectStableTiers(group) {
  const measure = () => group.evaluate((g) => {
    const origin = g.getBoundingClientRect();
    return [...g.querySelectorAll('[role="radio"]')].map((b) => {
      const r = b.getBoundingClientRect();
      return {
        x: Math.round((r.x - origin.x) * 10) / 10,
        y: Math.round((r.y - origin.y) * 10) / 10,
        width: Math.round(r.width * 10) / 10,
        height: Math.round(r.height * 10) / 10,
        fontWeight: getComputedStyle(b).fontWeight,
      };
    });
  });
  let baseline;
  for (const name of ["Reasoning", "Balanced", "Fast"]) {
    await group.getByRole("radio", { name }).click();
    await expect(group.getByRole("radio", { name })).toHaveAttribute("aria-checked", "true");
    const boxes = await measure();
    expect(new Set(boxes.map((b) => b.y)).size).toBe(1);
    if (baseline) expect(boxes).toEqual(baseline);
    baseline = boxes;
  }
}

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
  await expect(page.locator("[data-inspector] [role=tablist]")).toHaveCount(0);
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

    const first = await page.getByRole("textbox", { name: "Topology name", exact: true }).boundingBox();
    const second = await page.getByRole("textbox", { name: "Topology description", exact: true }).boundingBox();
    if (mobile) {
      expect(second.y).toBeGreaterThan(first.y);
    } else {
      expect(second.x).toBeGreaterThan(first.x + first.width - 1);
    }

    await page.getByRole("button", { name: "Close settings" }).click();
    await expect(page.locator("[data-inspector]")).toHaveCount(0);

    if (!mobile) {
      await page.setViewportSize({ width: 1024, height: 768 });
      await page.locator('[data-row-agent="head"]').click();
      await expectBelow(page);
      await page.getByRole("button", { name: "Close settings" }).click();
      await page.locator('[data-access-matrix] [data-mem="memory-0"]').click();
      await expect(page.locator('[data-selected-node="memory-0"]')).toBeVisible();
      await expectBelow(page);
    }
  });
}

test("selected memory links to its scope and returning preserves unsaved topology edits", async ({ page }, testInfo) => {
  await openStudio(page, false);
  const mobile = testInfo.project.name === "mobile-390";
  await expect(page.locator('[data-action="memory-scopes"]')).toHaveCount(0);
  await expect(page.locator("[data-inspector]")).toHaveCount(0);

  if (!mobile) {
    await page.locator('[data-access-matrix] [data-mem="memory-0"]').click();
    await expect(page.locator('[data-selected-node="memory-0"]')).toBeVisible();
    await expect(page.locator('[data-action="open-memory"]')).toHaveCount(0);
    await page.getByRole("combobox", { name: "Scope type" }).click();
  } else {
    await page.locator('[data-action="add-memory"]').click();
    await page.getByRole("combobox", { name: "Scope type" }).click();
  }
  await page.getByRole("option", { name: "Global", exact: true }).click();
  await page.getByRole("textbox", { name: "Topology name", exact: true }).fill("Unsaved topology name");
  const link = page.locator('[data-action="open-memory"]');
  await expect(link).toBeVisible();
  await link.click();

  const memory = page.locator('[data-view="memory"]');
  await expect(memory).toBeVisible();
  const entries = memory.locator("[data-memory-entry]");
  await expect(entries.first()).toBeVisible();
  const layers = await memory.locator("[data-memory-entry] .mem-layer-pill").allTextContents();
  expect(layers.length).toBeGreaterThan(0);
  expect(new Set(layers.map((x) => x.toLowerCase()))).toEqual(new Set(["global"]));
  await expect(memory.locator(".mchk-scope-handbook")).toHaveCount(0);
  await expect(memory.getByRole("button", { name: "New scope" })).toBeVisible();

  const filters = memory.locator("[data-memory-filters]");
  await filters.getByRole("combobox").first().click();
  await page.getByRole("option", { name: "Layer: All", exact: true }).click();
  await expect.poll(async () => (await memory.locator("[data-memory-entry] .mem-layer-pill").allTextContents()).some((x) => x.toLowerCase() !== "global")).toBeTruthy();

  await page.goBack();
  await expect(page.locator("[data-topology-studio]")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Topology name", exact: true })).toHaveValue("Unsaved topology name");
  await expect(page.locator('[data-action="save-topology"]')).toBeEnabled();
});

test("model tier chips save the selected value in topology and roles editor", async ({ page }, testInfo) => {
  await openStudio(page, false);
  const mobile = testInfo.project.name === "mobile-390";
  if (mobile) await page.locator('.tm-mcard[data-agent="head"] .tm-mname').click();
  else await page.locator('[data-row-agent="head"]').click();

  const tiers = page.locator("[data-inspector]").getByRole("radiogroup", { name: "Model tier" });
  await expect(tiers.getByRole("radio")).toHaveCount(3);
  await expect(tiers.locator('[role="radio"][aria-checked="true"]')).toHaveCount(1);
  await tiers.getByRole("radio", { name: "Reasoning" }).click();
  await expect(tiers.getByRole("radio", { name: "Reasoning" })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowRight");
  await expect(tiers.getByRole("radio", { name: "Balanced" })).toBeFocused();
  await expect(tiers.getByRole("radio", { name: "Balanced" })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowRight");
  await expect(tiers.getByRole("radio", { name: "Fast" })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("tooltip")).toContainText("QA / Verifier");
  if (mobile) {
    for (const radio of await tiers.getByRole("radio").all()) {
      const box = await radio.boundingBox();
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
  }
  for (const width of mobile ? [390] : [1440, 1024]) {
    const viewport = page.viewportSize();
    await page.setViewportSize({ ...viewport, width });
    await expectStableTiers(tiers);
    const fields = await page.locator("[data-selected-node] > .pb-field:not(.tm-tier-field)").evaluateAll((els) => els.map((f) => {
      const label = f.firstElementChild.getBoundingClientRect();
      const control = f.querySelector(".ui-input, .ui-select").getBoundingClientRect();
      return { label: label.top, top: control.top, height: control.height };
    }));
    expect(fields).toHaveLength(4);
    for (const f of fields) {
      expect(f.height).toBeCloseTo(fields[0].height, 0);
      if (!mobile) {
        expect(Math.abs(f.label - fields[0].label)).toBeLessThanOrEqual(1);
        expect(Math.abs(f.top - fields[0].top)).toBeLessThanOrEqual(1);
      }
    }
    await page.setViewportSize(viewport);
  }
  await expectBelow(page);
  await page.locator('[data-action="save-topology"]').click();
  await expect(page.locator('[data-action="save-topology"]')).toBeDisabled();
  const saved = await (await page.request.get("/api/topologies")).json();
  const topology = saved.topologies.find((t) => t.id === created[0]);
  expect(topology.nodes.find((n) => n.id === "head").modelTier).toBe("fast");

  await page.goto("/?view=memory&sub=roles");
  await page.locator('[data-action="new-role"]').click();
  const roleTiers = page.locator("[data-role-editor]").getByRole("radiogroup", { name: "Model tier" });
  await expect(roleTiers.getByRole("radio")).toHaveCount(3);
  await expectStableTiers(roleTiers);
  await roleTiers.getByRole("radio", { name: "Reasoning" }).click();
  await expect(roleTiers.getByRole("radio", { name: "Reasoning" })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowLeft");
  await expect(roleTiers.getByRole("radio", { name: "Fast" })).toHaveAttribute("aria-checked", "true");
});

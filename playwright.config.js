import { defineConfig } from "@playwright/test";

const port = Number(process.env.E2E_PORT || 4177);
const local = !process.env.CI;

export default defineConfig({
  testDir: "./e2e",
  timeout: 30000,
  expect: { timeout: 8000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  outputDir: "test-results",
  use: {
    baseURL: "http://127.0.0.1:" + port,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    // Locally use the system Chrome; CI uses Playwright's cached Chromium.
    ...(local ? { channel: "chrome" } : {}),
  },
  projects: [
    { name: "desktop-1440", use: { viewport: { width: 1440, height: 900 } } },
    { name: "mobile-390", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
  webServer: {
    command: "node e2e/server.mjs",
    url: "http://127.0.0.1:" + port + "/api/health",
    reuseExistingServer: false,
    timeout: 60000,
  },
});

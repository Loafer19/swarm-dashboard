#!/usr/bin/env node
// Light checks for mission-tick re-entrancy, stuck-worker watchdog escalation,
// Telegram webhook fail-closed, and environment health-check SSRF blocking.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createMissionTickGuard } from "../../server/runtime/mission-tick.js";
import { decideWatchdogAction, noteAdapterStuck } from "../../server/runtime/stuck-watchdog.js";
import { webhookAuthError } from "../../server/runtime/telegram-webhook.js";
import { classifyHealthAddress, classifyHealthHostname, probeHealthUrl } from "../../server/runtime/health-url.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-tick-watchdog-"));
process.env.SWARM_DATA_DIR = dataDir;
process.env.SWARM_FORCE_DEMO = "1";
delete process.env.DATABASE_URL;
delete process.env.SWARM_HEALTHCHECK_ALLOW_PRIVATE;
delete process.env.TELEGRAM_POLLING;

let passed = 0;
function check(name, cond, detail = "") {
  assert.ok(cond, "FAILED: " + name + (detail ? " (" + detail + ")" : ""));
  passed++;
  console.log("  [ok] " + name);
}

const ago = (ms) => new Date(Date.now() - ms).toISOString();

async function main() {
  // --- P1-2 mission tick re-entrancy ---
  {
    const guard = createMissionTickGuard();
    let active = 0;
    let maxActive = 0;
    let ran = 0;
    const slow = () => guard.run(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 30));
      active--;
      ran++;
    });
    const overlapped = await Promise.all([slow(), slow(), slow()]);
    check("overlapping ticks do not run together", maxActive === 1 && ran === 1, "max=" + maxActive + " ran=" + ran);
    check("overlapped ticks are skipped", overlapped.filter((item) => item.skipped).length === 2);
    const again = await slow();
    check("tick runs again after the in-flight one finishes", again.skipped === false && ran === 2);
  }

  {
    const { createMissions } = await import(pathToFileURL(path.join(root, "server/store/missions.js")).href);
    const missions = createMissions({ memory: { state: { runs: [] }, sendAll() {} } });
    const first = missions.tick();
    const second = missions.tick();
    const [a, b] = await Promise.all([first, second]);
    check("mission tick guard skips the overlapping call", a.skipped === false && b.skipped === true);
    const third = await missions.tick();
    check("mission tick runs on the next turn", third.skipped === false);
  }

  // --- P1-5 watchdog escalation for workers already marked stuck ---
  {
    const fresh = { status: "stuck", lastActivityAt: ago(1000), nudgeCount: 0, respawnCount: 0 };
    const stale = { status: "stuck", lastActivityAt: ago(400_000), nudgeCount: 0, respawnCount: 0 };
    const running = { status: "running", lastActivityAt: ago(400_000), nudgeCount: 0, respawnCount: 0 };
    const done = { status: "succeeded", lastActivityAt: ago(400_000), nudgeCount: 0, respawnCount: 0 };
    check("fresh stuck worker waits for the strike clock", decideWatchdogAction(fresh, { timeoutMs: 300_000 }).action === "wait");
    check("stuck worker past the timeout is nudged", decideWatchdogAction(stale, { timeoutMs: 300_000 }).action === "nudge");
    check("active worker past the timeout is still nudged", decideWatchdogAction(running, { timeoutMs: 300_000 }).action === "nudge");
    check("finished worker is ignored", decideWatchdogAction(done, { timeoutMs: 300_000 }).action === "skip");
    const secondStrike = { status: "stuck", lastActivityAt: ago(400_000), nudgeCount: 2, respawnCount: 0 };
    check("stuck worker after max nudges is respawned", decideWatchdogAction(secondStrike, { timeoutMs: 300_000 }).action === "respawn");
    const exhausted = { status: "stuck", lastActivityAt: ago(400_000), nudgeCount: 2, respawnCount: 2 };
    check("stuck worker after max respawns fails", decideWatchdogAction(exhausted, { timeoutMs: 300_000 }).action === "fail");
    const errorLoop = { status: "stuck", lastActivityAt: ago(1000), nudgeCount: 0, respawnCount: 0, _errorRepeatCount: 3 };
    check("stuck worker in an error loop is nudged", decideWatchdogAction(errorLoop, { timeoutMs: 300_000 }).action === "nudge");
    const marked = { status: "running" };
    noteAdapterStuck(marked);
    check("adapter stuck sets the watchdog flag", marked.status === "stuck" && marked._stuckByWatchdog === true);
  }

  // --- P1-6 Telegram webhook secret ---
  {
    const missing = webhookAuthError("", "");
    const wrong = webhookAuthError("correct-secret", "nope");
    const match = webhookAuthError("correct-secret", "correct-secret");
    check("missing webhook secret fails closed", missing && missing.status === 401 && /required/i.test(missing.message));
    check("wrong webhook secret is rejected", wrong && wrong.status === 401 && /bad webhook secret/.test(wrong.message));
    check("matching webhook secret is accepted", match === null);

    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    process.env.TELEGRAM_CHAT_ID = "42";
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
    const { createTelegram } = await import(pathToFileURL(path.join(root, "server/adapters/telegram.js")).href);
    let execCalls = 0;
    const telegram = createTelegram({
      getState: () => ({}),
      exec: async () => { execCalls++; return { summary: "no" }; },
      playbooks: null,
      missions: null,
    });
    await assert.rejects(
      () => telegram.handleWebhook({ headers: {}, body: { update_id: 1, message: { chat: { id: 42 }, text: "/status" } } }),
      (err) => err.status === 401 && /required/i.test(err.message),
    );
    check("webhook without a configured secret does not run the update", execCalls === 0);
    process.env.TELEGRAM_WEBHOOK_SECRET = "correct-secret";
    await assert.rejects(
      () => telegram.handleWebhook({ headers: { "x-telegram-bot-api-secret-token": "nope" }, body: { update_id: 2 } }),
      (err) => err.status === 401 && /bad webhook secret/.test(err.message),
    );
    check("webhook with the wrong secret does not run the update", execCalls === 0);
    const accepted = await telegram.handleWebhook({
      headers: { "x-telegram-bot-api-secret-token": "correct-secret" },
      body: {},
    });
    check("webhook with the matching secret is accepted", accepted && accepted.ok === true && execCalls === 0);
  }

  // --- P1-7 health-check SSRF ---
  {
    const reasons = {
      "127.0.0.1": "loopback",
      "10.1.2.3": "private",
      "192.168.1.10": "private",
      "172.16.0.1": "private",
      "172.31.255.255": "private",
      "169.254.169.254": "metadata",
      "169.254.1.1": "link-local",
      "::1": "loopback",
      "fe80::1": "link-local",
      "fc00::1": "private",
      "fd00:ec2::254": "metadata",
      "::ffff:7f00:1": "loopback",
      "::ffff:a01:203": "private",
    };
    for (const [ip, reason] of Object.entries(reasons)) {
      check(ip + " is " + reason, classifyHealthAddress(ip) === reason, String(classifyHealthAddress(ip)));
    }
    check("public ipv4 is allowed", classifyHealthAddress("8.8.8.8") === null);
    check("public ipv6 is allowed", classifyHealthAddress("2001:4860:4860::8888") === null);
    check("172.15.255.255 is not private", classifyHealthAddress("172.15.255.255") === null);
    check("172.32.0.1 is not private", classifyHealthAddress("172.32.0.1") === null);
    check("metadata hostname is blocked", classifyHealthHostname("metadata.google.internal") === "metadata");
    check("localhost hostname is blocked", classifyHealthHostname("localhost") === "loopback");
    check("whatwg decimal loopback is blocked", classifyHealthHostname(new URL("http://2130706433/").hostname) === "loopback");

    let hits = 0;
    const server = http.createServer((req, res) => {
      hits++;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const localUrl = "http://127.0.0.1:" + port + "/healthz";
    try {
      const blockedProbe = await probeHealthUrl(localUrl);
      check("loopback probe is blocked before connect", blockedProbe.blocked === true && hits === 0, blockedProbe.error || "");
      const allowedProbe = await probeHealthUrl(localUrl, { allowPrivate: true });
      check("explicit allow reaches loopback", allowedProbe.blocked === false && allowedProbe.ok === true && hits === 1, allowedProbe.error || "");

      const calls = [];
      const redirected = await probeHealthUrl("https://example.com/health", {
        resolveHost: async (host) => (host === "example.com" ? ["93.184.216.34"] : ["10.1.2.3"]),
        transport: async (url) => {
          calls.push(url.hostname);
          if (url.hostname === "example.com") {
            return { statusCode: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } };
          }
          return { statusCode: 200, headers: {} };
        },
      });
      check("redirect to metadata is blocked", redirected.blocked === true && calls.length === 1, redirected.error || "");

      const publicProbe = await probeHealthUrl("https://example.com/health", {
        resolveHost: async () => ["93.184.216.34"],
        transport: async () => ({ statusCode: 200, headers: {} }),
      });
      check("public health url is allowed", publicProbe.blocked === false && publicProbe.ok === true);
      check("bracketed ipv6 loopback is blocked", classifyHealthHostname("[::1]") === "loopback");
      const livePublic = await probeHealthUrl("https://example.com/", { timeoutMs: 8000 });
      check("live public url is not blocked", livePublic.blocked === false && livePublic.ok === true, livePublic.error || ("HTTP " + livePublic.status));

      const { createProjects } = await import(pathToFileURL(path.join(root, "server/store/projects.js")).href);
      const projects = createProjects();
      const project = projects.create({
        name: "Smoke health",
        environments: [{ name: "loop", healthzUrl: localUrl }],
      });
      hits = 0;
      delete process.env.SWARM_HEALTHCHECK_ALLOW_PRIVATE;
      const refused = await projects.checkHealth(project.id, { force: true });
      const refusedEnv = refused.environments[0];
      check("project health-check refuses loopback", refusedEnv && refusedEnv.status === "down" && /blocked/.test(refusedEnv.error || "") && hits === 0, refusedEnv && refusedEnv.error);
      process.env.SWARM_HEALTHCHECK_ALLOW_PRIVATE = "1";
      const opened = await projects.checkHealth(project.id, { force: true });
      const openedEnv = opened.environments[0];
      check("project health-check allows private when opted in", openedEnv && openedEnv.status === "ok" && hits === 1, openedEnv && openedEnv.error);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("tick-watchdog smoke: " + passed + " checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

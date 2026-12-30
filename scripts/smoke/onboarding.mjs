#!/usr/bin/env node
// Onboarding status/checklist derivation and Telegram managed-bot handling
// against a mocked Bot API. Tokens must never appear in API responses or logs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MANAGER_TOKEN = "111111:MANAGER-SECRET-TOKEN";
const MANAGED_TOKEN = "222222:MANAGED-SECRET-TOKEN";
const WEBHOOK_SECRET = "smoke-webhook-secret";

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on("error", reject);
  });
}

// Mock Telegram Bot API: /bot<token>/<method>
function startMockTelegram({ canManageBots }) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url || "");
      const token = m ? m[1] : "";
      const method = m ? m[2] : "";
      let payload = {};
      try { payload = body ? JSON.parse(body) : {}; } catch { payload = {}; }
      calls.push({ token, method, payload });
      const reply = (result) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true, result })); };
      if (method === "getMe") return reply({ id: token === MANAGER_TOKEN ? 111111 : 222222, is_bot: true, username: token === MANAGER_TOKEN ? "popely_manager_bot" : "swarm_hub_bot", can_manage_bots: token === MANAGER_TOKEN ? canManageBots.value : false });
      if (method === "getManagedBotToken") return reply(MANAGED_TOKEN);
      if (method === "getWebhookInfo") return reply({ url: "", allowed_updates: ["message", "callback_query"] });
      return reply(true);
    });
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve({ srv, calls, port: srv.address().port })));
}

async function startServer(dir, extraEnv) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, "server", "index.js")], {
    cwd: root,
    env: { ...process.env, SWARM_DATA_DIR: dir, DASHBOARD_PASSWORD: "smoke-pass", PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "test", SWARM_ADAPTER: "local", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", TELEGRAM_WEBHOOK_SECRET: "", TELEGRAM_POLLING: "", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) throw new Error("server exited " + child.exitCode + ": " + log);
    try { if ((await fetch("http://127.0.0.1:" + port + "/api/health")).ok) return { child, port, log: () => log }; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill("SIGKILL");
  throw new Error("server did not become healthy: " + log);
}

async function client(base) {
  const login = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "smoke-pass" }) });
  assert.equal(login.status, 200);
  const cookie = String(login.headers.get("set-cookie") || "").split(";")[0];
  const req = async (p, opts = {}) => {
    const r = await fetch(base + p, { ...opts, headers: { cookie, "content-type": "application/json", ...(opts.headers || {}) } });
    const text = await r.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: r.status, body, text };
  };
  return req;
}

const noSecrets = (text, where) => {
  assert.ok(!String(text).includes(MANAGED_TOKEN), "managed token leaked in " + where);
  assert.ok(!String(text).includes(MANAGER_TOKEN), "manager token leaked in " + where);
  assert.ok(!String(text).includes("SECRET-TOKEN"), "token fragment leaked in " + where);
};

const dirs = [];
const servers = [];
const mocks = [];
try {
  // ---- 1. Fresh install: checklist all open, completion persisted ----
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-onboarding-"));
    dirs.push(dir);
    const s = await startServer(dir, {});
    servers.push(s);
    const req = await client("http://127.0.0.1:" + s.port);
    let r = await req("/api/onboarding");
    assert.equal(r.status, 200);
    assert.equal(r.body.completed, false);
    assert.equal(r.body.fresh, true);
    const ids = r.body.checklist.map((c) => c.id);
    assert.deepEqual(ids, ["repo", "run", "telegram", "trigger", "node", "backup"]);
    assert.ok(r.body.checklist.every((c) => c.done === false), "fresh checklist should be unchecked: " + r.text);
    assert.equal(r.body.checklist.find((c) => c.id === "node").optional, true);
    assert.equal(r.body.totalCount, 5);

    r = await req("/api/projects", { method: "POST", body: JSON.stringify({ name: "Demo", repos: [] }) });
    assert.ok(r.status < 300, "create project " + r.status + " " + r.text);
    r = await req("/api/backup");
    assert.equal(r.status, 200);
    r = await req("/api/onboarding");
    const done = Object.fromEntries(r.body.checklist.map((c) => [c.id, c.done]));
    assert.equal(done.repo, true, "project ticks repo");
    assert.equal(done.backup, true, "backup download ticks backup");
    assert.equal(done.run, false);
    assert.equal(r.body.fresh, false);

    const before = (await req("/api/events")).body.seq;
    r = await req("/api/onboarding/complete", { method: "POST", body: "{}" });
    assert.equal(r.status, 200);
    assert.equal(r.body.completed, true);
    assert.ok(r.body.completedAt);
    const after = (await req("/api/events?since=" + before)).body;
    assert.ok(after.events.some((e) => e.entity === "onboarding"), "completion is journaled: " + JSON.stringify(after));
    s.child.kill("SIGTERM");
    await new Promise((res) => s.child.once("exit", res));
    const s2 = await startServer(dir, {});
    servers.push(s2);
    const req2 = await client("http://127.0.0.1:" + s2.port);
    r = await req2("/api/onboarding");
    assert.equal(r.body.completed, true, "completion survives restart");
    assert.equal(r.body.checklist.find((c) => c.id === "repo").done, true);
  }

  // ---- 2. Managed bot: hub has manager token but no chat -> adopt new bot ----
  {
    const canManageBots = { value: true };
    const mock = await startMockTelegram({ canManageBots });
    mocks.push(mock);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-managed-"));
    dirs.push(dir);
    const s = await startServer(dir, {
      TELEGRAM_API_BASE: "http://127.0.0.1:" + mock.port,
      TELEGRAM_BOT_TOKEN: MANAGER_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
      SWARM_PUBLIC_URL: "https://swarm.example.test",
    });
    servers.push(s);
    const base = "http://127.0.0.1:" + s.port;
    const req = await client(base);

    let r = await req("/api/telegram/managed-link");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.canManageBots, true);
    assert.equal(r.body.link, "https://t.me/newbot/popely_manager_bot/swarm_hub_bot?name=Swarm");
    noSecrets(r.text, "managed-link");
    const setHook = mock.calls.find((c) => c.method === "setWebhook" && c.token === MANAGER_TOKEN);
    assert.ok(setHook, "manager webhook ensured");
    assert.ok(setHook.payload.allowed_updates.includes("managed_bot"), "allowed_updates includes managed_bot");
    assert.equal(setHook.payload.url, "https://swarm.example.test/api/telegram/webhook");

    // Bad secret is rejected.
    let hook = await fetch(base + "/api/telegram/webhook", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "wrong" }, body: JSON.stringify({ update_id: 1, managed_bot: { user: { id: 555 }, bot: { id: 222222 } } }) });
    assert.equal(hook.status, 401);

    const update = { update_id: 10, managed_bot: { user: { id: 555, first_name: "Ruslan" }, bot: { id: 222222, is_bot: true, username: "swarm_hub_bot" } } };
    hook = await fetch(base + "/api/telegram/webhook", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": WEBHOOK_SECRET }, body: JSON.stringify(update) });
    assert.equal(hook.status, 200, await hook.text());
    // Empty chatId must NOT auto-adopt before operator confirmation in the dashboard.
    r = await req("/api/telegram/status");
    assert.equal(r.body.configured, false, "unconfirmed managed_bot must not auto-adopt");
    assert.equal(mock.calls.filter((c) => c.method === "getManagedBotToken").length, 0, "token not fetched before confirmation");
    r = await req("/api/telegram/managed-link");
    assert.equal(r.body.pendingAdoption?.botId, 222222, "pending adoption recorded");
    // Unauthenticated confirm is rejected.
    const unauthAdopt = await fetch(base + "/api/telegram/managed-adopt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ botId: 222222 }) });
    assert.equal(unauthAdopt.status, 401, "managed-adopt requires dashboard auth");
    // Operator confirms adoption in the dashboard.
    r = await req("/api/telegram/managed-adopt", { method: "POST", body: JSON.stringify({ botId: 222222 }) });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.adopted, true);
    // Duplicate service message for the same bot must not re-run adoption.
    hook = await fetch(base + "/api/telegram/webhook", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": WEBHOOK_SECRET }, body: JSON.stringify({ update_id: 11, message: { message_id: 1, chat: { id: 555, type: "private" }, from: { id: 555 }, managed_bot_created: { bot: { id: 222222, is_bot: true, username: "swarm_hub_bot" } } } }) });

    const fetched = mock.calls.filter((c) => c.method === "getManagedBotToken");
    assert.equal(fetched.length, 1, "token fetched once");
    assert.equal(fetched[0].token, MANAGER_TOKEN);
    assert.equal(fetched[0].payload.user_id, 222222);
    const managedHook = mock.calls.find((c) => c.method === "setWebhook" && c.token === MANAGED_TOKEN);
    assert.ok(managedHook, "new bot webhook set");
    assert.equal(managedHook.payload.url, "https://swarm.example.test/api/telegram/webhook");
    assert.ok(managedHook.payload.secret_token && managedHook.payload.secret_token !== WEBHOOK_SECRET, "fresh secret");
    assert.ok(managedHook.payload.allowed_updates.includes("managed_bot"));
    const test = mock.calls.find((c) => c.method === "sendMessage" && c.token === MANAGED_TOKEN);
    assert.ok(test, "test message sent from new bot");
    assert.equal(String(test.payload.chat_id), "555");
    assert.equal(test.payload.text, "Swarm connected ✅");

    r = await req("/api/telegram/status");
    assert.equal(r.body.configured, true, "hub adopted managed bot and chat: " + r.text);
    assert.equal(String(r.body.chatId), "555");
    noSecrets(r.text, "telegram status");
    r = await req("/api/telegram/config");
    noSecrets(r.text, "telegram config");
    r = await req("/api/telegram/managed-link");
    noSecrets(r.text, "managed-link after");
    assert.equal(r.body.lastCreated?.adopted, true);
    assert.equal(r.body.lastCreated?.username, "swarm_hub_bot");
    r = await req("/api/onboarding");
    assert.equal(r.body.checklist.find((c) => c.id === "telegram").done, true, "telegram ticks checklist");
    noSecrets(r.text, "onboarding");
    r = await req("/api/backup");
    // Backup is an authenticated full DB snapshot and already includes stored config.
    r = await req("/api/events?since=0");
    assert.ok(r.body.events.some((e) => e.entity === "telegram"), "managed bot change journaled");
    noSecrets(r.text, "events");
    noSecrets(s.log(), "server log");

    // Old manager secret no longer valid? The hub now uses the fresh secret; old secret must fail.
    hook = await fetch(base + "/api/telegram/webhook", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": WEBHOOK_SECRET }, body: JSON.stringify({ update_id: 12 }) });
    assert.equal(hook.status, 401, "fresh secret replaced the old one");
  }

  // ---- 3. Already connected hub keeps its bot; management mode off -> fallback ----
  {
    const canManageBots = { value: true };
    const mock = await startMockTelegram({ canManageBots });
    mocks.push(mock);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-managed-keep-"));
    dirs.push(dir);
    const s = await startServer(dir, {
      TELEGRAM_API_BASE: "http://127.0.0.1:" + mock.port,
      TELEGRAM_BOT_TOKEN: MANAGER_TOKEN,
      TELEGRAM_CHAT_ID: "555",
      TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
      SWARM_PUBLIC_URL: "https://swarm.example.test",
    });
    servers.push(s);
    const base = "http://127.0.0.1:" + s.port;
    const req = await client(base);
    const hook = await fetch(base + "/api/telegram/webhook", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": WEBHOOK_SECRET }, body: JSON.stringify({ update_id: 20, managed_bot: { user: { id: 555 }, bot: { id: 222222, is_bot: true, username: "swarm_hub_bot" } } }) });
    assert.equal(hook.status, 200);
    assert.ok(mock.calls.some((c) => c.method === "getManagedBotToken"), "token fetched");
    assert.ok(!mock.calls.some((c) => c.method === "setWebhook" && c.token === MANAGED_TOKEN), "connected hub does not switch bots");
    assert.ok(mock.calls.some((c) => c.method === "sendMessage" && c.token === MANAGER_TOKEN && c.payload.text === "Swarm connected ✅"), "test message from current bot");
    let r = await req("/api/telegram/status");
    assert.ok(String(r.body.tokenMasked).startsWith("111"), "hub still uses manager bot: " + r.text);
    r = await req("/api/telegram/managed-link");
    assert.equal(r.body.lastCreated?.adopted, false);
    noSecrets(r.text, "managed-link keep");

    canManageBots.value = false;
    r = await req("/api/telegram/managed-link");
    assert.equal(r.body.link, null);
    assert.equal(r.body.reason, "management_mode_off");
    noSecrets(s.log(), "server log keep");
  }

  console.log("onboarding smoke: ok");
} finally {
  for (const s of servers) { try { s.child.kill("SIGKILL"); } catch { /* ignore */ } }
  for (const m of mocks) { try { m.srv.close(); } catch { /* ignore */ } }
  for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
}

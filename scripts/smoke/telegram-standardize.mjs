import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-tg-smoke-"));
process.env.SWARM_DATA_DIR = tmpDir;
process.env.TELEGRAM_BOT_TOKEN = "123456:FAKE_SMOKE_TOKEN";
process.env.TELEGRAM_CHAT_ID = "777001";
process.env.TELEGRAM_WEBHOOK_SECRET = "smoke-secret";
process.env.SWARM_PUBLIC_URL = "https://swarm.popelyshyn.art";

const calls = [];
let nextMsgId = 500;
globalThis.fetch = async (url, init = {}) => {
  const method = String(url).split("/").pop();
  const body = init.body ? JSON.parse(init.body) : {};
  calls.push({ method, body });
  const result = method === "sendMessage"
    ? { message_id: ++nextMsgId, chat: { id: Number(body.chat_id) || 777001 }, text: body.text }
    : true;
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, result }),
    text: async () => JSON.stringify({ ok: true, result }),
  };
};

const { createTelegram } = await import("../../server/adapters/telegram.js");
const { ICONS, BOT_COMMANDS, TELEGRAM_TEXT_MAX, TELEGRAM_CALLBACK_MAX_BYTES, buildChatMenuButton } = await import("../../server/adapters/telegram-ui.js");

const ICON_VALUES = Object.values(ICONS);
const VALID_STYLES = new Set(["primary", "success", "danger"]);

function assertButtonStandard(b, ctx) {
  assert.ok(b && typeof b.text === "string" && b.text.trim().length > 0, ctx + ": button needs non-empty text");
  const hasCanonicalIcon = ICON_VALUES.some((ic) => b.text.startsWith(ic) || b.text.endsWith(ic) || b.text.startsWith("⬜ "));
  assert.ok(hasCanonicalIcon, ctx + ": button missing canonical icon from ICONS: " + JSON.stringify(b.text));
  if (b.callback_data != null) {
    const bytes = Buffer.byteLength(String(b.callback_data), "utf8");
    assert.ok(bytes > 0 && bytes <= TELEGRAM_CALLBACK_MAX_BYTES, ctx + ": callback_data > 64 bytes: " + b.callback_data);
  }
  if (b.style != null) {
    assert.ok(VALID_STYLES.has(b.style), ctx + ": invalid button style: " + b.style);
  }
  if (b.url != null) {
    assert.ok(/^https?:\/\//.test(b.url), ctx + ": invalid button url: " + b.url);
    assert.ok(!b.url.includes("0=%3F"), ctx + ": broken deep link url: " + b.url);
  }
}

function assertMessageCall(call, ctx) {
  const { body } = call;
  assert.equal(body.parse_mode, "HTML", ctx + ": parse_mode must be HTML");
  assert.ok(typeof body.text === "string" && body.text.length > 0 && body.text.length <= TELEGRAM_TEXT_MAX, ctx + ": text length out of bounds");
  assert.ok(!body.text.includes("<script>"), ctx + ": unescaped <script> in HTML: " + body.text);
  const ik = body.reply_markup?.inline_keyboard;
  if (Array.isArray(ik)) {
    for (const row of ik) {
      assert.ok(Array.isArray(row) && row.length > 0, ctx + ": empty keyboard row");
      for (const b of row) assertButtonStandard(b, ctx);
    }
  }
  const rk = body.reply_markup?.keyboard;
  if (Array.isArray(rk)) {
    for (const row of rk) {
      for (const b of row) assertButtonStandard(b, ctx + " (reply keyboard)");
    }
  }
}

// Create > 6 projects, missions, machines, triggers to test pagination & HTML escaping
const projects = Array.from({ length: 8 }, (_, i) => ({
  id: "proj_" + i,
  name: i === 0 ? 'Swarm <script>&"Dash"' : "Project " + (i + 1),
  description: "Desc <b>raw</b> & test " + i,
  repos: [{ slug: "Loafer19/repo-" + i }],
  environments: [{ id: "env_" + i, name: "Prod", url: "https://example.com/" + i, healthzUrl: "https://example.com/" + i + "/healthz" }],
}));

const missions = Array.from({ length: 8 }, (_, i) => ({
  id: "msn_" + i,
  title: i === 0 ? 'Fix <script>XSS</script> & PR' : "Mission #" + (i + 1),
  goal: "Goal <script>alert(1)</script> " + i,
  status: i === 0 ? "waiting_human" : i === 1 ? "done" : "running",
  cycle: 2,
  maxCycles: 8,
  costUsd: 1.25,
  budgetCapUsd: 5,
  tokens: 82400,
  cachedTokens: 21000,
  elapsedSec: 185,
  projectIds: ["proj_0"],
  topologyName: "PR Squad",
  supervisorAgentName: "Supervisor",
  prUrl: i === 0 ? "https://github.com/Loafer19/swarm-dashboard/pull/45" : null,
  escalation: i === 0 ? { kind: "pr_ready", question: "Ready to merge PR #45? All 12 smoke tests passed and build is green with zero regressions across desktop and mobile." } : null,
  result: i === 1 ? "Completed all updates cleanly and verified build + tests across all viewports. ".repeat(4) : null,
  workers: [{ id: "w_" + i, title: "Worker <tag>", role: "coder", status: i === 1 ? "succeeded" : "running", elapsedSec: 90 }],
  startedAt: new Date(Date.now() - i * 60000).toISOString(),
}));

const nodes = Array.from({ length: 7 }, (_, i) => ({
  id: "node_" + i,
  name: "worker-node-" + (i + 1),
  status: i % 2 === 0 ? "online" : "offline",
  cpuPercent: 25 + i,
  memUsedGb: 2.1,
  memTotalGb: 8,
  activeRuns: 1,
  maxSlots: 4,
  draining: i === 1,
}));

const triggers = Array.from({ length: 7 }, (_, i) => ({
  id: "trg_" + i,
  name: "Trigger <" + (i + 1) + ">",
  kind: i % 3 === 0 ? "cron" : i % 3 === 1 ? "webhook" : "event",
  enabled: i % 2 === 0,
  fireCount: i + 1,
  lastResult: { status: "fired" },
  schedule: i % 3 === 0 ? "0 3 * * *" : null,
}));

const playbooks = [
  { id: "pb_ship", name: "Feature Ship", steps: [{ id: "s1", label: "Plan" }, { id: "s2", label: "Code" }] },
];

const state = {
  agents: [
    { id: "ag_1", name: "Supervisor", status: "running", currentIssue: { identifier: "SWM-1", title: "Work" } },
    { id: "ag_2", name: "Coder", status: "error", failed: true },
  ],
  analytics: { todayCostCents: 315, spend24hCents: 520, tokens24h: 195000, dailyBudgetUsd: 10, byAgent: [{ agentId: "ag_1", name: "Supervisor", costCents: 315 }] },
  attention: {
    stuckRuns: [{ id: "run_s1", agentId: "ag_2", issueIdentifier: "SWM-9", issueTitle: "Stuck <script>", stuckMinutes: 12, startedAt: new Date(Date.now() - 720000).toISOString(), error: "Lock timeout" }],
    failedRuns: [{ id: "run_f1", agentId: "ag_2", issueIdentifier: "SWM-10", issueTitle: "Failed run", startedAt: new Date(Date.now() - 300000).toISOString(), error: "Exit code 1: " + "trace ".repeat(40) }],
    approvals: [{ id: "appr_1", agentId: "ag_2", type: "git_push", payload: { summary: "Push <script> branch" } }],
    playbookGates: [{ id: "g_1", runId: "pbrun_1", stepId: "s2", playbookName: "Feature Ship", stepIndex: 1, stepCount: 2, stepLabel: "Push PR", gateContext: { reportLinks: [{ missionId: "msn_0", summary: "All checks green." }] } }],
  },
};

const tg = createTelegram({
  getState: () => state,
  exec: async (a, id) => ({ ok: true, summary: a + " " + id }),
  projects: {
    list: () => projects,
    get: (id) => projects.find((p) => p.id === id) || null,
    inferProjectIdsForMission: (m) => m.projectIds || [],
    checkHealth: async (pid) => ({ environments: (projects.find((p) => p.id === pid)?.environments || []).map((e) => ({ envId: e.id, status: "ok", latencyMs: 88, healthzUrl: e.healthzUrl })) }),
  },
  missions: {
    list: () => missions,
    get: (id) => missions.find((m) => m.id === id) || null,
    approve: (id) => ({ ...missions.find((m) => m.id === id), status: "running" }),
    reject: (id) => ({ ...missions.find((m) => m.id === id), status: "stopped" }),
    stop: (id) => ({ ...missions.find((m) => m.id === id), status: "stopped" }),
    resume: (id) => ({ ...missions.find((m) => m.id === id), status: "running" }),
    nudge: (id) => missions.find((m) => m.id === id),
    create: ({ goal }) => ({ ...missions[0], id: "msn_new", title: goal.slice(0, 40), goal, status: "running" }),
  },
  playbooks: {
    list: () => playbooks,
    get: (id) => playbooks.find((p) => p.id === id) || null,
    listRuns: () => ({ runs: [] }),
    start: (id, { task }) => ({ id: "pbrun_new", playbookId: id, playbookName: "Feature Ship", task, status: "running", steps: [] }),
  },
  triggers: {
    list: () => triggers,
    get: (id) => triggers.find((t) => t.id === id) || null,
    isPaused: () => false,
    envPaused: () => false,
    setPaused: () => {},
    update: () => {},
    fireManual: () => ({ run: { status: "fired" } }),
  },
  nodes: { list: () => nodes, setDraining: (id, v) => ({ id, draining: v }) },
  budgets: { effective: () => 10 },
});

// 1. Register commands + chat menu button
await tg.registerCommands();
const cmdCalls = calls.filter((c) => c.method === "setMyCommands");
const menuBtnCalls = calls.filter((c) => c.method === "setChatMenuButton");
assert.ok(cmdCalls.length >= 2, "setMyCommands called for default + chat scope");
assert.equal(cmdCalls[0].body.commands.length, BOT_COMMANDS.length);
assert.ok(menuBtnCalls.length >= 2, "setChatMenuButton called for default + chat scope");
assert.equal(menuBtnCalls[0].body.menu_button.type, "web_app");
assert.equal(buildChatMenuButton("http://localhost:3000").type, "commands", "non-HTTPS falls back to commands");

// 2. Unauthorized chat is ignored
const beforeUnauth = calls.length;
await tg.handleUpdate({ update_id: 9001, message: { chat: { id: 12345 }, text: "/start" } });
assert.equal(calls.length, beforeUnauth, "unauthorized chat must produce 0 calls");

// 3. /start sends persistent ReplyKeyboard + main panel (2-col grid)
const beforeStart = calls.length;
await tg.handleUpdate({ update_id: 1, message: { chat: { id: 777001 }, text: "/start" } });
const startCalls = calls.slice(beforeStart).filter((c) => c.method === "sendMessage");
assert.equal(startCalls.length, 2, "/start sends reply keyboard message + inline panel");
assert.equal(startCalls[0].body.reply_markup.is_persistent, true);
assert.equal(startCalls[0].body.reply_markup.resize_keyboard, true);
assert.ok(startCalls[0].body.reply_markup.input_field_placeholder);
const mainRows = startCalls[1].body.reply_markup.inline_keyboard;
for (const r of mainRows) assert.equal(r.length, 2, "main panel must be a symmetric 2-column grid");

// 4. Reply keyboard tap routes to command
const beforeTap = calls.length;
await tg.handleUpdate({ update_id: 2, message: { chat: { id: 777001 }, text: ICONS.triggers + " Triggers" } });
const tapCalls = calls.slice(beforeTap).filter((c) => c.method === "sendMessage");
assert.equal(tapCalls.length, 1);
assert.ok(tapCalls[0].body.text.includes("Triggers"));

// 5. /menu hide removes reply keyboard
const beforeHide = calls.length;
await tg.handleUpdate({ update_id: 3, message: { chat: { id: 777001 }, text: "/menu hide" } });
assert.equal(calls.slice(beforeHide)[0].body.reply_markup.remove_keyboard, true);

// 6. Exercise every command & callback including pagination, rich cards, alerts, unknown callback
let uid = 10;
for (const text of ["/panel", "/projects", "/missions", "/approvals", "/triggers", "/machines", "/agents", "/playbooks", "/spend", "/notify", "/help", "/mission @proj_0 Ship <script>", "/pipeline pb_ship Test task"]) {
  await tg.handleUpdate({ update_id: ++uid, message: { chat: { id: 777001 }, text } });
}

for (const data of [
  "cp:menu", "cp:projects:2", "cp:proj:proj_0", "cp:missions:2", "cp:mf:all", "cp:msn:msn_0", "cp:msn:msn_1",
  "cp:approvals", "cp:nodes:2", "cp:triggers:2", "cp:spend", "cp:notify", "cp:help",
  "nav:agents", "nav:playbooks", "cp:unknown_legacy_cb", "totally:unknown",
]) {
  await tg.handleUpdate({
    update_id: ++uid,
    callback_query: { id: "cb_" + uid, data, message: { message_id: 505, chat: { id: 777001 }, text: "prev" } },
  });
}

// Mission card with PR must enable link_preview_options + expandable blockquote
const msn0Edit = calls.find((c) => c.method === "editMessageText" && c.body.text.includes("PR #45") && c.body.text.includes("blockquote expandable"));
assert.ok(msn0Edit, "mission card must include <blockquote expandable> for long escalation");
assert.equal(msn0Edit.body.link_preview_options?.is_disabled, false);
assert.equal(msn0Edit.body.link_preview_options?.url, "https://github.com/Loafer19/swarm-dashboard/pull/45");

// Alerts, Playbook Gate, Mission Finish, Trigger Fire
await tg.onState(state);
await tg.onPlaybookGate(
  { id: "pbrun_1", playbookName: "Feature Ship", task: "Task", elapsedSec: 120, costUsd: 0.5, budgetCapUsd: 3, tokens: 12000, steps: [{ id: "s1", label: "Plan" }, { id: "s2", label: "Push" }] },
  { id: "s2", label: "Push", gateReason: "push", gateContext: { reportLinks: [{ missionId: "msn_0", summary: "All checks green." }] } },
  1
);
await tg.onMissionFinish(missions[1]);
await tg.onTriggerFire(triggers[0], { id: "trgrun_1", status: "fired", missionId: "msn_0", summary: "Fired nightly audit cleanly." });

// Validate EVERY sendMessage / editMessageText payload
const msgCalls = calls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText");
assert.ok(msgCalls.length >= 30, "expected >= 30 rendered messages, got " + msgCalls.length);
for (let i = 0; i < msgCalls.length; i++) {
  assertMessageCall(msgCalls[i], "msg#" + i + " (" + msgCalls[i].method + ")");
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log("telegram-standardize smoke OK (" + msgCalls.length + " messages checked)");

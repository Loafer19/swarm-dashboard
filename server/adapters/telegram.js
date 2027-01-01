// Two-way Telegram bridge. Optional: the dashboard works with no token configured.
import crypto from "node:crypto";
import { readJson, writeJson } from "../store/data-dir.js";
import { createProjectsPanel } from "./telegram-panel.js";
import { getCiGate, ciGateTelegramLine } from "../store/ci-gate.js";
import { isReportOnlyAudit, auditExcerpt } from "../store/review-report.js";
import { ICONS, BOT_COMMANDS as UI_BOT_COMMANDS, buildReplyKeyboard, buildRemoveKeyboard, matchReplyKeyboardText, buildChatMenuButton, buildTriggerFireCard, buildTriggerApprovalCard, buildHelpCard, footerRow, pagerRow as uiPagerRow, btn as uiBtn, urlBtn as uiUrlBtn, statusDot } from "./telegram-ui.js";
import { webhookAuthError } from "../runtime/telegram-webhook.js";

const CONFIG_FILE = "telegram.json";
const SENT_FILE = "telegram-sent.json";
const CONTEXT_FILE = "telegram-context.json";
const CONTEXT_MAX = 300;
const DAY = 86400000;
const LIVE_THROTTLE_MS = 6000;
const PENDING_RUN_TTL_MS = 15 * 60 * 1000;
const ACTIVE_RUN_STATUSES = new Set(["running", "queued", "in_progress", "starting"]);
const DONE_RUN_STATUSES = new Set(["succeeded", "completed"]);
const GITHUB_PR_RE = /https:\/\/github\.com\/[^\s)\]>"]+\/pull\/\d+/i;

const DEFAULT_ALERTS = {
  stuck: true,
  failed: true,
  budget: true,
  attention: true,
  completions: true,
  progress: true,
  gates: true,
  eveningDigest: false,
  environments: true,
  missionFailed: true,
  workerHealth: true,
  machines: true,
  triggerFailures: true,
  storage: true,
};

const BOT_COMMANDS = [
  { command: "menu", description: "Control panel: Projects, Missions, Nodes, Approvals, Spend" },
  { command: "projects", description: "Projects & environment health" },
  { command: "missions", description: "Missions (filter: active|waiting|done|all)" },
  { command: "mission", description: "Start a mission: /mission [@project] <goal>" },
  { command: "pipeline", description: "Run a playbook: /pipeline <playbook> <task>" },
  { command: "triggers", description: "List, toggle & fire triggers" },
  { command: "nodes", description: "Worker nodes: CPU/RAM, drain" },
  { command: "spend", description: "Spend today & by project" },
  { command: "status", description: "Snapshot & quick actions" },
  { command: "playbooks", description: "Active & recent playbook runs" },
  { command: "run", description: "Start a playbook run" },
  { command: "agents", description: "List & control agents" },
  { command: "approvals", description: "Pending approvals & gates" },
  { command: "tasks", description: "Stuck, failed & open tasks" },
  { command: "task", description: "Create a new task" },
  { command: "mute", description: "Quiet mode (e.g. /mute 2h)" },
  { command: "notify", description: "Notification settings" },
  { command: "help", description: "Show all commands" },
];

function envConfig() {
  return {
    token: process.env.TELEGRAM_BOT_TOKEN || "",
    chatId: process.env.TELEGRAM_CHAT_ID || "",
    secret: process.env.TELEGRAM_WEBHOOK_SECRET || "",
    enabled: true,
    alerts: { ...DEFAULT_ALERTS },
    minCompletionMinutes: 2,
    minCompletionCost: 0.25,
    mutedUntil: null,
  };
}

function loadStored() {
  const raw = readJson(CONFIG_FILE, null);
  return raw && typeof raw === "object" ? raw : {};
}

function maskToken(token) {
  const t = String(token || "");
  if (!t) return "";
  if (t.length <= 8) return "••••••••";
  return t.slice(0, 3) + "…" + t.slice(-2);
}

export function safeTelegramError(err) {
  return String(err?.message || err || "telegram error").replace(/bot[^/\s]+/gi, "bot<redacted>").slice(0, 300);
}

const PAGE_SIZE = 8;

// Telegram replies show time in Kyiv (EET/EEST), not UTC.
export function kyivTime(t = new Date()) {
  const d = t instanceof Date ? t : new Date(t);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Kyiv", hour: "2-digit", minute: "2-digit", hour12: false, timeZoneName: "short" }).formatToParts(d);
  const get = (k) => parts.find((x) => x.type === k)?.value || "";
  const zone = get("timeZoneName").replace("GMT+2", "EET").replace("GMT+3", "EEST");
  return get("hour") + ":" + get("minute") + (zone ? " " + zone : "");
}

export function kyivDateTime(t) {
  if (!t) return "";
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return "";
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Kyiv", day: "2-digit", month: "short" }).format(d);
  return day + " " + kyivTime(d);
}

function kyivDateKey(t = new Date()) {
  const d = t instanceof Date ? t : new Date(t);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
  const get = (k) => parts.find((x) => x.type === k)?.value || "";
  return get("year") + "-" + get("month") + "-" + get("day");
}

function kyivClock(t = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Kyiv", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(t);
  const get = (k) => Number(parts.find((x) => x.type === k)?.value || 0);
  return { dateKey: kyivDateKey(t), hour: get("hour"), minute: get("minute") };
}

function pageOf(arg, total) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const n = Math.floor(Number(arg));
  const page = Number.isFinite(n) && n >= 1 ? Math.min(n, pages) : 1;
  return { page, pages, start: (page - 1) * PAGE_SIZE };
}

function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function clampNum(v, lo, hi, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

function fmtDurSec(sec) {
  const s = Math.max(0, Math.round(Number(sec || 0)));
  if (s < 60) return s + "s";
  const m = Math.floor(s / 60);
  if (m < 60) return m + "m" + (s % 60 ? " " + (s % 60) + "s" : "");
  const h = Math.floor(m / 60);
  if (h < 48) return h + "h" + (m % 60 ? " " + (m % 60) + "m" : "");
  return Math.floor(h / 24) + "d " + (h % 24) + "h";
}

function fmtDurMs(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "";
  return fmtDurSec(ms / 1000);
}

function fmtUsd(n) {
  return "$" + Number(n || 0).toFixed(2);
}

function fmtTokens(n) {
  const v = Number(n || 0);
  if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (v >= 1e3) return (v / 1e3).toFixed(1) + "k";
  return String(Math.round(v));
}

function progressBar(pct, width = 10) {
  const p = Math.max(0, Math.min(100, Math.round(Number(pct || 0))));
  const filled = Math.round((p / 100) * width);
  return "[" + "█".repeat(filled) + "░".repeat(Math.max(0, width - filled)) + "] " + p + "%";
}

function statusIcon(status) {
  const s = String(status || "").toLowerCase();
  if (["done", "succeeded", "completed"].includes(s)) return "🟢";
  if (["failed", "error"].includes(s)) return "🔴";
  if (["stuck", "waiting_approval", "waiting_gate", "timed_out", "warn", "blocked"].includes(s)) return "🟡";
  if (["budget_stopped", "over", "rejected"].includes(s)) return "⛔";
  if (["running", "starting", "in_progress", "queued"].includes(s)) return "🔵";
  if (["paused", "stopped", "cancelled"].includes(s)) return "⏸";
  return "🔵";
}

function stepIcon(status) {
  const s = String(status || "").toLowerCase();
  if (["done", "succeeded", "completed"].includes(s)) return "✅";
  if (["running", "starting", "in_progress"].includes(s)) return "🔄";
  if (s === "waiting_approval" || s === "waiting_gate") return "🟡";
  if (s === "failed") return "❌";
  if (s === "rejected") return "⛔";
  if (["stopped", "skipped", "cancelled"].includes(s)) return "⏭";
  return "⏳";
}

// Flatten linear or future DAG/parallel step structures gracefully.
function flattenSteps(run) {
  const out = [];
  const walk = (list, prefix = "") => {
    if (!Array.isArray(list)) return;
    list.forEach((s, idx) => {
      const num = prefix ? prefix + "." + (idx + 1) : String(idx + 1);
      out.push({ step: s, num });
      if (Array.isArray(s.substeps) && s.substeps.length) walk(s.substeps, num);
      if (Array.isArray(s.branches) && s.branches.length) walk(s.branches, num);
    });
  };
  walk(run?.steps || []);
  return out;
}

function stepDurSec(s, now = Date.now()) {
  if (!s) return null;
  if (typeof s.durationSec === "number" && s.durationSec > 0) return s.durationSec;
  if (typeof s.elapsedSec === "number" && s.elapsedSec > 0) return s.elapsedSec;
  if (typeof s.simElapsedSec === "number" && s.simElapsedSec > 0) return s.simElapsedSec;
  if (s.startedAt) {
    const start = new Date(s.startedAt).getTime();
    const end = s.finishedAt ? new Date(s.finishedAt).getTime() : now;
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) return (end - start) / 1000;
  }
  return null;
}

function detectPrUrl(run) {
  const steps = flattenSteps(run).map((x) => x.step);
  for (let i = steps.length - 1; i >= 0; i--) {
    const out = String(steps[i]?.output || "");
    const m = out.match(GITHUB_PR_RE);
    if (m) return m[0];
  }
  const err = String(run?.error || "");
  const em = err.match(GITHUB_PR_RE);
  return em ? em[0] : null;
}

function parseMuteDuration(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return null;
  if (["off", "0", "none", "unmute", "clear"].includes(s)) return 0;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(m|min|mins|h|hr|hrs|d|day|days)?$/);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = m[2] || "m";
  if (unit.startsWith("d")) return Math.min(7 * DAY, Math.round(val * DAY));
  if (unit.startsWith("h")) return Math.min(7 * DAY, Math.round(val * 3600000));
  return Math.min(7 * DAY, Math.round(val * 60000));
}

export function renderCard({ icon, title, id, subtitle, progressPct, elapsedMs, etaMs, lines, quote, footer, buttons, quoteMax = 900 } = {}) {
  const header = (icon ? icon + " " : "") + "<b>" + esc(title || "Swarm") + "</b>" + (id ? " · <code>" + esc(id) + "</code>" : "");
  const parts = [header];
  if (subtitle) parts.push(esc(String(subtitle).slice(0, 320)));

  const meta = [];
  if (progressPct != null && Number.isFinite(Number(progressPct))) meta.push("<code>" + progressBar(progressPct) + "</code>");
  if (elapsedMs != null && Number.isFinite(Number(elapsedMs)) && Number(elapsedMs) >= 0) meta.push("⏱ " + fmtDurMs(elapsedMs));
  if (etaMs != null && Number.isFinite(Number(etaMs)) && Number(etaMs) > 0) meta.push("ETA ~" + fmtDurMs(etaMs));
  if (meta.length) parts.push(meta.join(" · "));

  const bodyLines = (lines || []).filter((l) => l != null && String(l).length > 0).map((l) => String(l));
  if (bodyLines.length) parts.push(bodyLines.join("\n"));

  const cleanFooter = footer ? "<i>" + esc(footer) + "</i>" : "";
  const cleanQuote = quote ? String(quote).trim() : "";

  const assemble = (qText, bLines) => {
    const out = [header];
    if (subtitle) out.push(esc(String(subtitle).slice(0, 320)));
    if (meta.length) out.push(meta.join(" · "));
    if (bLines.length) out.push(bLines.join("\n"));
    if (qText) {
      const exp = qText.length > 140 || (qText.match(/\n/g) || []).length >= 2;
      out.push(exp ? "<blockquote expandable>" + esc(qText) + "</blockquote>" : "<blockquote>" + esc(qText) + "</blockquote>");
    }
    if (cleanFooter) out.push(cleanFooter);
    return out.join("\n");
  };

  let q = cleanQuote.slice(0, quoteMax);
  let bl = bodyLines.slice();
  let html = assemble(q, bl);
  if (html.length > 3850 && q) {
    const avail = Math.max(80, q.length - (html.length - 3800));
    q = q.slice(0, avail) + "…";
    html = assemble(q, bl);
  }
  while (html.length > 3850 && bl.length > 2) {
    bl = bl.slice(0, bl.length - 1);
    html = assemble(q, [...bl, "…"]);
  }
  if (html.length > 3900) html = html.slice(0, 3897) + "…";

  const rows = (buttons || []).filter((r) => Array.isArray(r) && r.length > 0);
  return { html, text: html, rows };
}

// Overridable so smoke tests can point the bridge at a mock Bot API.
function telegramApiBase() {
  return String(process.env.TELEGRAM_API_BASE || "https://api.telegram.org").replace(/\/$/, "");
}

const MANAGED_STATE_FILE = "telegram-managed.json";
const MANAGER_UPDATES = ["message", "callback_query", "managed_bot"];

function loadManagedState() {
  const raw = readJson(MANAGED_STATE_FILE, null);
  return raw && typeof raw === "object" ? raw : {};
}

function saveManagedState(patch) {
  const next = { ...loadManagedState(), ...patch };
  writeJson(MANAGED_STATE_FILE, next);
  return next;
}

export function createTelegram({ onManagedChange = null, getState, exec, playbooks, missions, projects = null, triggers = null, nodes = null, budgets = null }) {
  const stats = { lastSentAt: null, lastError: null, polling: process.env.TELEGRAM_POLLING === "1" };
  let primed = false;
  let polling = false;
  let pollStop = false;
  let digestTimer = null;
  const seenUpdates = new Set();
  const activeRunIds = new Set();
  const liveProgress = new Map(); // runId -> { lastEditAt, lastPct, lastStatus, lastStepKey, timer, latestRun, creating }
  const pendingRun = new Map(); // chatId -> { playbookId, playbookName, at }
  let contextCache = null;

  function effective() {
    const base = envConfig();
    const stored = loadStored();
    const alerts = { ...base.alerts, ...(stored.alerts || {}) };
    const mutedUntil = stored.mutedUntil != null && Number(stored.mutedUntil) > Date.now() ? Number(stored.mutedUntil) : null;
    return {
      token: stored.token != null ? String(stored.token) : base.token,
      chatId: stored.chatId != null ? String(stored.chatId) : base.chatId,
      secret: stored.secret != null ? String(stored.secret) : base.secret,
      enabled: stored.enabled != null ? Boolean(stored.enabled) : base.enabled,
      alerts,
      minCompletionMinutes: stored.minCompletionMinutes != null ? clampNum(stored.minCompletionMinutes, 0, 1440, base.minCompletionMinutes) : base.minCompletionMinutes,
      minCompletionCost: stored.minCompletionCost != null ? clampNum(stored.minCompletionCost, 0, 10000, base.minCompletionCost) : base.minCompletionCost,
      mutedUntil,
    };
  }

  function isMuted(cfg = effective()) {
    return Boolean(cfg.mutedUntil && cfg.mutedUntil > Date.now());
  }

  function publicStatus() {
    const cfg = effective();
    const pub = (process.env.SWARM_PUBLIC_URL || "").replace(/\/$/, "");
    return {
      configured: Boolean(cfg.token && cfg.chatId),
      enabled: cfg.enabled,
      chatId: cfg.chatId || "",
      tokenSet: Boolean(cfg.token),
      tokenMasked: maskToken(cfg.token),
      secretSet: Boolean(cfg.secret),
      alerts: cfg.alerts,
      minCompletionMinutes: cfg.minCompletionMinutes,
      minCompletionCost: cfg.minCompletionCost,
      mutedUntil: cfg.mutedUntil,
      lastSentAt: stats.lastSentAt,
      lastError: stats.lastError,
      polling: stats.polling,
      publicUrl: pub,
      webhookPath: "/api/telegram/webhook",
      webhookHint: (pub || "https://<your-host>") + "/api/telegram/webhook",
    };
  }

  function updateConfig(body) {
    const stored = loadStored();
    const next = { ...stored };
    if (body.token != null) {
      const token = String(body.token);
      if (token && !token.includes("…") && !token.includes("•")) next.token = token;
      if (token === "") next.token = "";
    }
    if (body.chatId != null) next.chatId = String(body.chatId).trim();
    if (body.secret != null) {
      const secret = String(body.secret);
      if (secret && !secret.includes("•")) next.secret = secret;
      if (secret === "") next.secret = "";
    }
    if (body.enabled != null) next.enabled = Boolean(body.enabled);
    if (body.alerts && typeof body.alerts === "object") {
      const prevAlerts = { ...DEFAULT_ALERTS, ...(stored.alerts || {}) };
      for (const k of Object.keys(DEFAULT_ALERTS)) {
        if (body.alerts[k] != null) prevAlerts[k] = Boolean(body.alerts[k]);
      }
      next.alerts = prevAlerts;
    }
    if (body.minCompletionMinutes != null) {
      next.minCompletionMinutes = clampNum(body.minCompletionMinutes, 0, 1440, 2);
    }
    if (body.minCompletionCost != null) {
      next.minCompletionCost = Math.round(clampNum(body.minCompletionCost, 0, 10000, 0.25) * 100) / 100;
    }
    if (body.mutedUntil !== undefined) {
      const ts = body.mutedUntil ? Number(body.mutedUntil) : null;
      next.mutedUntil = ts && Number.isFinite(ts) && ts > Date.now() ? ts : null;
    }
    writeJson(CONFIG_FILE, next);
    if (effective().token) registerCommands().catch(() => {});
    return publicStatus();
  }


  // ---------- Managed bots (Bot API 9.6) ----------
  // The hub's configured bot is the manager bot. A bot created through the
  // t.me/newbot/<manager>/<suggested> link is reported to the manager as an
  // update.managed_bot (ManagedBotUpdated) and, in the manager's chat with the
  // creator, as message.managed_bot_created (ManagedBotCreated).
  function managerToken() {
    const env = String(process.env.TELEGRAM_MANAGER_BOT || "").trim();
    if (/^\d+:[\w-]+$/.test(env)) return env;
    return effective().token;
  }

  function managerUsernameOverride() {
    const env = String(process.env.TELEGRAM_MANAGER_BOT || "").trim().replace(/^@/, "");
    return env && !env.includes(":") ? env : "";
  }

  async function callAs(token, method, payload) {
    const res = await fetch(telegramApiBase() + "/bot" + token + "/" + method, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload || {}),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { ok: false, description: text.slice(0, 200) }; }
    if (!res.ok || data.ok === false) {
      const e = new Error(safeTelegramError(data.description || ("Telegram " + res.status)));
      e.status = res.status || 502;
      throw e;
    }
    return data;
  }

  function managedFromUpdate(update) {
    if (!update) return null;
    if (update.managed_bot?.bot) return { bot: update.managed_bot.bot, user: update.managed_bot.user || null };
    const m = update.message;
    if (m?.managed_bot_created?.bot) return { bot: m.managed_bot_created.bot, user: m.from || (m.chat?.type === "private" ? { id: m.chat.id } : null) };
    return null;
  }

  function suggestedUsername() {
    const base = (managerUsernameOverride() || "swarm").toLowerCase().replace(/[^a-z0-9_]/g, "").replace(/_?bot$/, "") || "swarm";
    return (base + "_hub_bot").slice(0, 32);
  }

  async function managedLink() {
    const token = managerToken();
    const cfg = effective();
    const state = loadManagedState();
    const out = {
      connected: Boolean(cfg.token && cfg.chatId),
      botConfigured: Boolean(cfg.token),
      managerConfigured: Boolean(token),
      managerUsername: null,
      canManageBots: null,
      link: null,
      reason: null,
      publicUrl: (process.env.SWARM_PUBLIC_URL || "").replace(/\/$/, ""),
      lastCreated: state.lastCreated || null,
      pendingAdoption: state.pendingAdoption || null,
      lastError: state.lastError || null,
    };
    if (!token) {
      out.reason = "no_manager";
      return out;
    }
    let me;
    try {
      me = (await callAs(token, "getMe", {})).result || {};
    } catch (e) {
      out.reason = "manager_unreachable";
      out.lastError = safeTelegramError(e);
      return out;
    }
    out.managerUsername = managerUsernameOverride() || me.username || null;
    out.canManageBots = me.can_manage_bots === true;
    if (!out.canManageBots) {
      out.reason = "management_mode_off";
      return out;
    }
    if (!out.managerUsername) {
      out.reason = "no_manager";
      return out;
    }
    out.link = "https://t.me/newbot/" + encodeURIComponent(out.managerUsername) + "/" + suggestedUsername() + "?name=" + encodeURIComponent("Swarm");
    // Make sure the manager webhook delivers managed_bot updates. Only touch it
    // when a public URL is known and the webhook secret is configured.
    if (out.publicUrl && cfg.secret && token === cfg.token) {
      try {
        const info = (await callAs(token, "getWebhookInfo", {})).result || {};
        const allowed = Array.isArray(info.allowed_updates) ? info.allowed_updates : null;
        const want = out.publicUrl + "/api/telegram/webhook";
        if (info.url !== want || (allowed && !allowed.includes("managed_bot"))) {
          await callAs(token, "setWebhook", {
            url: want,
            secret_token: cfg.secret,
            allowed_updates: allowed ? [...new Set([...allowed, ...MANAGER_UPDATES])] : MANAGER_UPDATES,
          });
        }
      } catch (e) {
        out.lastError = safeTelegramError(e);
      }
    }
    saveManagedState({ requestedAt: new Date().toISOString() });
    return out;
  }

  async function handleManagedBot({ bot, user }) {
    const mgr = managerToken();
    if (!mgr || !bot?.id) return;
    const cfg = effective();
    const creatorId = user?.id != null ? String(user.id) : null;
    const state = loadManagedState();
    // The same creation can arrive twice (managed_bot update + service message).
    if (state.lastCreated && String(state.lastCreated.botId) === String(bot.id) && state.lastCreated.done) return;
    // When no control chat is configured yet, never auto-adopt the first
    // Telegram user who creates a managed bot. Stage it for explicit operator
    // confirmation in the authenticated dashboard instead.
    if (!cfg.chatId) {
      const pending = { botId: bot.id, username: bot.username || null, creatorId, at: new Date().toISOString() };
      saveManagedState({
        pendingAdoption: pending,
        lastCreated: { ...pending, done: false, adopted: false, pending: true },
        lastError: null,
      });
      journalManaged();
      return;
    }
    // Only the configured owner chat may interact with managed bot events.
    if (creatorId && String(cfg.chatId) !== creatorId) {
      saveManagedState({ lastError: "managed bot created by a different Telegram user; ignored", lastCreated: { botId: bot.id, username: bot.username || null, at: new Date().toISOString(), done: true, adopted: false, ignored: true } });
      journalManaged();
      return;
    }
    let token;
    try {
      token = (await callAs(mgr, "getManagedBotToken", { user_id: bot.id })).result;
    } catch (e) {
      saveManagedState({ lastError: "getManagedBotToken: " + safeTelegramError(e) });
      journalManaged();
      return;
    }
    if (typeof token !== "string" || !token) {
      saveManagedState({ lastError: "getManagedBotToken returned no token" });
      return;
    }
    const record = { botId: bot.id, username: bot.username || null, creatorId, at: new Date().toISOString(), done: true, adopted: false };
    let testSent = false;
    try {
      if (creatorId) {
        await callAs(mgr, "sendMessage", { chat_id: creatorId, text: "Swarm connected ✅" });
        testSent = true;
      }
      saveManagedState({ lastCreated: { ...record, testSent }, lastError: null });
    } catch (e) {
      saveManagedState({ lastCreated: { ...record, testSent }, lastError: safeTelegramError(e) });
    }
    journalManaged();
  }

  async function adoptManagedBot({ botId } = {}) {
    const mgr = managerToken();
    if (!mgr) {
      const e = new Error("Manager bot is not configured");
      e.status = 503;
      throw e;
    }
    const cfg = effective();
    if (cfg.chatId) {
      const e = new Error("Telegram chat is already configured");
      e.status = 409;
      throw e;
    }
    const state = loadManagedState();
    const pending = state.pendingAdoption;
    if (!pending || !pending.botId) {
      const e = new Error("No pending managed bot to adopt");
      e.status = 404;
      throw e;
    }
    if (botId != null && String(botId) !== String(pending.botId)) {
      const e = new Error("Pending managed bot id does not match");
      e.status = 409;
      throw e;
    }
    let token;
    try {
      token = (await callAs(mgr, "getManagedBotToken", { user_id: pending.botId })).result;
    } catch (e) {
      saveManagedState({ lastError: "getManagedBotToken: " + safeTelegramError(e) });
      journalManaged();
      throw e;
    }
    if (typeof token !== "string" || !token) {
      const e = new Error("getManagedBotToken returned no token");
      e.status = 502;
      saveManagedState({ lastError: e.message });
      throw e;
    }
    const secret = crypto.randomBytes(24).toString("hex");
    const pub = (process.env.SWARM_PUBLIC_URL || "").replace(/\/$/, "");
    let testSent = false;
    try {
      if (pub) {
        await callAs(token, "setWebhook", { url: pub + "/api/telegram/webhook", secret_token: secret, allowed_updates: MANAGER_UPDATES });
      }
      const stored = loadStored();
      writeJson(CONFIG_FILE, { ...stored, token, secret: pub ? secret : stored.secret, chatId: pending.creatorId || stored.chatId || "", enabled: true });
      if (pending.creatorId) {
        await callAs(token, "sendMessage", { chat_id: pending.creatorId, text: "Swarm connected ✅" });
        testSent = true;
      }
      registerCommands().catch(() => {});
      const record = { botId: pending.botId, username: pending.username || null, creatorId: pending.creatorId, at: new Date().toISOString(), done: true, adopted: true, testSent };
      saveManagedState({ pendingAdoption: null, lastCreated: record, lastError: null });
      journalManaged();
      return { ok: true, adopted: true, botId: pending.botId, username: pending.username || null, chatId: pending.creatorId || "" };
    } catch (e) {
      saveManagedState({ lastError: safeTelegramError(e) });
      journalManaged();
      throw e;
    }
  }
  function journalManaged() {
    try { if (typeof onManagedChange === "function") onManagedChange(); } catch { /* ignore */ }
  }

  // ---------- context LRU for Reply-to-Steer ----------
  function loadContext() {
    if (contextCache) return contextCache;
    const raw = readJson(CONTEXT_FILE, null);
    if (raw && typeof raw === "object" && Array.isArray(raw.order) && raw.map && typeof raw.map === "object") {
      contextCache = raw;
    } else {
      contextCache = { order: [], map: {} };
    }
    return contextCache;
  }

  function recordContext(messageId, ctx) {
    if (!messageId || !ctx || !ctx.type) return;
    const store = loadContext();
    const key = String(messageId);
    const idx = store.order.indexOf(key);
    if (idx >= 0) store.order.splice(idx, 1);
    store.order.push(key);
    store.map[key] = { ...ctx, at: Date.now() };
    while (store.order.length > CONTEXT_MAX) {
      const oldest = store.order.shift();
      delete store.map[oldest];
    }
    try { writeJson(CONTEXT_FILE, store); } catch {}
  }

  function lookupContext(messageId) {
    if (!messageId) return null;
    const store = loadContext();
    return store.map[String(messageId)] || null;
  }

  // ---------- Telegram Bot API ----------
  async function call(method, payload, { allowEmpty = false } = {}) {
    const token = effective().token;
    if (!token) {
      const e = new Error("Telegram is not configured");
      e.status = 503;
      throw e;
    }
    const res = await fetch(telegramApiBase() + "/bot" + token + "/" + method, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload || {}),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { ok: false, description: text.slice(0, 200) }; }
    if (!res.ok || data.ok === false) {
      const e = new Error(data.description || ("Telegram " + res.status));
      e.status = res.status || 502;
      throw e;
    }
    if (!allowEmpty && data.result == null && method !== "answerCallbackQuery") return data;
    return data;
  }

  async function registerCommands() {
    const cfg = effective();
    if (!cfg.token) return false;
    await call("setMyCommands", { commands: UI_BOT_COMMANDS }, { allowEmpty: true });
    const menuButton = buildChatMenuButton(dashboardUrl());
    await call("setChatMenuButton", { menu_button: menuButton }, { allowEmpty: true }).catch(() => {});
    if (cfg.chatId) {
      const cid = Number(cfg.chatId) || cfg.chatId;
      await call("setMyCommands", { commands: UI_BOT_COMMANDS, scope: { type: "chat", chat_id: cid } }, { allowEmpty: true }).catch(() => {});
      await call("setChatMenuButton", { chat_id: cid, menu_button: menuButton }, { allowEmpty: true }).catch(() => {});
    }
    return true;
  }

  async function send(chatId, text, extra, ctx = null) {
    const cfg = effective();
    const id = chatId || cfg.chatId;
    if (!cfg.token || !id) return null;
    const data = await call("sendMessage", {
      chat_id: id,
      text: String(text).slice(0, 3900),
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...extra,
    });
    stats.lastSentAt = new Date().toISOString();
    stats.lastError = null;
    const msgId = data?.result?.message_id;
    if (msgId && ctx) recordContext(msgId, ctx);
    return data;
  }

  // Unified notification gate: respects enabled, category flag, and quiet mode.
  async function notify(text, rows, opts = {}) {
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId) return false;
    if (opts.category && cfg.alerts[opts.category] === false) return false;
    if (!opts.critical && isMuted(cfg)) return false;
    const extra = { ...(buttons(rows) || {}) };
    if (opts.disableNotification) extra.disable_notification = true;
    await send(cfg.chatId, text, extra, opts.ctx || null);
    return true;
  }

  function loadSent() {
    const raw = readJson(SENT_FILE, null);
    if (raw && typeof raw === "object" && raw.keys) return raw;
    return { keys: {} };
  }

  function remember(sent, key) {
    sent.keys[key] = Date.now();
    const cutoff = Date.now() - 7 * DAY;
    for (const [k, t] of Object.entries(sent.keys)) if (t < cutoff) delete sent.keys[k];
    writeJson(SENT_FILE, sent);
  }

  function agentName(state, id) {
    return state?.agents?.find((a) => a.id === id)?.name || "agent";
  }

  function buttons(rows) {
    if (!rows?.length) return undefined;
    return { reply_markup: { inline_keyboard: rows } };
  }

  function btn(text, data, style = null) {
    return uiBtn(text, data, style);
  }

  function urlBtn(text, url, style = null) {
    return uiUrlBtn(text, url, style);
  }

  function dashboardUrl() {
    return (process.env.SWARM_PUBLIC_URL || "https://swarm.popelyshyn.art").replace(/\/$/, "");
  }

  function deepLink(params) {
    const base = dashboardUrl();
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v != null && String(v).length > 0) sp.set(k, String(v));
    }
    const qs = sp.toString();
    return qs ? base + "/?" + qs : base;
  }

  function openBtn(params, label = ICONS.open + " Open in Swarm", style = null) {
    return urlBtn(label, deepLink(params), style);
  }

  function short(s, n = 18) {
    const t = String(s ?? "");
    return t.length > n ? t.slice(0, n - 1) + "…" : t;
  }

  function runElapsedMs(run) {
    if (!run?.startedAt) return null;
    const start = new Date(run.startedAt).getTime();
    const end = run.finishedAt ? new Date(run.finishedAt).getTime() : Date.now();
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
    return end - start;
  }

  // ---------- Rich Alert Cards ----------
  function collect(state) {
    const cfg = effective();
    const items = [];
    const attention = state?.attention || {};
    if (cfg.alerts.stuck) {
      for (const run of attention.stuckRuns || []) {
        const aName = agentName(state, run.agentId);
        const link = run.agentId ? { agent: run.agentId } : run.issueId ? { issue: run.issueId } : {};
        const card = renderCard({
          icon: "🟡",
          title: "STUCK · " + aName,
          id: run.issueIdentifier || run.id?.slice(0, 8),
          subtitle: run.issueTitle || "No recent output",
          elapsedMs: runElapsedMs(run),
          lines: [
            run.stuckMinutes ? "Silent for <b>" + run.stuckMinutes + "m</b>" : null,
            run.error ? esc(short(run.error, 200)) : null,
          ],
          footer: kyivTime(),
          buttons: [
            ...(run.agentId
              ? [[btn(ICONS.wake + " Wake", "ag:wake:" + run.agentId, "primary"), btn(ICONS.retry + " Retry", "ag:retry:" + run.agentId)],
                 [btn(ICONS.stop + " Stop", "ag:stop:" + run.agentId, "danger"), btn(ICONS.inspect + " Inspect", "see:" + run.agentId)]]
              : [[btn(ICONS.retry + " Retry", "retry:" + run.id, "primary"), btn(ICONS.stop + " Stop", "stop:" + run.id, "danger")]]),
            [openBtn(link), btn(ICONS.home + " Home", "cp:menu")],
          ],
        });
        items.push({
          key: "stuck:" + run.id,
          html: card.html,
          rows: card.rows,
          ctx: run.issueId
            ? { type: "issue", issueId: run.issueId, agentId: run.agentId || null, label: run.issueIdentifier || aName }
            : run.agentId
              ? { type: "agent", agentId: run.agentId, label: aName }
              : null,
        });
      }
    }
    if (cfg.alerts.failed) {
      for (const run of attention.failedRuns || []) {
        const aName = agentName(state, run.agentId);
        const link = run.agentId ? { agent: run.agentId } : run.issueId ? { issue: run.issueId } : {};
        const card = renderCard({
          icon: "🔴",
          title: "FAILED · " + aName,
          id: run.issueIdentifier || run.id?.slice(0, 8),
          subtitle: run.issueTitle || "",
          elapsedMs: runElapsedMs(run),
          quote: run.error || "Run failed",
          footer: kyivTime(),
          buttons: [
            ...(run.agentId
              ? [[btn(ICONS.retry + " Retry", "ag:retry:" + run.agentId, "primary"), btn(ICONS.stop + " Stop", "ag:stop:" + run.agentId, "danger")],
                 [btn(ICONS.wake + " Wake", "ag:wake:" + run.agentId), btn(ICONS.inspect + " Inspect", "see:" + run.agentId)]]
              : [[btn(ICONS.retry + " Retry", "retry:" + run.id, "primary")]]),
            [openBtn(link), btn(ICONS.home + " Home", "cp:menu")],
          ],
        });
        items.push({
          key: "failed:" + run.id,
          html: card.html,
          rows: card.rows,
          ctx: run.issueId
            ? { type: "issue", issueId: run.issueId, agentId: run.agentId || null, label: run.issueIdentifier || aName }
            : run.agentId
              ? { type: "agent", agentId: run.agentId, label: aName }
              : null,
        });
      }
    }
    if (cfg.alerts.budget) {
      for (const agent of state?.agents || []) {
        const level = agent.budget?.level;
        if (level !== "warn" && level !== "over") continue;
        const b = agent.budget;
        const which = (b.dailyPct != null && b.dailyPct >= (level === "over" ? 100 : 80)) ? "daily" : "monthly";
        const pct = which === "daily" ? b.dailyPct : b.monthlyPct;
        const spent = which === "daily" ? b.spentTodayCents : b.spentMonthCents;
        const cap = which === "daily" ? b.dailyUsd : b.monthlyUsd;
        const card = renderCard({
          icon: level === "over" ? "⛔" : "🟡",
          title: "BUDGET " + level.toUpperCase() + " · " + agent.name,
          progressPct: pct != null ? Math.round(pct) : null,
          lines: [
            esc(which) + " spend <b>" + fmtUsd((spent || 0) / 100) + "</b>" + (cap != null ? " / " + fmtUsd(cap) : ""),
          ],
          footer: kyivTime(),
          buttons: [
            [btn(ICONS.inspect + " Inspect", "see:" + agent.id), btn(ICONS.agents + " Agents", "nav:agents")],
            [openBtn({ agent: agent.id }), btn(ICONS.home + " Home", "cp:menu")],
          ],
        });
        items.push({
          key: "budget:" + agent.id + ":" + level + ":" + which,
          html: card.html,
          rows: card.rows,
          critical: level === "over",
          ctx: { type: "agent", agentId: agent.id, label: agent.name },
        });
      }
    }
    if (cfg.alerts.attention) {
      for (const approval of attention.approvals || []) {
        const aName = agentName(state, approval.agentId);
        const summary = approval.payload?.summary || approval.payload?.title || approval.type || "approval";
        const card = renderCard({
          icon: "🟡",
          title: "APPROVAL · " + aName,
          id: approval.id?.slice(0, 8),
          quote: summary,
          footer: kyivTime(),
          buttons: [
            [btn("Approve", "appr:approve:" + approval.id), btn("Reject", "appr:reject:" + approval.id), btn("Inspect", "see:" + (approval.agentId || approval.id))],
            [openBtn(approval.agentId ? { agent: approval.agentId } : {})],
          ],
        });
        items.push({
          key: "approval:" + approval.id,
          html: card.html,
          rows: card.rows,
          ctx: approval.agentId ? { type: "agent", agentId: approval.agentId, label: aName } : null,
        });
      }
      for (const issue of attention.blockedIssues || []) {
        const card = renderCard({
          icon: "🟡",
          title: "BLOCKED",
          id: issue.identifier || issue.id,
          subtitle: issue.title || "",
          footer: kyivTime(),
          buttons: [
            [btn("Inspect", "seei:" + issue.id), openBtn({ issue: issue.id })],
          ],
        });
        items.push({
          key: "blocked:" + issue.id,
          html: card.html,
          rows: card.rows,
          ctx: { type: "issue", issueId: issue.id, agentId: issue.assigneeAgentId || null, label: issue.identifier || issue.title || issue.id },
        });
      }
      for (const agent of attention.errorAgents || []) {
        const card = renderCard({
          icon: "🔴",
          title: "AGENT ERROR · " + agent.name,
          quote: agent.errorReason || agent.status || "error",
          footer: kyivTime(),
          buttons: [
            [btn("Wake", "ag:wake:" + agent.id), btn("Retry", "ag:retry:" + agent.id), btn("Inspect", "see:" + agent.id)],
            [openBtn({ agent: agent.id })],
          ],
        });
        items.push({
          key: "error:" + agent.id,
          html: card.html,
          rows: card.rows,
          ctx: { type: "agent", agentId: agent.id, label: agent.name },
        });
      }
    }
    return items;
  }

  async function notifyBudgetAutoStop({ agent, which, spent, cap, activeRuns }) {
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId || !cfg.alerts.budget) return false;
    const n = activeRuns?.length || 0;
    const card = renderCard({
      icon: "⛔",
      title: "BUDGET LIMIT · AUTO-STOPPED",
      id: agent?.name,
      lines: [
        esc(which) + " spend <b>" + fmtUsd((spent || 0) / 100) + "</b> / " + fmtUsd(cap),
        "Agent paused" + (n ? ", " + n + " active run" + (n === 1 ? "" : "s") + " cancelled" : "") + ".",
        "Raise the cap in Analytics → Agent budgets to resume.",
      ],
      footer: kyivTime(),
      buttons: [
        [btn("Inspect", "see:" + agent.id), openBtn({ agent: agent.id })],
      ],
    });
    await send(cfg.chatId, card.html, buttons(card.rows), { type: "agent", agentId: agent.id, label: agent.name });
    return true;
  }

  // ---------- Playbook Live Progress & Completion Cards ----------
  function buildPlaybookCard(run, { isCompletion = false } = {}) {
    const flat = flattenSteps(run);
    const stepsArr = Array.isArray(run.steps) ? run.steps : [];
    const dependents = new Map();
    for (const s of stepsArr) for (const d of s.dependsOn || []) dependents.set(d, (dependents.get(d) || 0) + 1);
    const stepLines = flat.map(({ step: s, num }) => {
      const dur = stepDurSec(s);
      const who = s.agentName ? " (" + esc(s.agentName) + ")" : "";
      const tags = [];
      if (s.isDynamic) tags.push("fan-out");
      else if (!s.fanout && ((dependents.get(s.id || s.stepId) || 0) > 1 || (s.dependsOn || []).length > 1)) tags.push("parallel");
      if (s.fanout) tags.push("planner");
      return (s.isDynamic ? "   ↳ " : "") + stepIcon(s.status) + " " + esc(num) + " " + esc(s.label || "Step") + who
        + (dur != null ? " · " + fmtDurSec(dur) : "") + (tags.length ? " · <i>" + tags.join(", ") + "</i>" : "");
    });
    const liveNow = stepsArr.filter((s) => s.status === "running" || s.status === "starting");
    if (liveNow.length > 1) stepLines.push("⚡ " + liveNow.length + " steps running in parallel");
    const costLine = "💰 <b>" + fmtUsd(run.costUsd) + "</b>"
      + (run.budgetCapUsd ? " / " + fmtUsd(run.budgetCapUsd) : "")
      + " · " + fmtTokens(run.tokens) + " tok";

    const lines = [...stepLines, costLine];
    const statusLabel = String(run.status || "running").replace(/_/g, " ").toUpperCase();
    const isTerminal = !["running", "waiting_approval", "waiting_gate"].includes(run.status);
    const waitingSteps = stepsArr.filter((s) => s.status === "waiting_gate" || s.status === "waiting_approval");

    let quote = "";
    if (isCompletion || isTerminal) {
      if (run.status === "done") {
        const lastWithOut = [...flat].reverse().find(({ step }) => step?.output && String(step.output).trim());
        const out = String(lastWithOut?.step?.output || "").trim();
        if (out) quote = out.length > 300 ? "…" + out.slice(-300) : out;
      } else if (run.error) {
        quote = String(run.error).slice(-300);
      }
    }

    const prUrl = (isCompletion || isTerminal) ? detectPrUrl(run) : null;
    const btnRows = [];
    if (!isTerminal && (waitingSteps.length || run.status === "waiting_approval" || run.status === "waiting_gate")) {
      if (waitingSteps.length > 1) {
        waitingSteps.slice(0, 4).forEach((s) => {
          const key = run.id + ":" + (s.id || s.stepId);
          btnRows.push([btn("Approve " + short(s.label, 12), "pb:approve:" + key), btn("Reject " + short(s.label, 12), "pb:reject:" + key)]);
        });
      } else {
        const only = waitingSteps[0];
        const key = only ? run.id + ":" + (only.id || only.stepId) : run.id;
        btnRows.push([btn("Approve", "pb:approve:" + key), btn("Reject", "pb:reject:" + key)]);
      }
      btnRows.push([btn("Stop", "pb:stop:" + run.id), btn(ICONS.refresh + " Refresh", "pb:refresh:" + run.id), openBtn({ view: "playbooks", run: run.id })]);
    } else if (!isTerminal) {
      btnRows.push([btn("Stop", "pb:stop:" + run.id), btn(ICONS.refresh + " Refresh", "pb:refresh:" + run.id), openBtn({ view: "playbooks", run: run.id })]);
    } else {
      const linkRow = [];
      if (prUrl) linkRow.push(urlBtn("View PR", prUrl));
      linkRow.push(openBtn({ view: "playbooks", run: run.id }));
      btnRows.push(linkRow);
      btnRows.push([btn("Run again", "pb:rerun:" + run.id), btn("Inspect", "pb:see:" + run.id)]);
    }

    const titlePrefix = run.status === "budget_stopped"
      ? "PLAYBOOK BUDGET STOP"
      : isCompletion
        ? "PLAYBOOK " + statusLabel
        : "PLAYBOOK · " + statusLabel;

    return renderCard({
      icon: statusIcon(run.status),
      title: titlePrefix + " · " + run.playbookName,
      id: run.id?.slice(-6),
      subtitle: short(run.task, 240),
      progressPct: run.progressPct != null ? run.progressPct : 0,
      elapsedMs: (run.elapsedSec || 0) * 1000,
      etaMs: !isTerminal && run.etaSec > 0 ? run.etaSec * 1000 : null,
      lines,
      quote,
      footer: (isTerminal ? "Finished " : "Updated ") + kyivTime(),
      buttons: btnRows,
    });
  }

  function playbookCtx(run) {
    const s = run?.steps?.[run.currentStepIndex] || null;
    return {
      type: "playbook",
      runId: run.id,
      agentId: s?.agentId || null,
      issueId: s?.issueId || null,
      label: run.playbookName || run.id,
    };
  }

  function getProgressEntry(runId) {
    let e = liveProgress.get(runId);
    if (!e) {
      e = { lastEditAt: 0, lastPct: -1, lastStatus: "", lastStepKey: "", timer: null, latestRun: null, creating: false };
      liveProgress.set(runId, e);
    }
    return e;
  }

  async function flushLiveProgress(run) {
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId || !run?.tgMessageId) return;
    const entry = getProgressEntry(run.id);
    entry.lastEditAt = Date.now();
    entry.lastPct = Math.round(run.progressPct || 0);
    entry.lastStatus = run.status || "";
    entry.lastStepKey = flattenSteps(run).map((x) => x.step?.status || "").join(",");
    entry.latestRun = null;
    const card = buildPlaybookCard(run, { isCompletion: false });
    await editMessage(cfg.chatId, run.tgMessageId, card.html, card.rows);
    recordContext(run.tgMessageId, playbookCtx(run));
  }

  async function onPlaybookStart(run) {
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId || !cfg.alerts.progress || isMuted(cfg)) return null;
    if (!run || run.tgMessageId) return null;
    const entry = getProgressEntry(run.id);
    if (entry.creating) return null;
    entry.creating = true;
    try {
      const card = buildPlaybookCard(run, { isCompletion: false });
      const data = await send(cfg.chatId, card.html, { ...(buttons(card.rows) || {}), disable_notification: true }, playbookCtx(run));
      const msgId = data?.result?.message_id || null;
      if (msgId) {
        playbooks?.setTelegramMessage?.(run.id, msgId);
        entry.lastEditAt = Date.now();
        entry.lastPct = Math.round(run.progressPct || 0);
        entry.lastStatus = run.status || "";
        entry.lastStepKey = flattenSteps(run).map((x) => x.step?.status || "").join(",");
      }
      return msgId;
    } catch (e) {
      stats.lastError = safeTelegramError(e);
      return null;
    } finally {
      entry.creating = false;
    }
  }

  async function onPlaybookUpdate(run, { force = false } = {}) {
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId || !run?.tgMessageId) return;
    const entry = getProgressEntry(run.id);
    const pct = Math.round(run.progressPct || 0);
    const stepKey = flattenSteps(run).map((x) => x.step?.status || "").join(",");
    const transitioned = force || run.status !== entry.lastStatus || stepKey !== entry.lastStepKey;
    const pctChanged = Math.abs(pct - entry.lastPct) >= 5;
    if (!transitioned && !pctChanged) return;

    const elapsed = Date.now() - entry.lastEditAt;
    if (elapsed >= LIVE_THROTTLE_MS) {
      if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
      await flushLiveProgress(run);
    } else {
      entry.latestRun = run;
      if (!entry.timer) {
        entry.timer = setTimeout(() => {
          entry.timer = null;
          const latest = entry.latestRun;
          if (latest) flushLiveProgress(latest).catch(() => {});
        }, LIVE_THROTTLE_MS - elapsed);
        entry.timer.unref?.();
      }
    }
  }

  async function onPlaybookGate(run, s, idx) {
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId) return;
    if (run.tgMessageId) {
      const entry = getProgressEntry(run.id);
      if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
      await flushLiveProgress(run).catch(() => {});
    }
    if (!cfg.alerts.gates || isMuted(cfg)) return;
    const gateKeyVal = s && (s.id || s.stepId) ? run.id + ":" + (s.id || s.stepId) : run.id;
    const card = renderCard({
      icon: ICONS.gate,
      title: "Playbook Gate · " + run.playbookName,
      id: run.id?.slice(-6),
      subtitle: short(run.task, 240),
      elapsedMs: (run.elapsedSec || 0) * 1000,
      lines: [
        ICONS.waiting + " Step " + (idx + 1) + "/" + (run.steps?.length || 0) + " · <b>" + esc(s?.label || "Step") + "</b> waiting for approval"
          + (s?.gateReason === "push" ? " (before push)" : ""),
        ICONS.spend + " <b>" + fmtUsd(run.costUsd) + "</b>" + (run.budgetCapUsd ? " / " + fmtUsd(run.budgetCapUsd) : "") + " · " + fmtTokens(run.tokens) + " tok",
      ],
      quote: s?.gateContext?.reportLinks?.[0]?.summary ? "Report: " + s.gateContext.reportLinks[0].summary : "",
      footer: "Updated " + kyivTime(),
      buttons: [
        [btn(ICONS.approve + " Approve", "pb:approve:" + gateKeyVal, "success"), btn(ICONS.reject + " Reject", "pb:reject:" + gateKeyVal, "danger")],
        [btn(ICONS.stop + " Stop Run", "pb:stop:" + run.id, "danger"), btn(ICONS.home + " Home", "cp:menu")],
        [
          openBtn({ view: "playbooks", run: run.id }),
          ...(s?.gateContext?.reportLinks?.[0]?.missionId ? [openBtn({ view: "missions", mission: s.gateContext.reportLinks[0].missionId, tab: "artifacts" }, ICONS.report + " Open Report")] : []),
        ],
      ],
    });
    try {
      await send(cfg.chatId, card.html, buttons(card.rows), playbookCtx(run));
    } catch (e) {
      stats.lastError = safeTelegramError(e);
    }
  }

  async function onPlaybookFinish(run) {
    const cfg = effective();
    const entry = liveProgress.get(run.id);
    if (entry?.timer) { clearTimeout(entry.timer); entry.timer = null; }
    if (!cfg.enabled || !cfg.token || !cfg.chatId) {
      liveProgress.delete(run.id);
      return;
    }
    if (run.tgMessageId) {
      await flushLiveProgress(run).catch(() => {});
    }
    liveProgress.delete(run.id);

    const isBudgetStop = run.status === "budget_stopped";
    const allowed = isBudgetStop
      ? (cfg.alerts.budget || cfg.alerts.completions)
      : (cfg.alerts.completions && !isMuted(cfg));
    if (!allowed) return;

    const card = buildPlaybookCard(run, { isCompletion: true });
    try {
      await send(cfg.chatId, card.html, buttons(card.rows), playbookCtx(run));
    } catch (e) {
      stats.lastError = safeTelegramError(e);
    }
  }


  // ---------- Supervisor Mission Cards & Notifications ----------
  function missionCtx(m) {
    return m ? { type: "mission", missionId: m.id, label: m.title || m.id } : null;
  }

  function missionPrUrl(m) {
    if (isReportOnlyAudit(m)) return null;
    if (m?.prUrl) return m.prUrl;
    for (const w of Array.isArray(m?.workers) ? m.workers : []) {
      if (w?.prUrl) return w.prUrl;
    }
    return null;
  }

  function buildMissionCard(m, { isEscalation = false, isCompletion = false, watchdogEvent = null } = {}) {
    const workers = Array.isArray(m.workers) ? m.workers : [];
    const activeW = workers.filter((w) => ["running", "pending", "starting", "stuck"].includes(w.status)).length;
    const doneW = workers.filter((w) => w.status === "succeeded").length;
    const workerLines = workers.slice(0, 6).map((w) => {
      const iter = (w.iteration || 1) > 1 ? " · iter #" + w.iteration : "";
      const rsp = (w.respawnCount || 0) > 0 ? " · respawn ×" + w.respawnCount : "";
      return stepIcon(w.status) + " <b>" + esc(short(w.title, 36)) + "</b> <i>(" + esc(w.role || "coder") + iter + rsp + ")</i>"
        + (w.elapsedSec ? " · " + fmtDurSec(w.elapsedSec) : "");
    });
    if (workers.length > 6) workerLines.push("… +" + (workers.length - 6) + " more workers");
    const lastDec = (m.decisions || []).slice(-1)[0];
    const tokLine = fmtTokens(m.tokens) + " tok"
      + (Number(m.cachedTokens || 0) > 0 ? " (" + fmtTokens(m.cachedTokens) + " cached)" : "");
    const prUrl = missionPrUrl(m);
    const prNumMatch = prUrl && String(prUrl).match(/\/pull\/(\d+)/);
    const lines = [
      "🧠 Supervisor: <b>" + esc(m.supervisorAgentName || "Supervisor") + "</b> · Cycle <b>" + (m.cycle || 0) + "/" + (m.maxCycles || 8) + "</b>",
      "⚙️ Workers: " + doneW + "/" + workers.length + " done" + (activeW ? " · " + activeW + " active" : ""),
      ...workerLines,
      "💰 <b>" + fmtUsd(m.costUsd) + "</b>" + (m.budgetCapUsd ? " / " + fmtUsd(m.budgetCapUsd) : "") + " · " + tokLine,
    ];
    if (prUrl) {
      lines.push("🔀 PR: <a href=\"" + esc(prUrl) + "\">" + esc(prNumMatch ? "#" + prNumMatch[1] : prUrl) + "</a>");
    }
    if (m.status === "waiting_human") {
      const ciLine = ciGateTelegramLine(getCiGate()?.peek?.(m.id));
      if (ciLine) lines.push(ciLine);
    }
    if ((m.fileLockConflicts || []).length) {
      lines.push("⚠️ File lock conflicts: <b>" + m.fileLockConflicts.length + "</b>");
    }
    if (lastDec?.summary && !isEscalation && !watchdogEvent) {
      lines.push("📝 " + esc(short(lastDec.summary, 160)));
    }
    const isTerminal = !["running", "waiting_human"].includes(m.status);
    const isResumable = ["stopped", "budget_stopped", "failed", "cancelled"].includes(m.status);
    let icon = "🧠";
    let title = "MISSION · " + short(m.title || "Mission", 36);
    let quote = "";
    if (watchdogEvent) {
      icon = watchdogEvent.kind === "respawn" ? "♻️" : "⏱️";
      title = (watchdogEvent.kind === "respawn" ? "WATCHDOG RESPAWN · " : "WATCHDOG STUCK · ") + short(m.title || "Mission", 28);
      quote = (watchdogEvent.worker?.title || "Worker") + ": " + (watchdogEvent.reason || "No heartbeat");
    } else if (isEscalation || m.status === "waiting_human") {
      icon = "🟡";
      title = "MISSION " + (m.escalation?.kind === "pr_ready" ? "PR READY" : m.escalation?.kind === "no_progress" ? "NO PROGRESS" : "ESCALATION") + " · " + short(m.title || "Mission", 28);
      quote = m.escalation?.question || m.escalation?.reason || "Waiting for human approval";
    } else if (isCompletion || isTerminal) {
      icon = m.status === "done" ? "✅" : m.status === "budget_stopped" ? "⛔" : m.status === "stopped" ? "⏹" : "🔴";
      title = "MISSION " + String(m.status || "done").replace(/_/g, " ").toUpperCase() + " · " + short(m.title || "Mission", 28);
      quote = m.status === "done" ? (m.summary || "") : (m.error || m.summary || "");
    }

    const btnRows = [];
    if (m.status === "waiting_human") {
      btnRows.push([btn(ICONS.approve + " Approve", "ms:approve:" + m.id, "success"), btn(ICONS.reject + " Reject", "ms:reject:" + m.id, "danger")]);
      btnRows.push([btn(ICONS.nudge + " Nudge", "cp:nudge:" + m.id, "primary"), btn(ICONS.stop + " Stop", "ms:stop:" + m.id, "danger")]);
    } else if (m.status === "running") {
      btnRows.push([btn(ICONS.nudge + " Nudge", "cp:nudge:" + m.id, "primary"), btn(ICONS.stop + " Stop", "ms:stop:" + m.id, "danger")]);
      btnRows.push([btn(ICONS.refresh + " Refresh", "ms:refresh:" + m.id), btn(ICONS.home + " Home", "cp:menu")]);
    } else if (isResumable) {
      btnRows.push([btn(ICONS.resume + " Resume", "ms:resume:" + m.id, "success"), btn(ICONS.refresh + " Refresh", "ms:refresh:" + m.id)]);
    } else {
      btnRows.push([btn(ICONS.missions + " Missions", "cp:missions"), btn(ICONS.home + " Home", "cp:menu")]);
    }
    const navBtns = [];
    if (prUrl) navBtns.push(urlBtn(ICONS.pr + " Open PR" + (prNumMatch ? " #" + prNumMatch[1] : ""), prUrl));
    const auditReport = !watchdogEvent && !isEscalation && m.status === "done" && isReportOnlyAudit(m) && m.result;
    const openMissionBtn = auditReport
      ? openBtn({ view: "missions", mission: m.id }, ICONS.report + " Full report")
      : openBtn({ view: "missions", mission: m.id });
    if (openMissionBtn) navBtns.push(openMissionBtn);
    if (navBtns.length) btnRows.push(navBtns);

    const card = {
      icon,
      title,
      id: m.id?.slice(-6),
      subtitle: short(m.goal, 220),
      elapsedMs: (m.elapsedSec || 0) * 1000,
      lines,
      quote: quote ? short(quote, 300) : undefined,
      footer: kyivTime() + (m.status === "running" || m.status === "waiting_human" ? " · Reply to nudge Supervisor" : ""),
      buttons: btnRows,
    };
    if (!auditReport) return renderCard(card);
    const url = deepLink({ view: "missions", mission: m.id });
    const link = '<a href="' + esc(url).replace(/"/g, "&quot;") + '">Full report</a>';
    for (let max = 1200; ; max = Math.floor(max / 2)) {
      const rendered = renderCard({ ...card, quote: auditExcerpt(m.result, max).text, quoteMax: 1200 });
      const html = rendered.html + "\n" + link;
      if (html.length <= 3800 || max <= 100) return { ...rendered, html, text: html };
    }
  }

  async function onMissionWatchdog(m, event) {
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId) return false;
    if (!cfg.alerts.stuck && !cfg.alerts.failures) return false;
    if (isMuted(cfg)) return false;
    const card = buildMissionCard(m, { watchdogEvent: event });
    try {
      await send(cfg.chatId, card.html, buttons(card.rows), missionCtx(m));
      return true;
    } catch (e) {
      stats.lastError = safeTelegramError(e);
      return false;
    }
  }

  async function onMissionEscalation(m) {
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId) return false;
    if (!cfg.alerts.gates || isMuted(cfg)) return false;
    try { await getCiGate()?.evaluate?.(m.id); } catch { /* CI status is optional */ }
    const card = buildMissionCard(m, { isEscalation: true });
    try {
      await send(cfg.chatId, card.html, buttons(card.rows), missionCtx(m));
      return true;
    } catch (e) {
      stats.lastError = safeTelegramError(e);
      return false;
    }
  }

  async function onMissionFinish(m) {
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId) return false;
    const isBudgetStop = m.status === "budget_stopped";
    const allowed = isBudgetStop
      ? (cfg.alerts.budget || cfg.alerts.completions)
      : (cfg.alerts.completions && !isMuted(cfg));
    if (!allowed) return false;
    const card = buildMissionCard(m, { isCompletion: true });
    try {
      await send(cfg.chatId, card.html, buttons(card.rows), missionCtx(m));
      return true;
    } catch (e) {
      stats.lastError = safeTelegramError(e);
      return false;
    }
  }

  function missionsPanel() {
    if (!missions) return { text: "<b>Missions</b>\nSupervisor missions are not available.", rows: [navRow()] };
    const all = missions.list();
    if (!all.length) {
      return {
        text: "<b>Supervisor Missions</b>\nNo missions yet. Start one in the Swarm dashboard under Playbooks → Supervisor Missions.",
        rows: [[openBtn({ view: "missions" })], navRow()],
      };
    }
    const active = all.filter((m) => m.status === "running" || m.status === "waiting_human");
    const recent = all.filter((m) => m.status !== "running" && m.status !== "waiting_human").slice(0, 5);
    const shown = [...active.slice(0, 5), ...recent].slice(0, 6);
    const lines = ["<b>Supervisor Missions</b> · " + active.length + " active"];
    const rows = [];
    for (const m of shown) {
      const icon = m.status === "waiting_human" ? "🟡" : m.status === "running" ? "🧠" : m.status === "done" ? "✅" : m.status === "budget_stopped" ? "⛔" : "🔴";
      lines.push(
        icon + " <b>" + esc(short(m.title, 42)) + "</b> · " + esc(String(m.status).replace(/_/g, " "))
        + " · C" + (m.cycle || 0) + "/" + (m.maxCycles || 8) + " · " + fmtUsd(m.costUsd)
      );
      if (m.status === "waiting_human") {
        rows.push([
          btn("Approve " + short(m.title, 12), "ms:approve:" + m.id),
          btn("Reject", "ms:reject:" + m.id),
          openBtn({ view: "missions", mission: m.id }),
        ]);
      } else if (m.status === "running") {
        rows.push([
          btn("Stop " + short(m.title, 14), "ms:stop:" + m.id),
          openBtn({ view: "missions", mission: m.id }),
        ]);
      } else if (["stopped", "budget_stopped", "failed", "cancelled"].includes(m.status)) {
        rows.push([
          btn("▶ Resume " + short(m.title, 12), "ms:resume:" + m.id),
          openBtn({ view: "missions", mission: m.id }),
        ]);
      }
    }
    rows.push([openBtn({ view: "missions" })], navRow());
    return { text: lines.join("\n"), rows };
  }

  // ---------- State Watcher (Alerts + Agent Run Completions) ----------
  async function onState(state) {
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId || !state) return;
    const sent = loadSent();
    const items = collect(state);
    const runs = state.runs || [];

    if (!primed) {
      primed = true;
      for (const r of runs) {
        if (ACTIVE_RUN_STATUSES.has(r.status)) activeRunIds.add(r.id);
        else if (DONE_RUN_STATUSES.has(r.status)) sent.keys["done:" + r.id] = Date.now();
      }
      if (!Object.keys(sent.keys).length) {
        for (const item of items) sent.keys[item.key] = Date.now();
      }
      writeJson(SENT_FILE, sent);
      return;
    }

    // Detect active -> succeeded agent run transitions
    if (cfg.alerts.completions && !isMuted(cfg)) {
      const minMs = cfg.minCompletionMinutes * 60000;
      const minCost = cfg.minCompletionCost;
      for (const r of runs) {
        if (ACTIVE_RUN_STATUSES.has(r.status)) {
          activeRunIds.add(r.id);
          continue;
        }
        if (!DONE_RUN_STATUSES.has(r.status)) {
          activeRunIds.delete(r.id);
          continue;
        }
        const wasActive = activeRunIds.delete(r.id);
        const key = "done:" + r.id;
        if (sent.keys[key]) continue;
        const finishedMs = r.finishedAt ? new Date(r.finishedAt).getTime() : 0;
        const recent = finishedMs && (Date.now() - finishedMs) < 5 * 60 * 1000;
        if (!wasActive && !recent) {
          remember(sent, key);
          continue;
        }
        const durMs = runElapsedMs(r) || 0;
        const costUsd = Number(r.costCents || 0) / 100;
        if (durMs < minMs && costUsd < minCost) {
          remember(sent, key);
          continue;
        }
        const aName = agentName(state, r.agentId);
        const tok = (r.inputTokens || 0) + (r.outputTokens || 0);
        const link = r.issueId ? { issue: r.issueId } : r.agentId ? { agent: r.agentId } : {};
        const card = renderCard({
          icon: "🟢",
          title: "RUN COMPLETED · " + aName,
          id: r.issueIdentifier || r.id?.slice(0, 8),
          subtitle: r.issueTitle || "",
          elapsedMs: durMs,
          lines: [
            "💰 <b>" + fmtUsd(costUsd) + "</b>" + (tok ? " · " + fmtTokens(tok) + " tok" : ""),
          ],
          footer: kyivTime(),
          buttons: [
            [btn("Inspect", r.agentId ? "see:" + r.agentId : "see:" + r.id), openBtn(link)],
          ],
        });
        items.push({
          key,
          html: card.html,
          rows: card.rows,
          ctx: r.issueId
            ? { type: "issue", issueId: r.issueId, agentId: r.agentId || null, label: r.issueIdentifier || aName }
            : r.agentId
              ? { type: "agent", agentId: r.agentId, label: aName }
              : null,
        });
      }
    } else {
      for (const r of runs) {
        if (ACTIVE_RUN_STATUSES.has(r.status)) activeRunIds.add(r.id);
        else activeRunIds.delete(r.id);
      }
    }

    for (const item of items) {
      if (sent.keys[item.key]) continue;
      if (!item.critical && isMuted(cfg)) continue;
      try {
        await send(cfg.chatId, item.html, buttons(item.rows), item.ctx || null);
        remember(sent, item.key);
      } catch (e) {
        stats.lastError = safeTelegramError(e);
        break;
      }
    }
  }

  // ---------- Evening Digest (21:00 Europe/Kyiv) ----------
  function buildEveningDigest(state) {
    const today = kyivDateKey(new Date());
    const runs = (state?.runs || []).filter((r) => kyivDateKey(r.finishedAt || r.startedAt || r.createdAt) === today);
    const doneRuns = runs.filter((r) => DONE_RUN_STATUSES.has(r.status)).length;
    const failRuns = runs.filter((r) => ["failed", "timed_out", "error"].includes(r.status)).length;

    let pbDone = 0;
    let pbFail = 0;
    if (playbooks) {
      try {
        const pbRuns = (playbooks.listRuns(100).runs || []).filter((r) => kyivDateKey(r.finishedAt || r.startedAt) === today);
        pbDone = pbRuns.filter((r) => r.status === "done").length;
        pbFail = pbRuns.filter((r) => ["failed", "timed_out", "budget_stopped", "rejected"].includes(r.status)).length;
      } catch {}
    }

    const spendCents = state?.analytics?.todayCostCents || 0;
    const dailyCap = state?.analytics?.dailyBudgetUsd;
    const pct = dailyCap > 0 ? Math.round(((spendCents / 100) / dailyCap) * 100) : null;
    const approvals = (state?.attention?.approvals || []).length;
    const gates = (state?.attention?.playbookGates || []).length;

    const topAgents = [...(state?.agents || [])]
      .filter((a) => (a.budget?.spentTodayCents || 0) > 0)
      .sort((a, b) => (b.budget?.spentTodayCents || 0) - (a.budget?.spentTodayCents || 0))
      .slice(0, 3);

    const lines = [
      "Runs today: <b>" + doneRuns + "</b> done" + (failRuns ? " · <b>" + failRuns + "</b> failed" : ""),
      "Playbooks today: <b>" + pbDone + "</b> done" + (pbFail ? " · <b>" + pbFail + "</b> failed" : ""),
      "Spend: <b>" + fmtUsd(spendCents / 100) + "</b>" + (dailyCap > 0 ? " / " + fmtUsd(dailyCap) + " (" + pct + "%)" : ""),
      "Open queue: " + approvals + " approvals · " + gates + " playbook gates",
    ];
    if (topAgents.length) {
      lines.push("Top spend: " + topAgents.map((a) => esc(a.name) + " " + fmtUsd((a.budget?.spentTodayCents || 0) / 100)).join(" · "));
    }

    return renderCard({
      icon: "🌙",
      title: "EVENING DIGEST",
      id: today,
      progressPct: pct,
      lines,
      footer: "Daily summary · " + kyivTime(),
      buttons: [
        [openBtn({ view: "analytics" }, "Open Analytics"), openBtn({}, "Open in Swarm")],
      ],
    });
  }

  async function checkEveningDigest() {
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId || !cfg.alerts.eveningDigest || isMuted(cfg)) return;
    const { dateKey, hour, minute } = kyivClock(new Date());
    if (hour !== 21 || minute > 4) return;
    const sent = loadSent();
    const key = "digest:" + dateKey;
    if (sent.keys[key]) return;
    try {
      const card = buildEveningDigest(getState() || {});
      await send(cfg.chatId, card.html, buttons(card.rows));
      remember(sent, key);
    } catch (e) {
      stats.lastError = safeTelegramError(e);
    }
  }

  // ---------- Panels & Commands ----------
  function parseCommand(text) {
    const match = String(text || "").trim().match(/^\/([a-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]+))?$/i);
    if (!match) return null;
    return { cmd: match[1].toLowerCase(), arg: (match[2] || "").trim() };
  }

  function navRow() {
    return footerRow({ home: true });
  }

  function pagerRow(kind, page, pages) {
    return uiPagerRow("nav:" + kind, page, pages);
  }

  function gatesOf(state) {
    return state?.attention?.playbookGates || [];
  }

  function gateLine(g, i) {
    return (i + 1) + ". <b>" + esc(g.playbookName) + "</b> · step " + (g.stepIndex + 1) + "/" + g.stepCount + " " + esc(g.stepLabel)
      + (g.reason === "push" ? " (approve before push)" : "")
      + "\n   " + esc(short(g.task, 120)) + (g.since ? " · waiting since " + esc(kyivTime(g.since)) : "");
  }

  function gateKey(g) {
    if (g.runId && (g.stepId || g.nodeId)) return g.runId + ":" + (g.stepId || g.nodeId);
    return g.id;
  }

  function gateButtons(g, label) {
    const key = gateKey(g);
    return [btn("Approve " + label, "pb:approve:" + key), btn("Reject " + label, "pb:reject:" + key)];
  }

  function openRow() {
    return [openBtn({}, "Open in Swarm")];
  }

  function summaryText(state) {
    const cfg = effective();
    const k = state?.kpis || {};
    const stuck = state?.attention?.stuckRuns?.length || 0;
    const failed = state?.attention?.failedRuns?.length || 0;
    const gates = state?.attention?.playbookGates?.length || 0;
    const lines = [
      "<b>" + esc(state?.company?.name || "Swarm") + "</b> · " + esc(state?.mode || "unknown") + (isMuted(cfg) ? " · 🔕 muted until " + kyivTime(cfg.mutedUntil) : ""),
      "Agents " + (k.agents ?? 0) + " · running " + (k.running ?? 0) + " · stuck " + stuck + (failed ? " · failed " + failed : ""),
      "Open issues " + (k.issuesOpen ?? 0) + " · approvals " + (k.pendingApprovals ?? 0) + (gates ? " · playbook gates " + gates : ""),
    ];
    if (state?.analytics) lines.push("Spend today $" + ((state.analytics.todayCostCents || 0) / 100).toFixed(2));
    lines.push("<i>Updated " + kyivTime(state?.generatedAt ? new Date(state.generatedAt) : new Date()) + "</i>");
    return lines.join("\n");
  }

  function statusPanel(state) {
    const gates = gatesOf(state);
    let text = summaryText(state);
    if (gates.length) {
      text += "\n\n<b>Playbook gates waiting</b>\n" + gates.slice(0, 5).map((g) => esc(g.playbookName) + " · step " + (g.stepIndex + 1) + "/" + g.stepCount + " " + esc(g.stepLabel)).join("\n");
      if (gates.length > 5) text += "\n… and " + (gates.length - 5) + " more (/approvals)";
    }
    const rows = [];
    gates.slice(0, 3).forEach((g) => rows.push(gateButtons(g, short(g.playbookName, 14))));
    rows.push(navRow(), openRow());
    return { text, rows };
  }

  function agentsPanel(state, pageArg) {
    const agents = state.agents || [];
    if (!agents.length) return { text: ICONS.agents + " <b>Agents</b>\nNo agents.", rows: [footerRow({ refresh: "nav:agents", home: true })] };
    const { page, pages, start } = pageOf(pageArg, agents.length);
    const lines = [ICONS.agents + " <b>Agents</b> · " + agents.length + (pages > 1 ? " · page " + page + "/" + pages : "")];
    const rows = [];
    agents.slice(start, start + PAGE_SIZE).forEach((a, j) => {
      const i = start + j;
      const dot = statusDot(a.stuck ? "stuck" : a.failed ? "failed" : a.status);
      const mark = a.stuck ? " · STUCK" : a.failed ? " · FAILED" : a.status === "error" ? " · ERROR" : "";
      const issue = a.currentIssue?.identifier ? " · " + esc(a.currentIssue.identifier) : "";
      lines.push(dot + " <b>" + esc(a.name) + "</b> · " + esc(a.status || "idle") + mark + issue);
      const label = short(a.name, 12);
      rows.push([btn(ICONS.wake + " Wake " + label, "ag:wake:" + a.id), btn(ICONS.stop + " Stop", "ag:stop:" + a.id, "danger"), btn(ICONS.retry + " Retry", "ag:retry:" + a.id)]);
    });
    const pager = pagerRow("agents", page, pages);
    if (pager) rows.push(pager);
    rows.push(footerRow({ refresh: "nav:agents:" + page, home: true }));
    return { text: lines.join("\n"), rows };
  }

  function approvalsPanel(state, pageArg) {
    const approvals = state.attention?.approvals || state.approvals || [];
    const gates = gatesOf(state);
    const total = approvals.length + gates.length;
    if (!total) return { text: "<b>Approvals</b>\nNo pending approvals or playbook gates.", rows: [navRow()] };
    const items = [
      ...approvals.map((ap) => ({ kind: "approval", ap })),
      ...gates.map((g) => ({ kind: "gate", g })),
    ];
    const { page, pages, start } = pageOf(pageArg, total);
    const lines = ["<b>Approvals</b> · " + total + " pending" + (gates.length ? " (" + approvals.length + " approvals, " + gates.length + " playbook gates)" : "") + (pages > 1 ? " · page " + page + "/" + pages : "")];
    const rows = [];
    items.slice(start, start + PAGE_SIZE).forEach((item, j) => {
      const i = start + j;
      if (item.kind === "approval") {
        const ap = item.ap;
        const summary = ap.payload?.summary || ap.payload?.title || ap.type || "approval";
        lines.push((i + 1) + ". " + esc(agentName(state, ap.agentId)) + " · " + esc(short(summary, 120)));
        rows.push([btn("Approve " + (i + 1), "appr:approve:" + ap.id), btn("Reject " + (i + 1), "appr:reject:" + ap.id)]);
      } else {
        lines.push((i + 1) + ". PLAYBOOK GATE · " + gateLine(item.g, i).replace(/^\d+\. /, ""));
        rows.push(gateButtons(item.g, String(i + 1)));
      }
    });
    const pager = pagerRow("approvals", page, pages);
    if (pager) rows.push(pager);
    rows.push(navRow());
    return { text: lines.join("\n"), rows };
  }

  function playbooksPanel(state, pageArg) {
    if (!playbooks) return { text: ICONS.playbooks + " <b>Playbooks</b>\nPlaybooks are not available.", rows: [footerRow({ home: true })] };
    let runs = [];
    try { runs = playbooks.listRuns(60).runs || []; } catch { runs = []; }
    const active = runs.filter((r) => r.status === "running" || r.status === "waiting_approval" || r.status === "waiting_gate");
    const recent = runs.filter((r) => r.status !== "running" && r.status !== "waiting_approval" && r.status !== "waiting_gate");
    const ordered = [...active, ...recent];
    if (!ordered.length) return { text: ICONS.playbooks + " <b>Playbooks</b>\nNo playbook runs yet. Use <code>/pipeline &lt;playbook&gt; &lt;task&gt;</code> to start one.", rows: [[openBtn({ view: "playbooks" }, ICONS.open + " Open Playbooks")], footerRow({ refresh: "nav:playbooks", home: true })] };
    const { page, pages, start } = pageOf(pageArg, ordered.length);
    const lines = [ICONS.playbooks + " <b>Playbooks</b> · " + active.length + " active · " + ordered.length + " total" + (pages > 1 ? " · page " + page + "/" + pages : "")];
    const rows = [];
    ordered.slice(start, start + PAGE_SIZE).forEach((r, j) => {
      const i = start + j;
      const idx = r.currentStepIndex || 0;
      const step = r.steps?.[idx];
      const status = String(r.status || "").replace(/_/g, " ").toUpperCase();
      const when = r.finishedAt ? "finished " + kyivDateTime(r.finishedAt) : "started " + kyivDateTime(r.startedAt);
      lines.push("");
      lines.push((i + 1) + ". " + statusIcon(r.status) + " <b>" + esc(r.playbookName) + "</b> · " + esc(status));
      lines.push("   " + esc(short(r.task, 100)));
      const waiting = (r.steps || []).filter((s) => s.status === "waiting_gate" || s.status === "waiting_approval");
      const live = (r.steps || []).filter((s) => s.status === "running" || s.status === "starting");
      lines.push("   <code>" + progressBar(r.progressPct || 0, 8) + "</code> · Step " + (idx + 1) + "/" + (r.steps?.length || 0) + (step ? " " + esc(step.label) + (step.agentName ? " (" + esc(step.agentName) + ")" : "") : ""));
      if (live.length > 1) lines.push("   Parallel: " + esc(live.map((s) => s.label).join(", ")));
      if (waiting.length > 1) lines.push("   Gates: " + esc(waiting.map((s) => s.label).join(", ")));
      lines.push("   " + fmtUsd(r.costUsd) + (r.budgetCapUsd ? " / " + fmtUsd(r.budgetCapUsd) : "") + " · " + esc(when));
      waiting.slice(0, 3).forEach((s) => {
        const key = r.id + ":" + (s.id || s.stepId);
        rows.push([btn("Approve " + short(s.label, 10), "pb:approve:" + key), btn("Reject " + short(s.label, 10), "pb:reject:" + key)]);
      });
      if (r.status === "running" || r.status === "waiting_approval" || r.status === "waiting_gate") {
        rows.push([btn("Stop " + (i + 1) + " " + short(r.playbookName, 12), "pb:stop:" + r.id), openBtn({ view: "playbooks", run: r.id }, "Open")]);
      }
    });
    const pager = pagerRow("playbooks", page, pages);
    if (pager) rows.push(pager);
    rows.push(navRow());
    return { text: lines.join("\n"), rows };
  }

  function notifyPanel() {
    const cfg = effective();
    const labels = [
      ["completions", "Completions"],
      ["progress", "Live progress"],
      ["gates", "Playbook gates"],
      ["stuck", "Stuck runs"],
      ["failed", "Failed runs"],
      ["budget", "Budget alerts"],
      ["attention", "Approvals & errors"],
      ["eveningDigest", "Evening digest (21:00)"],
      ["environments", "Environment DOWN/UP"],
      ["missionFailed", "Mission & run failures"],
      ["workerHealth", "Worker crashed / stuck"],
      ["machines", "Machine offline / online"],
      ["triggerFailures", "Trigger failures"],
      ["storage", "Database & disk"],
    ];
    const muteLine = isMuted(cfg)
      ? "🔕 <b>Muted</b> until " + kyivTime(cfg.mutedUntil)
      : "🔔 <b>Active</b> (not muted)";
    const card = renderCard({
      icon: "⚙️",
      title: "NOTIFICATION SETTINGS",
      lines: [
        muteLine,
        "Agent completion threshold: <b>" + cfg.minCompletionMinutes + "m</b> or <b>" + fmtUsd(cfg.minCompletionCost) + "</b>",
      ],
      footer: "Tap a toggle below to update",
      buttons: [
        ...Array.from({ length: Math.ceil(labels.length / 2) }, (_, r) =>
          labels.slice(r * 2, r * 2 + 2).map(([k, lbl]) => btn((cfg.alerts[k] ? "✅ " : "⬜ ") + lbl, "cfg:toggle:" + k))
        ),
        ...(isMuted(cfg)
          ? [[btn(ICONS.unmute + " Unmute", "cfg:mute:off", "success"), btn(ICONS.mute + " Mute 2h", "cfg:mute:2h")]]
          : [[btn(ICONS.mute + " 30m", "cfg:mute:30m"), btn(ICONS.mute + " 1h", "cfg:mute:1h")],
             [btn(ICONS.mute + " 2h", "cfg:mute:2h"), btn(ICONS.mute + " 8h", "cfg:mute:8h")]]),
        footerRow({ refresh: "cp:notify", home: true }),
      ],
    });
    return { text: card.html, rows: card.rows };
  }

  function muteCommand(arg) {
    if (!arg) {
      const cfg = effective();
      const rows = [
        [btn("🔕 30m", "cfg:mute:30m"), btn("🔕 1h", "cfg:mute:1h"), btn("🔕 2h", "cfg:mute:2h"), btn("🔕 8h", "cfg:mute:8h")],
      ];
      if (isMuted(cfg)) rows.push([btn("🔔 Unmute now", "cfg:mute:off")]);
      rows.push(navRow());
      return {
        text: isMuted(cfg)
          ? "🔕 Currently muted until <b>" + kyivTime(cfg.mutedUntil) + "</b>. Pick a duration or unmute:"
          : "🔔 Notifications are active. Pick a quiet mode duration (or <code>/mute 2h</code>):",
        rows,
      };
    }
    const ms = parseMuteDuration(arg);
    if (ms == null) return { text: "Usage: <code>/mute [30m|1h|2h|8h|off]</code>", rows: [] };
    if (ms === 0) {
      updateConfig({ mutedUntil: null });
      return { text: "🔔 Notifications unmuted.", rows: [navRow()] };
    }
    const until = Date.now() + ms;
    updateConfig({ mutedUntil: until });
    return {
      text: "🔕 Muted until <b>" + kyivTime(until) + "</b> (" + fmtDurMs(ms) + ").",
      rows: [[btn("🔔 Unmute", "cfg:mute:off")], navRow()],
    };
  }

  function matchPlaybookAndTask(pbs, arg) {
    const raw = String(arg || "").trim();
    if (!raw) return { pb: null, task: "" };
    const firstSpace = raw.search(/\s/);
    const firstToken = firstSpace < 0 ? raw : raw.slice(0, firstSpace);
    const restAfterFirst = firstSpace < 0 ? "" : raw.slice(firstSpace + 1).trim();

    // 1. Exact id or 1-based index
    const num = Number(firstToken);
    if (Number.isInteger(num) && num >= 1 && num <= pbs.length) {
      return { pb: pbs[num - 1], task: restAfterFirst };
    }
    const byId = pbs.find((p) => p.id === firstToken);
    if (byId) return { pb: byId, task: restAfterFirst };

    // 2. Longest case-insensitive playbook name prefix
    const lower = raw.toLowerCase();
    const sortedByLen = [...pbs].sort((a, b) => (b.name || "").length - (a.name || "").length);
    for (const p of sortedByLen) {
      const pn = String(p.name || "").toLowerCase();
      if (!pn) continue;
      if (lower === pn) return { pb: p, task: "" };
      if (lower.startsWith(pn) && /\s/.test(raw[pn.length])) {
        return { pb: p, task: raw.slice(pn.length).trim() };
      }
    }

    // 3. First token as case-insensitive substring of playbook name
    const ft = firstToken.toLowerCase();
    const sub = pbs.find((p) => String(p.name || "").toLowerCase().includes(ft));
    if (sub) return { pb: sub, task: restAfterFirst };

    return { pb: null, task: raw };
  }

  function playbookPickerPanel(pbs, prefixText = "") {
    if (!pbs.length) return { text: "No playbooks configured.", rows: [navRow()] };
    const lines = [prefixText ? prefixText : "<b>Run a playbook</b>", "Pick a playbook or use <code>/run &lt;playbook&gt; &lt;task&gt;</code>:"];
    const rows = [];
    for (let i = 0; i < pbs.length; i += 2) {
      const pair = pbs.slice(i, i + 2).map((p, j) => btn((i + j + 1) + ". " + short(p.name, 22), "pbrun:pick:" + p.id));
      rows.push(pair);
    }
    rows.push(navRow());
    return { text: lines.join("\n"), rows };
  }

  async function launchPlaybookFromTelegram(chatId, pb, task) {
    const run = playbooks.start(pb.id, { task, skipTelegramStartCard: true });
    const card = buildPlaybookCard(run, { isCompletion: false });
    const data = await send(chatId, card.html, buttons(card.rows), playbookCtx(run));
    const msgId = data?.result?.message_id || null;
    if (msgId) {
      playbooks.setTelegramMessage(run.id, msgId);
      const entry = getProgressEntry(run.id);
      entry.lastEditAt = Date.now();
      entry.lastPct = Math.round(run.progressPct || 0);
      entry.lastStatus = run.status || "";
      entry.lastStepKey = flattenSteps(run).map((x) => x.step?.status || "").join(",");
    }
    return run;
  }

  async function runPlaybookCommand(chatId, arg) {
    if (!playbooks) return { text: "Playbooks are not available.", rows: [navRow()] };
    const pbs = playbooks.list().playbooks || [];
    if (!arg) return playbookPickerPanel(pbs);
    const { pb, task } = matchPlaybookAndTask(pbs, arg);
    if (!pb) return playbookPickerPanel(pbs, "No playbook matched <code>" + esc(short(arg, 40)) + "</code>.");
    if (!task) {
      pendingRun.set(String(chatId), { playbookId: pb.id, playbookName: pb.name, at: Date.now() });
      return {
        text: "<b>Run " + esc(pb.name) + "</b>\nSend the task description as your next message (or tap Cancel).",
        rows: [[btn("Cancel", "pbrun:cancel")]],
      };
    }
    await launchPlaybookFromTelegram(chatId, pb, task);
    return null; // live card already sent
  }

  function helpText() {
    return [
      "<b>Swarm control panel</b>",
      "/menu — Projects · Missions · Nodes · Approvals · Spend",
      "/projects [name] — projects with environment health",
      "/missions [active|waiting|done|all] — missions with filters",
      "/mission [@project] &lt;goal&gt; — launch a new mission",
      "/pipeline &lt;playbook&gt; &lt;task&gt; — launch a playbook pipeline",
      "/triggers — list, toggle &amp; fire triggers",
      "/nodes — worker nodes, CPU/RAM, drain",
      "/spend — spend today and by project",
      "/status — snapshot + quick actions",
      "/playbooks — active and recent playbook runs",
      "/run [playbook] [task] — start a playbook run (or pick interactively)",
      "/agents — agents with Wake / Stop / Retry (e.g. /agents 2)",
      "/approvals — pending approvals and playbook gates",
      "/tasks — stuck, failed, and active work",
      "/task &lt;title&gt; — create a task (newline or ' / ' for description)",
      "/retry &lt;id&gt; — wake the run's agent",
      "/stop &lt;id&gt; — cancel the active run",
      "/mute [30m|1h|2h|8h|off] — quiet mode (/unmute to resume)",
      "/notify — notification toggles &amp; settings",
      "/help — this list",
      "<i>Tip: reply to any bot card with plain text to steer that agent/task.</i>",
    ].join("\n");
  }

  function splitTask(arg) {
    const raw = String(arg || "").trim();
    if (!raw) return { title: "", description: "" };
    const nl = raw.indexOf("\n");
    if (nl > 0) return { title: raw.slice(0, nl).trim(), description: raw.slice(nl + 1).trim() };
    const sep = raw.indexOf(" / ");
    if (sep > 0) return { title: raw.slice(0, sep).trim(), description: raw.slice(sep + 3).trim() };
    return { title: raw, description: "" };
  }

  function defaultAgent(state, issue) {
    const agents = state.agents || [];
    const assigned = issue?.assigneeAgentId || issue?.assignee_agent_id;
    if (assigned && agents.some((a) => a.id === assigned)) return agents.find((a) => a.id === assigned);
    return agents.find((a) => a.status === "idle") || agents.find((a) => a.rawStatus !== "paused") || agents[0] || null;
  }

  async function createTask(arg) {
    const { title, description } = splitTask(arg);
    if (!title) return { text: "Usage: /task &lt;title&gt; (optional description after a new line or " / ")", rows: [] };
    if (title.length > 300) return { text: "Title is too long (max 300 characters).", rows: [] };
    const state = getState() || {};
    const agent = defaultAgent(state, null);
    const result = await exec("new", { title, description, assigneeAgentId: agent?.id || null });
    const issue = result.issue || {};
    const ident = issue.identifier || issue.id || "";
    const assignedId = issue.assigneeAgentId || issue.assignee_agent_id || null;
    const assigned = assignedId ? (state.agents || []).find((a) => a.id === assignedId) || (agent && agent.id === assignedId ? agent : null) : null;
    const row = [];
    if (assigned) row.push(btn("Wake " + short(assigned.name, 16), "ag:wake:" + assigned.id));
    row.push(openBtn(issue.id ? { issue: issue.id } : {}));
    const card = renderCard({
      icon: "🟢",
      title: "CREATED",
      id: ident || undefined,
      subtitle: title,
      lines: [
        description ? esc(short(description, 400)) : null,
        "Agent: <b>" + esc(assigned ? assigned.name : "unassigned") + "</b>",
      ],
      buttons: [row, navRow()],
    });
    return {
      text: card.html,
      rows: card.rows,
      ctx: issue.id ? { type: "issue", issueId: issue.id, agentId: assignedId, label: ident || title } : null,
    };
  }

  // Returns { text, rows, ctx? } or null when already sent or unknown command.
  async function runCommand(cmd, arg, chatId) {
    const state = getState() || {};
    if (cmd === "start" || cmd === "panel" || cmd === "menu") return projectsPanel.mainMenu();
    if (cmd === "status") return statusPanel(state);
    if (["projects", "project", "missions", "mission", "pipeline", "triggers", "nodes", "machines", "spend", "approvals", "help", "cancel"].includes(cmd)) {
      const own = await projectsPanel.handleCommand(cmd, arg, chatId);
      if (own) return own;
    }
    if (cmd === "help") {
      const card = buildHelpCard({ openBtn });
      return { text: card.html, rows: card.rows, link_preview_options: card.link_preview_options };
    }
    if (cmd === "agents") return agentsPanel(state, arg);
    if (cmd === "approvals") return approvalsPanel(state, arg);
    if (cmd === "playbooks" || cmd === "playbook") return playbooksPanel(state, arg);
    if (cmd === "missions" || cmd === "mission") return missionsPanel();
    if (cmd === "run") return runPlaybookCommand(chatId, arg);
    if (cmd === "mute") return muteCommand(arg);
    if (cmd === "unmute") return muteCommand("off");
    if (cmd === "notify" || cmd === "settings") return notifyPanel();
    if (cmd === "cancel") {
      if (pendingRun.delete(String(chatId))) return { text: "Cancelled pending playbook run.", rows: [navRow()] };
      return { text: "Nothing to cancel.", rows: [navRow()] };
    }
    if (cmd === "tasks") {
      const lines = [];
      for (const run of state.attention?.stuckRuns || []) lines.push("🟡 STUCK " + esc(run.issueIdentifier || run.id) + " · " + esc(agentName(state, run.agentId)));
      for (const run of state.attention?.failedRuns || []) lines.push("🔴 FAILED " + esc(run.issueIdentifier || run.id) + " · " + esc(agentName(state, run.agentId)));
      for (const issue of (state.issues || []).filter((i) => ["in_progress", "in_review", "blocked"].includes(i.status)).slice(0, 12)) {
        lines.push(statusIcon(issue.status) + " " + esc(issue.status) + " " + esc(issue.identifier) + " · " + esc(issue.title));
      }
      return { text: lines.length ? lines.slice(0, 30).join("\n") : "No open tasks.", rows: [navRow()] };
    }
    if (cmd === "retry" || cmd === "stop") {
      if (!arg) return { text: "Usage: /" + cmd + " &lt;id&gt;", rows: [] };
      const result = await exec(cmd, arg);
      return { text: "<b>" + cmd + "</b> " + esc(arg) + "\n" + esc(result.summary || "ok"), rows: [navRow()] };
    }
    if (cmd === "task" || cmd === "new") return createTask(arg);
    return null;
  }

  async function describe(kind, id) {
    const state = getState() || {};
    if (kind === "playbook" && playbooks) {
      try {
        const r = playbooks.getRun(id);
        return buildPlaybookCard(r, { isCompletion: false }).html;
      } catch {
        return "Playbook run not found.";
      }
    }
    if (kind === "issue") {
      const issue = (state.issues || []).find((i) => i.id === id);
      if (!issue) return "Issue not in the current snapshot.";
      return "<b>" + esc(issue.identifier || issue.id) + "</b>\n" + esc(issue.title) + "\n" + esc(issue.status);
    }
    const agent = (state.agents || []).find((a) => a.id === id);
    if (agent) {
      const issue = agent.currentIssue ? "\n" + esc(agent.currentIssue.identifier) + " " + esc(agent.currentIssue.title) : "";
      return "<b>" + esc(agent.name) + "</b> · " + esc(agent.status || "") + (agent.stuck ? " · STUCK" : "") + issue;
    }
    const run = (state.runs || []).find((r) => r.id === id);
    if (run) return "<b>" + esc(run.issueIdentifier || run.id) + "</b>\n" + esc(run.status) + (run.error ? "\n" + esc(run.error) : "");
    return "Nothing matched " + esc(id) + ".";
  }

  async function editMessage(chatId, messageId, text, rows, linkPreviewOptions = null) {
    try {
      await call("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: String(text).slice(0, 3900),
        parse_mode: "HTML",
        link_preview_options: linkPreviewOptions || { is_disabled: true },
        reply_markup: { inline_keyboard: rows || [] },
      });
      return true;
    } catch (e) {
      if (/not modified/i.test(e.message || "")) return true;
      return false;
    }
  }

  async function handleSteerReply(message) {
    const replyId = message.reply_to_message?.message_id;
    const text = String(message.text || "").trim();
    if (!replyId || !text) return false;
    const ctx = lookupContext(replyId);
    if (!ctx) return false;

    const state = getState() || {};
    let issueId = ctx.issueId || null;
    let agentId = ctx.agentId || null;
    let label = ctx.label || "target";

    if (ctx.type === "mission" && ctx.missionId && missions) {
      try {
        const m = missions.nudge(ctx.missionId, text, "telegram");
        await send(
          message.chat.id,
          "🧠 <b>Nudged Supervisor</b> · " + esc(m.title) + "\n<blockquote>" + esc(short(text, 240)) + "</blockquote>",
          { reply_to_message_id: message.message_id },
          missionCtx(m),
        );
      } catch (e) {
        stats.lastError = safeTelegramError(e);
        await send(message.chat.id, "🔴 <b>Nudge failed</b> · " + esc(e.message || "error"), { reply_to_message_id: message.message_id });
      }
      return true;
    }
    if (ctx.type === "playbook" && ctx.runId && playbooks) {
      try {
        const run = playbooks.getRun(ctx.runId);
        const cur = run.steps?.[run.currentStepIndex] || [...(run.steps || [])].reverse().find((s) => s.issueId);
        if (cur?.issueId) issueId = cur.issueId;
        if (cur?.agentId) agentId = cur.agentId;
        label = run.playbookName + (cur?.label ? " · " + cur.label : "");
      } catch {}
    } else if (ctx.type === "agent" && agentId) {
      const ag = (state.agents || []).find((a) => a.id === agentId);
      if (ag) {
        label = ag.name;
        if (!issueId && ag.currentIssue?.id) issueId = ag.currentIssue.id;
      }
    } else if (ctx.type === "issue" && issueId) {
      const iss = (state.issues || []).find((i) => i.id === issueId);
      if (iss) {
        label = iss.identifier || iss.title || label;
        if (!agentId && iss.assigneeAgentId) agentId = iss.assigneeAgentId;
      }
    }

    if (!issueId) {
      await send(message.chat.id, "No active issue found for <b>" + esc(label) + "</b> to steer. Use <code>/task</code> to assign new work.", { reply_to_message_id: message.message_id });
      return true;
    }
    try {
      await exec("steer", { issueId, agentId, body: text });
      await send(
        message.chat.id,
        "💬 <b>Steered</b> " + esc(label) + "\n<blockquote>" + esc(short(text, 240)) + "</blockquote>",
        { reply_to_message_id: message.message_id },
        { type: "issue", issueId, agentId, label },
      );
    } catch (e) {
      stats.lastError = safeTelegramError(e);
      await send(message.chat.id, "🔴 <b>Steer failed</b> · " + esc(e.message || "error"), { reply_to_message_id: message.message_id });
    }
    return true;
  }

  async function handleCallback(query) {
    const data = String(query.data || "");
    const chatId = query.message?.chat?.id;
    const messageId = query.message?.message_id;
    const parts = data.split(":");
    const op = parts[0];
    let note = "ok";
    let ok = true;
    let panel = null; // when set, replace the message with this panel
    let panel0 = null;
    let detail = null;
    let dropButtons = false;
    try {
      if (op === "cp") {
        if (parts[1] === "notify") {
          panel0 = notifyPanel();
          note = "Notifications";
        } else {
          const res = await projectsPanel.handleCallback(query);
          if (!res) throw new Error("unknown action");
          if (res.ok === false) ok = false;
          note = res.note || "ok";
          if (res.panel) panel = res.panel;
        }
      } else if (op === "ms") {
        const decision = parts[1];
        const missionId = parts.slice(2).join(":");
        if (!missions) throw new Error("missions unavailable");
        if (decision === "refresh") {
          const m = missions.get(missionId);
          if (projectsPanel.isPanelMissionMessage(query)) {
            panel = projectsPanel.missionCard(missionId);
          } else {
            const card = buildMissionCard(m, { isEscalation: m.status === "waiting_human", isCompletion: !["running", "waiting_human"].includes(m.status) });
            panel = { text: card.html, rows: card.rows };
          }
          note = "Refreshed";
        } else if (["approve", "reject", "stop", "resume"].includes(decision)) {
          if (decision === "approve" && getCiGate()) {
            // CI gate: block refuses, warn asks for a second tap within 2 minutes.
            const gate = await getCiGate().evaluate(missionId).catch(() => null);
            if (gate?.blocked) {
              const e = new Error("CI " + gate.ci + ": approval blocked by the project CI gate");
              throw e;
            }
            const key = chatId + ":" + missionId;
            if (gate?.warn && !(tgGateConfirm.get(key) > Date.now() - 120000)) {
              tgGateConfirm.set(key, Date.now());
              throw new Error("CI " + gate.ci + ": tap Approve again within 2 min to approve anyway");
            }
            tgGateConfirm.delete(key);
          }
          const m = decision === "approve"
            ? missions.approve(missionId, "Approved via Telegram", "telegram")
            : decision === "reject"
              ? missions.reject(missionId, "Rejected via Telegram", "telegram")
              : decision === "resume"
                ? missions.resume(missionId, {}, "telegram")
                : missions.stop(missionId, "telegram");
          note = decision === "approve" ? "Approved" : decision === "reject" ? "Rejected" : decision === "resume" ? "Resumed" : "Stopped";
          if (projectsPanel.isPanelMissionMessage(query)) {
            panel = projectsPanel.missionCard(missionId);
          } else {
            const card = buildMissionCard(m, { isCompletion: !["running", "waiting_human"].includes(m.status) });
            panel = { text: card.html, rows: card.rows };
          }
        } else {
          throw new Error("unknown mission action");
        }
      } else if (op === "pb") {
        const decision = parts[1];
        const rest = parts.slice(2).join(":");
        if (!playbooks) throw new Error("playbooks unavailable");
        if (decision === "refresh") {
          const run = playbooks.getRun(rest);
          const card = buildPlaybookCard(run, { isCompletion: false });
          panel = { text: card.html, rows: card.rows };
          note = "Refreshed";
        } else if (decision === "rerun") {
          const prev = playbooks.getRun(rest);
          const pb = playbooks.get(prev.playbookId);
          await launchPlaybookFromTelegram(chatId, pb, prev.task);
          note = "Started again";
        } else if (decision === "see") {
          note = "Inspect";
          detail = await describe("playbook", rest);
        } else if (["approve", "reject", "stop"].includes(decision)) {
          // DAG gates address one step as <runId>:<stepId>; legacy buttons carry only <runId>.
          let runId = rest;
          let stepId = null;
          if (decision !== "stop") {
            const cut = rest.indexOf(":");
            if (cut > 0) { runId = rest.slice(0, cut); stepId = rest.slice(cut + 1) || null; }
          }
          const run = decision === "approve" ? playbooks.approve(runId, "telegram", stepId) : decision === "reject" ? playbooks.reject(runId, "telegram", stepId) : playbooks.stop(runId);
          const step = stepId ? (run.steps || []).find((s) => s.id === stepId || s.stepId === stepId) : run.steps?.[run.currentStepIndex];
          note = decision === "approve" ? "Approved" : decision === "reject" ? "Rejected" : "Stopped";
          if (run.tgMessageId && run.tgMessageId === messageId) {
            const card = buildPlaybookCard(run, { isCompletion: false });
            panel = { text: card.html, rows: card.rows };
          } else {
            detail = "<b>Playbook " + note.toLowerCase() + "</b> · " + esc(run.playbookName)
              + (decision === "approve" && step ? " · continuing with " + esc(step.label) : decision === "reject" && step ? " · rejected " + esc(step.label) : " · run stopped");
            dropButtons = true;
          }
        } else {
          throw new Error("unknown playbook action");
        }
      } else if (op === "pbrun") {
        const sub = parts[1];
        if (sub === "cancel") {
          pendingRun.delete(String(chatId));
          panel = { text: "Cancelled.", rows: [navRow()] };
          note = "Cancelled";
        } else if (sub === "pick") {
          const pbId = parts.slice(2).join(":");
          if (!playbooks) throw new Error("playbooks unavailable");
          const pb = playbooks.get(pbId);
          pendingRun.set(String(chatId), { playbookId: pb.id, playbookName: pb.name, at: Date.now() });
          panel = {
            text: "<b>Run " + esc(pb.name) + "</b>\nSend the task description as your next message (or tap Cancel).",
            rows: [[btn("Cancel", "pbrun:cancel")]],
          };
          note = "Send task text";
        } else {
          throw new Error("unknown run action");
        }
      } else if (op === "cfg") {
        const sub = parts[1];
        const val = parts.slice(2).join(":");
        if (sub === "toggle" && Object.prototype.hasOwnProperty.call(DEFAULT_ALERTS, val)) {
          const cur = effective().alerts;
          updateConfig({ alerts: { [val]: !cur[val] } });
          panel = notifyPanel();
          note = val + (!cur[val] ? " on" : " off");
        } else if (sub === "mute") {
          const ms = parseMuteDuration(val);
          if (ms == null) throw new Error("bad duration");
          updateConfig({ mutedUntil: ms === 0 ? null : Date.now() + ms });
          panel = notifyPanel();
          note = ms === 0 ? "Unmuted" : "Muted " + val;
        } else {
          throw new Error("unknown setting");
        }
      } else if (op === "nav") {
        const state = getState() || {};
        const target = parts[1];
        const pageArg = parts[2];
        panel = target === "agents" ? agentsPanel(state, pageArg) : target === "approvals" ? approvalsPanel(state, pageArg) : target === "playbooks" ? playbooksPanel(state, pageArg) : statusPanel(state);
        note = target === "agents" ? "Agents" : target === "approvals" ? "Approvals" : target === "playbooks" ? "Playbooks" : "Refreshed";
      } else if (op === "ag") {
        const verb = parts[1];
        const id = parts.slice(2).join(":");
        const action = verb === "stop" ? "agent-stop" : verb === "retry" ? "agent-retry" : verb === "wake" ? "wake" : null;
        if (!action) throw new Error("unknown action");
        const result = await exec(action, id);
        note = result.summary || verb;
        detail = "<b>" + esc(verb === "stop" ? "Stopped" : verb === "retry" ? "Retried" : "Woke") + "</b> · " + esc(note.replace(/^(stopped|retried|woke) /, ""));
        dropButtons = true;
      } else if (op === "trg") {
        const decision = parts[1];
        const triggerId = parts[2];
        const runId = parts.slice(3).join(":");
        if (!triggers || typeof triggers.approveRun !== "function") throw new Error("triggers unavailable");
        if (decision !== "approve" && decision !== "reject") throw new Error("unknown trigger action");
        const out = decision === "approve"
          ? triggers.approveRun(triggerId, runId, { actor: "telegram" })
          : triggers.rejectRun(triggerId, runId, { actor: "telegram" });
        note = decision === "approve" ? (out.launched === false && out.run?.status !== "fired" ? "Already decided" : "Approved") : "Rejected";
        const card = buildTriggerApprovalCard(out.trigger || { name: out.run?.triggerName }, out.run, { openBtn, kyivTimeFn: kyivTime });
        panel = { text: card.html, rows: card.rows };
      } else if (op === "appr" || op === "ok") {
        const decision = op === "ok" ? "approve" : parts[1];
        const id = op === "ok" ? parts.slice(1).join(":") : parts.slice(2).join(":");
        if (decision !== "approve" && decision !== "reject") throw new Error("unknown action");
        const result = await exec(decision, id);
        note = decision === "approve" ? "Approved" : "Rejected";
        detail = "<b>" + note + "</b> from Telegram";
        dropButtons = true;
        void result;
      } else if (op === "stop" || op === "retry") {
        const id = parts.slice(1).join(":");
        const result = await exec(op, id);
        note = result.summary || op;
        detail = "<b>" + esc(op) + "</b> · " + esc(note);
        dropButtons = true;
      } else if (op === "noop") {
        note = "Page";
      } else if (op === "see" || op === "seei") {
        const id = parts.slice(1).join(":");
        note = "Inspect";
        detail = await describe(op === "see" ? "agent" : "issue", id);
      } else {
        ok = false;
        note = "unknown action";
      }
    } catch (e) {
      ok = false;
      note = e.message || "failed";
      detail = "<b>Failed</b> · " + esc(note);
    }
    try {
      await call("answerCallbackQuery", { callback_query_id: query.id, text: String(note).slice(0, 180), show_alert: !ok && Boolean(detail) });
    } catch { /* already answered or expired */ }
    if (!chatId || !messageId) return;
    if (panel0) panel = panel0;
    if (panel) {
      const extra = { ...(buttons(panel.rows) || {}), ...(panel.link_preview_options ? { link_preview_options: panel.link_preview_options } : {}) };
      if (!(await editMessage(chatId, messageId, panel.text, panel.rows, panel.link_preview_options))) {
        try { await send(chatId, panel.text, extra); } catch (e) { stats.lastError = safeTelegramError(e); }
      }
      return;
    }
    if (!detail) return;
    const prev = esc(query.message?.text || "");
    const text = (prev ? prev.slice(0, 3200) + "\n\n" : "") + detail;
    const rows = dropButtons ? [navRow()] : (query.message?.reply_markup?.inline_keyboard || [navRow()]);
    if (!(await editMessage(chatId, messageId, text, rows))) {
      try { await send(chatId, detail, buttons([navRow()])); } catch (e) { stats.lastError = safeTelegramError(e); }
    }
  }

  function chatAllowed(chatId) {
    const want = String(effective().chatId || "");
    return Boolean(want) && String(chatId) === want;
  }

  async function handleUpdate(update) {
    if (!update || seenUpdates.has(update.update_id)) return;
    if (update.update_id != null) {
      seenUpdates.add(update.update_id);
      if (seenUpdates.size > 500) {
        const first = seenUpdates.values().next().value;
        seenUpdates.delete(first);
      }
    }
    const managed = managedFromUpdate(update);
    if (managed) {
      await handleManagedBot(managed);
      return;
    }
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId) return;
    if (update.callback_query) {
      const chatId = update.callback_query.message?.chat?.id;
      if (!chatAllowed(chatId)) return;
      await handleCallback(update.callback_query);
      return;
    }
    const message = update.message;
    if (!message || !chatAllowed(message.chat?.id)) return;
    const rawText = String(message.text || "").trim();
    if (!rawText) return;

    const replyMenuCmd = matchReplyKeyboardText(rawText);
    const parsed = parseCommand(rawText) || (replyMenuCmd ? { cmd: replyMenuCmd, arg: "" } : null);
    if (parsed) {
      if (parsed.cmd === "menu" && /^hide|off|remove$/i.test(parsed.arg || "")) {
        await send(message.chat.id, ICONS.menu + " Quick menu keyboard hidden. Send <code>/menu</code> anytime to restore it.", { reply_markup: buildRemoveKeyboard() });
        return;
      }
      if (parsed.cmd === "start" || parsed.cmd === "menu") {
        await send(message.chat.id, ICONS.menu + " <b>Swarm quick menu ready.</b> Pick a section below or use the panel.", { reply_markup: buildReplyKeyboard() });
      }
      let reply;
      try {
        reply = await runCommand(parsed.cmd, parsed.arg, message.chat.id);
      } catch (e) {
        reply = { text: ICONS.failed + " " + esc(e.message || "command failed"), rows: [navRow()] };
        stats.lastError = safeTelegramError(e);
      }
      if (!reply) return;
      const extra = { ...(buttons(reply.rows) || {}), ...(reply.link_preview_options ? { link_preview_options: reply.link_preview_options } : {}) };
      await send(message.chat.id, reply.text, extra, reply.ctx || null);
      return;
    }

    // Pending panel prompt (Nudge text / new mission goal)
    {
      const reply = await projectsPanel.handleText(message.chat.id, rawText);
      if (reply) {
        await send(message.chat.id, reply.text, buttons(reply.rows), reply.ctx || null);
        return;
      }
    }

    // Pending /run interactive task prompt
    const pending = pendingRun.get(String(message.chat.id));
    if (pending && Date.now() - pending.at < PENDING_RUN_TTL_MS && playbooks) {
      pendingRun.delete(String(message.chat.id));
      try {
        const pb = playbooks.get(pending.playbookId);
        await launchPlaybookFromTelegram(message.chat.id, pb, rawText);
      } catch (e) {
        stats.lastError = safeTelegramError(e);
        await send(message.chat.id, "🔴 <b>Could not start playbook</b> · " + esc(e.message || "error"), buttons([navRow()]));
      }
      return;
    } else if (pending) {
      pendingRun.delete(String(message.chat.id));
    }

    // Reply-to-Steer on any tracked bot card
    if (message.reply_to_message?.message_id) {
      await handleSteerReply(message);
    }
  }

  async function handleWebhook(req) {
    const cfg = effective();
    const managedIncoming = Boolean(req.body && (req.body.managed_bot || req.body.message?.managed_bot_created));
    if (!cfg.token || (!cfg.chatId && !managedIncoming)) {
      const e = new Error("Telegram is not configured");
      e.status = 503;
      throw e;
    }
    const authError = webhookAuthError(cfg.secret, req.headers?.["x-telegram-bot-api-secret-token"] || "");
    if (authError) throw authError;
    await handleUpdate(req.body || {});
    return { ok: true };
  }

  async function sendTest() {
    const cfg = effective();
    if (!cfg.token || !cfg.chatId) {
      const e = new Error("Set a bot token and chat id first");
      e.status = 503;
      throw e;
    }
    const panel = statusPanel(getState() || {});
    await send(cfg.chatId, "<b>Swarm dashboard</b> · control panel connected\n" + panel.text, buttons(panel.rows));
    return publicStatus();
  }

  async function pollLoop() {
    let offset = 0;
    while (!pollStop) {
      const cfg = effective();
      if (!cfg.token || !cfg.enabled) {
        await sleep(2000);
        continue;
      }
      try {
        const data = await call("getUpdates", { offset, timeout: 20, allowed_updates: MANAGER_UPDATES }, { allowEmpty: true });
        const updates = data.result || [];
        for (const update of updates) {
          offset = update.update_id + 1;
          try { await handleUpdate(update); } catch (e) { stats.lastError = safeTelegramError(e); }
        }
      } catch (e) {
        stats.lastError = safeTelegramError(e);
        await sleep(3000);
      }
    }
    polling = false;
  }

  const tgGateConfirm = new Map(); // chatId:missionId -> first Approve tap while CI warn

  const projectsPanel = createProjectsPanel({
    getState, projects, missions, playbooks, triggers, nodes, budgets,
    btn, urlBtn, openBtn, kyivTime,
  });

  function start() {
    if (effective().token) registerCommands().catch(() => {});
    projectsPanel.startEnvWatch(notify);
    if (!digestTimer) {
      digestTimer = setInterval(() => { checkEveningDigest().catch(() => {}); }, 60000);
      digestTimer.unref?.();
    }
    if (process.env.TELEGRAM_POLLING === "1" && !polling) {
      polling = true;
      pollStop = false;
      pollLoop();
    }
  }

  async function onTriggerApproval(trigger, run) {
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId) return false;
    if (isMuted(cfg)) return false;
    const card = buildTriggerApprovalCard(trigger, run, { openBtn, kyivTimeFn: kyivTime });
    try {
      await send(cfg.chatId, card.html, buttons(card.rows));
      return true;
    } catch (e) {
      stats.lastError = safeTelegramError(e);
      return false;
    }
  }

  async function onTriggerFire(trigger, run) {
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId) return false;
    if (isMuted(cfg)) return false;
    const card = buildTriggerFireCard(trigger, run, { openBtn, kyivTimeFn: kyivTime });
    try {
      await send(cfg.chatId, card.html, { ...(buttons(card.rows) || {}), link_preview_options: card.link_preview_options });
      return true;
    } catch (e) {
      stats.lastError = safeTelegramError(e);
      return false;
    }
  }

  return {
    start,
    onState,
    onTriggerFire,
    onTriggerApproval,
    status: publicStatus,
    updateConfig,
    sendTest,
    handleWebhook,
    notify,
    notifyBudgetAutoStop,
    onPlaybookStart,
    onPlaybookUpdate,
    onPlaybookGate,
    onPlaybookFinish,
    onMissionEscalation,
    onMissionFinish,
    onMissionWatchdog,
    buildMissionCard,
    registerCommands,
    registerApprovalSource: projectsPanel.registerApprovalSource,
    sourceButton: projectsPanel.sourceButton,
    checkEnvironments: projectsPanel.checkEnvironments,
    handleUpdate,
    managedLink,
    adoptManagedBot,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

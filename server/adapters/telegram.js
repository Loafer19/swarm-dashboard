// Two-way Telegram bridge. Optional: the dashboard works with no token configured.
import { readJson, writeJson } from "../store/data-dir.js";

const CONFIG_FILE = "telegram.json";
const SENT_FILE = "telegram-sent.json";
const DAY = 86400000;

function envConfig() {
  return {
    token: process.env.TELEGRAM_BOT_TOKEN || "",
    chatId: process.env.TELEGRAM_CHAT_ID || "",
    secret: process.env.TELEGRAM_WEBHOOK_SECRET || "",
    enabled: true,
    alerts: { stuck: true, failed: true, budget: true, attention: true },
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

function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function createTelegram({ getState, exec }) {
  const stats = { lastSentAt: null, lastError: null, polling: process.env.TELEGRAM_POLLING === "1" };
  let primed = false;
  let polling = false;
  let pollStop = false;
  const seenUpdates = new Set();

  function effective() {
    const base = envConfig();
    const stored = loadStored();
    const alerts = { ...base.alerts, ...(stored.alerts || {}) };
    return {
      token: stored.token != null ? String(stored.token) : base.token,
      chatId: stored.chatId != null ? String(stored.chatId) : base.chatId,
      secret: stored.secret != null ? String(stored.secret) : base.secret,
      enabled: stored.enabled != null ? Boolean(stored.enabled) : base.enabled,
      alerts,
    };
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
      next.alerts = {
        stuck: Boolean(body.alerts.stuck),
        failed: Boolean(body.alerts.failed),
        budget: Boolean(body.alerts.budget),
        attention: Boolean(body.alerts.attention),
      };
    }
    writeJson(CONFIG_FILE, next);
    return publicStatus();
  }

  async function call(method, payload, { allowEmpty = false } = {}) {
    const token = effective().token;
    if (!token) {
      const e = new Error("Telegram is not configured");
      e.status = 503;
      throw e;
    }
    const res = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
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

  async function send(chatId, text, extra) {
    const cfg = effective();
    const id = chatId || cfg.chatId;
    if (!cfg.token || !id) return null;
    const data = await call("sendMessage", {
      chat_id: id,
      text: String(text).slice(0, 3900),
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...extra,
    });
    stats.lastSentAt = new Date().toISOString();
    stats.lastError = null;
    return data;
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

  function btn(text, data) {
    return { text, callback_data: String(data).slice(0, 64) };
  }

  function collect(state) {
    const cfg = effective();
    const items = [];
    const attention = state?.attention || {};
    if (cfg.alerts.stuck) {
      for (const run of attention.stuckRuns || []) {
        items.push({
          key: "stuck:" + run.id,
          html: "<b>STUCK</b> · " + esc(agentName(state, run.agentId))
            + (run.issueIdentifier ? " · <code>" + esc(run.issueIdentifier) + "</code>" : "")
            + "\n" + esc(run.issueTitle || run.error || "No recent output")
            + (run.stuckMinutes ? "\nSilent " + run.stuckMinutes + "m" : ""),
          rows: [[btn("Stop", "stop:" + run.id), btn("Retry", "retry:" + run.id), btn("Inspect", "see:" + (run.agentId || run.id))]],
        });
      }
    }
    if (cfg.alerts.failed) {
      for (const run of attention.failedRuns || []) {
        items.push({
          key: "failed:" + run.id,
          html: "<b>FAILED</b> · " + esc(agentName(state, run.agentId))
            + (run.issueIdentifier ? " · <code>" + esc(run.issueIdentifier) + "</code>" : "")
            + "\n" + esc(run.error || run.issueTitle || "run failed"),
          rows: [[btn("Retry", "retry:" + run.id), btn("Inspect", "see:" + (run.agentId || run.id))]],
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
        items.push({
          key: "budget:" + agent.id + ":" + level + ":" + which,
          html: "<b>BUDGET " + esc(level.toUpperCase()) + "</b> · " + esc(agent.name)
            + "\n" + which + " " + (pct == null ? "" : Math.round(pct) + "%")
            + " · $" + ((spent || 0) / 100).toFixed(2) + (cap != null ? " / $" + Number(cap).toFixed(2) : ""),
          rows: [[btn("Inspect", "see:" + agent.id)]],
        });
      }
    }
    if (cfg.alerts.attention) {
      for (const approval of attention.approvals || []) {
        const summary = approval.payload?.summary || approval.payload?.title || approval.type || "approval";
        items.push({
          key: "approval:" + approval.id,
          html: "<b>APPROVAL</b> · " + esc(agentName(state, approval.agentId)) + "\n" + esc(summary),
          rows: [[btn("Approve", "ok:" + approval.id), btn("Inspect", "see:" + (approval.agentId || approval.id))]],
        });
      }
      for (const issue of attention.blockedIssues || []) {
        items.push({
          key: "blocked:" + issue.id,
          html: "<b>BLOCKED</b> · <code>" + esc(issue.identifier || issue.id) + "</code>\n" + esc(issue.title || ""),
          rows: [[btn("Inspect", "seei:" + issue.id)]],
        });
      }
      for (const agent of attention.errorAgents || []) {
        items.push({
          key: "error:" + agent.id,
          html: "<b>AGENT ERROR</b> · " + esc(agent.name) + "\n" + esc(agent.errorReason || agent.status || ""),
          rows: [[btn("Inspect", "see:" + agent.id)]],
        });
      }
    }
    return items;
  }

  async function onState(state) {
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId || !state) return;
    const sent = loadSent();
    const items = collect(state);
    if (!primed) {
      primed = true;
      if (!Object.keys(sent.keys).length) {
        for (const item of items) sent.keys[item.key] = Date.now();
        writeJson(SENT_FILE, sent);
        return;
      }
    }
    for (const item of items) {
      if (sent.keys[item.key]) continue;
      try {
        await send(cfg.chatId, item.html, buttons(item.rows));
        remember(sent, item.key);
      } catch (e) {
        stats.lastError = safeTelegramError(e);
        break;
      }
    }
  }

  function parseCommand(text) {
    const match = String(text || "").trim().match(/^\/([a-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]+))?$/i);
    if (!match) return null;
    return { cmd: match[1].toLowerCase(), arg: (match[2] || "").trim() };
  }

  function summaryText(state) {
    const k = state?.kpis || {};
    const stuck = state?.attention?.stuckRuns?.length || 0;
    const lines = [
      "<b>" + esc(state?.company?.name || "Swarm") + "</b> · " + esc(state?.mode || "unknown"),
      "Agents " + (k.agents ?? 0) + " · running " + (k.running ?? 0) + " · stuck " + stuck,
      "Open issues " + (k.issuesOpen ?? 0) + " · approvals " + (k.pendingApprovals ?? 0),
    ];
    if (state?.analytics) lines.push("Spend today $" + ((state.analytics.todayCostCents || 0) / 100).toFixed(2));
    return lines.join("\n");
  }

  async function runCommand(cmd, arg) {
    const state = getState() || {};
    if (cmd === "help" || cmd === "start") {
      return [
        "<b>Swarm commands</b>",
        "/status — company snapshot",
        "/agents — agent list",
        "/tasks — stuck, failed, and active work",
        "/retry &lt;id&gt; — wake the run's agent",
        "/stop &lt;id&gt; — cancel the active run",
        "/new &lt;title&gt; — create a task",
        "Ids: run id, issue id, identifier (ATL-12), or a unique prefix.",
      ].join("\n");
    }
    if (cmd === "status") return summaryText(state);
    if (cmd === "agents") {
      const lines = (state.agents || []).map((a) => {
        const mark = a.stuck ? " · STUCK" : a.status === "error" ? " · ERROR" : "";
        return esc(a.name) + " · " + esc(a.status || "idle") + mark;
      });
      return lines.length ? lines.join("\n") : "No agents.";
    }
    if (cmd === "tasks") {
      const lines = [];
      for (const run of state.attention?.stuckRuns || []) lines.push("STUCK " + esc(run.issueIdentifier || run.id) + " · " + esc(agentName(state, run.agentId)));
      for (const run of state.attention?.failedRuns || []) lines.push("FAILED " + esc(run.issueIdentifier || run.id) + " · " + esc(agentName(state, run.agentId)));
      for (const issue of (state.issues || []).filter((i) => ["in_progress", "in_review", "blocked"].includes(i.status)).slice(0, 12)) {
        lines.push(esc(issue.status) + " " + esc(issue.identifier) + " · " + esc(issue.title));
      }
      return lines.length ? lines.slice(0, 30).join("\n") : "No open tasks.";
    }
    if (cmd === "retry" || cmd === "stop") {
      if (!arg) return "Usage: /" + cmd + " &lt;id&gt;";
      const result = await exec(cmd, arg);
      return "<b>" + cmd + "</b> " + esc(arg) + "\n" + esc(result.summary || "ok");
    }
    if (cmd === "new") {
      if (!arg) return "Usage: /new &lt;title&gt;";
      const result = await exec("new", arg);
      return "<b>Created</b> " + esc(result.summary || arg);
    }
    return null;
  }

  async function describe(kind, id) {
    const state = getState() || {};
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

  async function handleCallback(query) {
    const data = String(query.data || "");
    const chatId = query.message?.chat?.id;
    const messageId = query.message?.message_id;
    const [op, ...rest] = data.split(":");
    const id = rest.join(":");
    let note = "ok";
    try {
      if (op === "stop" || op === "retry") {
        const result = await exec(op, id);
        note = result.summary || op;
      } else if (op === "ok") {
        const result = await exec("approve", id);
        note = result.summary || "approved";
      } else if (op === "see") note = "inspect";
      else if (op === "seei") note = "inspect";
      else note = "unknown action";
    } catch (e) {
      note = e.message || "failed";
    }
    try {
      await call("answerCallbackQuery", { callback_query_id: query.id, text: note.slice(0, 180) });
    } catch { /* already answered or expired */ }
    let detail = note;
    if (op === "see") detail = await describe("agent", id);
    else if (op === "seei") detail = await describe("issue", id);
    else detail = "<b>" + esc(op) + "</b> · " + esc(note);
    if (chatId && messageId) {
      const prev = query.message?.text || "";
      const text = esc(prev).slice(0, 3200) + "\n\n" + detail;
      try {
        await call("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: text.slice(0, 3900),
          parse_mode: "HTML",
          disable_web_page_preview: true,
        });
      } catch {
        try { await send(chatId, detail); } catch (e) { stats.lastError = safeTelegramError(e); }
      }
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
    const parsed = parseCommand(message.text || "");
    if (!parsed) return;
    let text;
    try {
      text = await runCommand(parsed.cmd, parsed.arg);
    } catch (e) {
      text = esc(e.message || "command failed");
      stats.lastError = safeTelegramError(e);
    }
    if (!text) return;
    await send(message.chat.id, text);
  }

  async function handleWebhook(req) {
    const cfg = effective();
    if (!cfg.token || !cfg.chatId) {
      const e = new Error("Telegram is not configured");
      e.status = 503;
      throw e;
    }
    if (cfg.secret) {
      const header = req.headers["x-telegram-bot-api-secret-token"] || "";
      if (!timingSafe(header, cfg.secret)) {
        const e = new Error("bad webhook secret");
        e.status = 401;
        throw e;
      }
    }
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
    const state = getState();
    await send(cfg.chatId, "<b>Swarm dashboard</b>\nTest message · bridge is connected." + (state?.company?.name ? "\n" + esc(state.company.name) : ""));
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
        const data = await call("getUpdates", { offset, timeout: 20, allowed_updates: ["message", "callback_query"] }, { allowEmpty: true });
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

  function start() {
    if (process.env.TELEGRAM_POLLING === "1" && !polling) {
      polling = true;
      pollStop = false;
      pollLoop();
    }
  }

  return { start, onState, status: publicStatus, updateConfig, sendTest, handleWebhook };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function timingSafe(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  if (A.length !== B.length) return false;
  let diff = 0;
  for (let i = 0; i < A.length; i++) diff |= A[i] ^ B[i];
  return diff === 0;
}

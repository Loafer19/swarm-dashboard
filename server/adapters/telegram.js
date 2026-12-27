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

export function createTelegram({ getState, exec, playbooks }) {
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

  // Playbook alerts (manual approve gates, budget stops). Returns false when Telegram is off.
  async function notify(text, rows) {
    const cfg = effective();
    if (!cfg.enabled || !cfg.token || !cfg.chatId) return false;
    await send(cfg.chatId, text, buttons(rows));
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
          rows: [run.agentId
            ? [btn("Wake", "ag:wake:" + run.agentId), btn("Stop", "ag:stop:" + run.agentId), btn("Retry", "ag:retry:" + run.agentId), btn("Inspect", "see:" + run.agentId)]
            : [btn("Stop", "stop:" + run.id), btn("Retry", "retry:" + run.id), btn("Inspect", "see:" + run.id)]],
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
          rows: [run.agentId
            ? [btn("Wake", "ag:wake:" + run.agentId), btn("Stop", "ag:stop:" + run.agentId), btn("Retry", "ag:retry:" + run.agentId), btn("Inspect", "see:" + run.agentId)]
            : [btn("Retry", "retry:" + run.id)]],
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
          rows: [[btn("Inspect", "see:" + agent.id), btn("Agents", "nav:agents")]],
        });
      }
    }
    if (cfg.alerts.attention) {
      for (const approval of attention.approvals || []) {
        const summary = approval.payload?.summary || approval.payload?.title || approval.type || "approval";
        items.push({
          key: "approval:" + approval.id,
          html: "<b>APPROVAL</b> · " + esc(agentName(state, approval.agentId)) + "\n" + esc(summary),
          rows: [[btn("Approve", "appr:approve:" + approval.id), btn("Reject", "appr:reject:" + approval.id), btn("Inspect", "see:" + (approval.agentId || approval.id))]],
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
          rows: [[btn("Wake", "ag:wake:" + agent.id), btn("Retry", "ag:retry:" + agent.id), btn("Inspect", "see:" + agent.id)]],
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

  function dashboardUrl() {
    return (process.env.SWARM_PUBLIC_URL || "https://swarm.popelyshyn.art").replace(/\/$/, "");
  }

  function short(s, n = 18) {
    const t = String(s ?? "");
    return t.length > n ? t.slice(0, n - 1) + "…" : t;
  }

  function navRow() {
    return [btn("Agents", "nav:agents"), btn("Approvals", "nav:approvals"), btn("Refresh", "nav:status")];
  }

  function openRow() {
    return [{ text: "Open dashboard", url: dashboardUrl() }];
  }

  function summaryText(state) {
    const k = state?.kpis || {};
    const stuck = state?.attention?.stuckRuns?.length || 0;
    const failed = state?.attention?.failedRuns?.length || 0;
    const lines = [
      "<b>" + esc(state?.company?.name || "Swarm") + "</b> · " + esc(state?.mode || "unknown"),
      "Agents " + (k.agents ?? 0) + " · running " + (k.running ?? 0) + " · stuck " + stuck + (failed ? " · failed " + failed : ""),
      "Open issues " + (k.issuesOpen ?? 0) + " · approvals " + (k.pendingApprovals ?? 0),
    ];
    if (state?.analytics) lines.push("Spend today $" + ((state.analytics.todayCostCents || 0) / 100).toFixed(2));
    lines.push("<i>Updated " + new Date().toISOString().slice(11, 16) + " UTC</i>");
    return lines.join("\n");
  }

  function statusPanel(state) {
    return { text: summaryText(state), rows: [navRow(), openRow()] };
  }

  function agentsPanel(state) {
    const agents = state.agents || [];
    if (!agents.length) return { text: "<b>Agents</b>\nNo agents.", rows: [navRow()] };
    const lines = ["<b>Agents</b> · " + agents.length];
    const rows = [];
    agents.slice(0, 8).forEach((a, i) => {
      const mark = a.stuck ? " · STUCK" : a.status === "error" ? " · ERROR" : "";
      const issue = a.currentIssue?.identifier ? " · " + esc(a.currentIssue.identifier) : "";
      lines.push((i + 1) + ". " + esc(a.name) + " · " + esc(a.status || "idle") + mark + issue);
      const label = (i + 1) + " " + short(a.name, 12);
      rows.push([btn("Wake " + label, "ag:wake:" + a.id), btn("Stop " + label, "ag:stop:" + a.id), btn("Retry " + label, "ag:retry:" + a.id)]);
    });
    if (agents.length > 8) lines.push("… and " + (agents.length - 8) + " more on the dashboard");
    rows.push(navRow());
    return { text: lines.join("\n"), rows };
  }

  function approvalsPanel(state) {
    const approvals = state.attention?.approvals || state.approvals || [];
    if (!approvals.length) return { text: "<b>Approvals</b>\nNo pending approvals.", rows: [navRow()] };
    const lines = ["<b>Approvals</b> · " + approvals.length + " pending"];
    const rows = [];
    approvals.slice(0, 8).forEach((ap, i) => {
      const summary = ap.payload?.summary || ap.payload?.title || ap.type || "approval";
      lines.push((i + 1) + ". " + esc(agentName(state, ap.agentId)) + " · " + esc(short(summary, 120)));
      rows.push([btn("Approve " + (i + 1), "appr:approve:" + ap.id), btn("Reject " + (i + 1), "appr:reject:" + ap.id)]);
    });
    if (approvals.length > 8) lines.push("… and " + (approvals.length - 8) + " more on the dashboard");
    rows.push(navRow());
    return { text: lines.join("\n"), rows };
  }

  function helpText() {
    return [
      "<b>Swarm control panel</b>",
      "/status — snapshot + quick actions",
      "/agents — agents with Wake / Stop / Retry",
      "/approvals — pending approvals with Approve / Reject",
      "/tasks — stuck, failed, and active work",
      "/task &lt;title&gt; — create a task (add a new line or \" / \" for a description)",
      "/new &lt;title&gt; — same as /task",
      "/retry &lt;id&gt; — wake the run's agent",
      "/stop &lt;id&gt; — cancel the active run",
      "/help — this list",
      "Ids: run id, issue id, identifier (ATL-12), or a unique prefix.",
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
    if (!title) return { text: "Usage: /task &lt;title&gt; (optional description after a new line or \" / \")", rows: [] };
    if (title.length > 300) return { text: "Title is too long (max 300 characters).", rows: [] };
    const result = await exec("new", { title, description });
    const issue = result.issue || {};
    const ident = issue.identifier || issue.id || "";
    const state = getState() || {};
    const agent = defaultAgent(state, issue);
    const lines = ["<b>Created</b> " + (ident ? "<code>" + esc(ident) + "</code>" : ""), esc(title)];
    if (description) lines.push(esc(short(description, 400)));
    if (agent) lines.push("Agent: " + esc(agent.name));
    const row = [];
    if (agent) row.push(btn("Wake " + short(agent.name, 16), "ag:wake:" + agent.id));
    row.push({ text: "Open dashboard", url: dashboardUrl() });
    return { text: lines.join("\n"), rows: [row, navRow()] };
  }

  // Returns { text, rows } or null for unknown commands.
  async function runCommand(cmd, arg) {
    const state = getState() || {};
    if (cmd === "start" || cmd === "status" || cmd === "menu") return statusPanel(state);
    if (cmd === "help") return { text: helpText(), rows: [navRow()] };
    if (cmd === "agents") return agentsPanel(state);
    if (cmd === "approvals") return approvalsPanel(state);
    if (cmd === "tasks") {
      const lines = [];
      for (const run of state.attention?.stuckRuns || []) lines.push("STUCK " + esc(run.issueIdentifier || run.id) + " · " + esc(agentName(state, run.agentId)));
      for (const run of state.attention?.failedRuns || []) lines.push("FAILED " + esc(run.issueIdentifier || run.id) + " · " + esc(agentName(state, run.agentId)));
      for (const issue of (state.issues || []).filter((i) => ["in_progress", "in_review", "blocked"].includes(i.status)).slice(0, 12)) {
        lines.push(esc(issue.status) + " " + esc(issue.identifier) + " · " + esc(issue.title));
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

  async function editMessage(chatId, messageId, text, rows) {
    try {
      await call("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: String(text).slice(0, 3900),
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: { inline_keyboard: rows || [] },
      });
      return true;
    } catch (e) {
      if (/not modified/i.test(e.message || "")) return true;
      return false;
    }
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
    let detail = null;
    let dropButtons = false;
    try {
      if (op === "pb") {
        const decision = parts[1];
        const runId = parts.slice(2).join(":");
        if (!playbooks || (decision !== "approve" && decision !== "reject")) throw new Error("unknown playbook action");
        const run = decision === "approve" ? playbooks.approve(runId, "telegram") : playbooks.reject(runId, "telegram");
        const step = run.steps?.[run.currentStepIndex];
        note = decision === "approve" ? "Approved" : "Rejected";
        detail = "<b>Playbook " + note.toLowerCase() + "</b> · " + esc(run.playbookName)
          + (decision === "approve" && step ? " · continuing with " + esc(step.label) : " · run stopped");
        dropButtons = true;
      } else if (op === "nav") {
        const state = getState() || {};
        const target = parts[1];
        panel = target === "agents" ? agentsPanel(state) : target === "approvals" ? approvalsPanel(state) : statusPanel(state);
        note = target === "agents" ? "Agents" : target === "approvals" ? "Approvals" : "Refreshed";
      } else if (op === "ag") {
        const verb = parts[1];
        const id = parts.slice(2).join(":");
        const action = verb === "stop" ? "agent-stop" : verb === "retry" ? "agent-retry" : verb === "wake" ? "wake" : null;
        if (!action) throw new Error("unknown action");
        const result = await exec(action, id);
        note = result.summary || verb;
        detail = "<b>" + esc(verb === "stop" ? "Stopped" : verb === "retry" ? "Retried" : "Woke") + "</b> · " + esc(note.replace(/^(stopped|retried|woke) /, ""));
        dropButtons = true;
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
    if (panel) {
      if (!(await editMessage(chatId, messageId, panel.text, panel.rows))) {
        try { await send(chatId, panel.text, buttons(panel.rows)); } catch (e) { stats.lastError = safeTelegramError(e); }
      }
      return;
    }
    if (!detail) return;
    const prev = esc(query.message?.text || "");
    const text = (prev ? prev.slice(0, 3200) + "\n\n" : "") + detail;
    // Drop the action buttons after a decision so they cannot be tapped twice; keep navigation.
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
    let reply;
    try {
      reply = await runCommand(parsed.cmd, parsed.arg);
    } catch (e) {
      reply = { text: esc(e.message || "command failed"), rows: [navRow()] };
      stats.lastError = safeTelegramError(e);
    }
    if (!reply) return;
    await send(message.chat.id, reply.text, buttons(reply.rows));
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

  return { start, onState, status: publicStatus, updateConfig, sendTest, handleWebhook, notify };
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
